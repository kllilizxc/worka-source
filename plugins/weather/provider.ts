import { OperationRejectedError } from '@dsh-workbench/runtime/internal';
import type { ResourceDefinition } from '../../src/resources/types';
import type { ResourceValue } from '../../src/resources/types';

const FORECAST_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const MET_NO_ENDPOINT = 'https://api.met.no/weatherapi/locationforecast/2.0/complete';
const WEATHER_USER_AGENT = 'WorkaWeather/1.0 (+https://github.com/realiz3r/worka)';
const PRIMARY_FORECAST_TIMEOUT_MS = 3500;
const FALLBACK_COOLDOWN_MS = 15 * 60 * 1000;

const CURRENT_FIELDS = [
  "temperature_2m",
  "relative_humidity_2m",
  "apparent_temperature",
  "is_day",
  "precipitation",
  "weather_code",
  "cloud_cover",
  "pressure_msl",
  "wind_speed_10m",
  "wind_direction_10m",
  "wind_gusts_10m",
].join(",");

const HOURLY_FIELDS = ["temperature_2m", "weather_code", "precipitation_probability", "is_day", "wind_speed_10m"].join(",");

const DAILY_FIELDS = [
  "weather_code",
  "temperature_2m_max",
  "temperature_2m_min",
  "sunrise",
  "sunset",
  "uv_index_max",
  "precipitation_probability_max",
  "wind_speed_10m_max",
].join(",");

function forecastUrl(place: {latitude: number; longitude: number}, units: string): string {
  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: CURRENT_FIELDS,
    hourly: HOURLY_FIELDS,
    daily: DAILY_FIELDS,
    timezone: "auto",
    forecast_days: "7",
    temperature_unit: units === "imperial" ? "fahrenheit" : "celsius",
    wind_speed_unit: units === "imperial" ? "mph" : "kmh",
    precipitation_unit: units === "imperial" ? "inch" : "mm",
  });
  return `${FORECAST_ENDPOINT}?${params.toString()}`;
}

function estimateUtcOffsetSeconds(latitude: number, longitude: number): number {
  // Mainland China, Hong Kong, Macao, and Taiwan share UTC+8 across longitudes.
  if (longitude >= 73.5 && longitude <= 135 && latitude >= 18 && latitude <= 53.6) {
    return 8 * 3600;
  }
  return Math.round(longitude / 15) * 3600;
}

function toLocalIsoMinute(utcIso: string, utcOffsetSeconds: number): string {
  const ms = Date.parse(utcIso);
  if (Number.isNaN(ms)) return utcIso.slice(0, 16);
  return new Date(ms + utcOffsetSeconds * 1000).toISOString().slice(0, 16);
}

function solarEventsLocal(dateStr: string, lat: number, lon: number, utcOffsetSec: number): { sunrise: string; sunset: string } {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return { sunrise: `${dateStr}T06:30`, sunset: `${dateStr}T18:30` };
  const dayOfYear = Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 86_400_000) + 1;
  const rad = Math.PI / 180;
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1);
  const eqTime = 229.18 * (
    0.000075
    + 0.001868 * Math.cos(gamma)
    - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma)
    - 0.040849 * Math.sin(2 * gamma)
  );
  const decl = 0.006918
    - 0.399912 * Math.cos(gamma)
    + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma)
    + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma)
    + 0.00148 * Math.sin(3 * gamma);
  const denom = Math.cos(lat * rad) * Math.cos(decl);
  const cosHa = denom === 0
    ? 0
    : (Math.cos(90.833 * rad) / denom) - Math.tan(lat * rad) * Math.tan(decl);
  if (cosHa > 1 || cosHa < -1) return { sunrise: `${dateStr}T06:30`, sunset: `${dateStr}T18:30` };
  const haDeg = Math.acos(cosHa) / rad;
  const tzHours = utcOffsetSec / 3600;
  const formatMinutes = (minutes: number) => {
    const wrapped = ((Math.round(minutes) % 1440) + 1440) % 1440;
    const hh = String(Math.floor(wrapped / 60)).padStart(2, "0");
    const mm = String(wrapped % 60).padStart(2, "0");
    return `${dateStr}T${hh}:${mm}`;
  };
  return {
    sunrise: formatMinutes(720 - 4 * (lon + haDeg) - eqTime + tzHours * 60),
    sunset: formatMinutes(720 - 4 * (lon - haDeg) - eqTime + tzHours * 60),
  };
}

function metSymbolToWmo(symbol: string | undefined, cloudCover = 0, fogArea = 0): number {
  const base = (symbol ?? "")
    .toLowerCase()
    .replace(/_(day|night|polartwilight)$/, "");
  if (!base) {
    if (fogArea >= 50) return 45;
    if (cloudCover >= 85) return 3;
    if (cloudCover >= 35) return 2;
    if (cloudCover >= 12) return 1;
    return 0;
  }
  if (base.includes("thunder")) return 95;
  if (base === "clearsky") return 0;
  if (base === "fair") return 1;
  if (base === "partlycloudy") return 2;
  if (base === "cloudy") return 3;
  if (base === "fog") return 45;
  if (base.includes("sleet")) return 66;
  if (base.includes("heavysnow")) return 75;
  if (base.includes("lightsnow") || base.includes("snowshowers")) return 71;
  if (base.includes("snow")) return 73;
  if (base.includes("heavyrainshowers")) return 82;
  if (base.includes("lightrainshowers")) return 80;
  if (base.includes("rainshowers")) return 81;
  if (base.includes("heavyrain")) return 65;
  if (base.includes("lightrain")) return 61;
  if (base.includes("rain")) return 63;
  return 2;
}

function isDayForLocalTime(localIso: string, sunrise: string, sunset: string, symbol?: string): number {
  if (symbol?.endsWith("_day")) return 1;
  if (symbol?.endsWith("_night")) return 0;
  return localIso >= sunrise && localIso < sunset ? 1 : 0;
}

function convertTemp(celsius: number, imperial: boolean): number {
  return Number((imperial ? celsius * 9 / 5 + 32 : celsius).toFixed(1));
}

function convertWind(metersPerSec: number, imperial: boolean): number {
  return Number((imperial ? metersPerSec * 2.236936 : metersPerSec * 3.6).toFixed(1));
}

function convertPrecip(mm: number, imperial: boolean): number {
  return Number((imperial ? mm / 25.4 : mm).toFixed(2));
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function convertMetNoToOpenMeteo(
  raw: Record<string, unknown>,
  place: { latitude: number; longitude: number },
  units: string,
): Record<string, ResourceValue> {
  const imperial = units === "imperial";
  const properties = (raw.properties ?? {}) as Record<string, unknown>;
  const timeseries = Array.isArray(properties.timeseries)
    ? (properties.timeseries as Array<Record<string, unknown>>)
    : [];
  if (!timeseries.length) {
    throw new OperationRejectedError("天气服务未返回有效时间序列");
  }

  const utcOffsetSeconds = estimateUtcOffsetSeconds(place.latitude, place.longitude);
  const solarCache = new Map<string, { sunrise: string; sunset: string }>();
  const getSolar = (dateStr: string) => {
    let cached = solarCache.get(dateStr);
    if (!cached) {
      cached = solarEventsLocal(dateStr, place.latitude, place.longitude, utcOffsetSeconds);
      solarCache.set(dateStr, cached);
    }
    return cached;
  };

  const nowMs = Date.now();
  let currentIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < timeseries.length; i += 1) {
    const tMs = Date.parse(String(timeseries[i]?.time ?? ""));
    if (!Number.isNaN(tMs)) {
      const diff = Math.abs(tMs - nowMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        currentIdx = i;
      }
    }
  }

  const extractStep = (entry: Record<string, unknown>) => {
    const localTime = toLocalIsoMinute(String(entry.time ?? ""), utcOffsetSeconds);
    const dateKey = localTime.slice(0, 10);
    const solar = getSolar(dateKey);
    const data = (entry.data ?? {}) as Record<string, unknown>;
    const instantDetails = (((data.instant as Record<string, unknown> | undefined)?.details) ?? {}) as Record<string, unknown>;
    const next1 = (data.next_1_hours ?? {}) as Record<string, unknown>;
    const next6 = (data.next_6_hours ?? {}) as Record<string, unknown>;
    const next12 = (data.next_12_hours ?? {}) as Record<string, unknown>;
    const next1Details = (next1.details ?? {}) as Record<string, unknown>;
    const next6Details = (next6.details ?? {}) as Record<string, unknown>;
    const symbol = String(
      (next1.summary as Record<string, unknown> | undefined)?.symbol_code
      ?? (next6.summary as Record<string, unknown> | undefined)?.symbol_code
      ?? (next12.summary as Record<string, unknown> | undefined)?.symbol_code
      ?? "",
    );
    const cloud = num(instantDetails.cloud_area_fraction);
    const fog = num(instantDetails.fog_area_fraction);
    const tempC = num(instantDetails.air_temperature);
    const apparentC = typeof instantDetails.apparent_air_temperature === "number"
      ? instantDetails.apparent_air_temperature
      : tempC;
    const windMs = num(instantDetails.wind_speed);
    const gustMs = typeof instantDetails.wind_speed_of_gust === "number"
      ? instantDetails.wind_speed_of_gust
      : windMs;
    const precipMm = typeof next1Details.precipitation_amount === "number"
      ? next1Details.precipitation_amount
      : typeof next6Details.precipitation_amount === "number"
        ? next6Details.precipitation_amount / 6
        : 0;
    const rawProb = next1Details.probability_of_precipitation ?? next6Details.probability_of_precipitation;
    const precipProb = typeof rawProb === "number"
      ? Math.round(rawProb)
      : precipMm > 0
        ? Math.min(95, Math.round(25 + precipMm * 22))
        : 0;

    return {
      localTime,
      dateKey,
      solar,
      symbol,
      code: metSymbolToWmo(symbol, cloud, fog),
      isDay: isDayForLocalTime(localTime, solar.sunrise, solar.sunset, symbol),
      temp: convertTemp(tempC, imperial),
      apparent: convertTemp(apparentC, imperial),
      tMax: typeof next6Details.air_temperature_max === "number" ? convertTemp(next6Details.air_temperature_max, imperial) : convertTemp(tempC, imperial),
      tMin: typeof next6Details.air_temperature_min === "number" ? convertTemp(next6Details.air_temperature_min, imperial) : convertTemp(tempC, imperial),
      humidity: Math.round(num(instantDetails.relative_humidity)),
      pressure: Number(num(instantDetails.air_pressure_at_sea_level, 1013).toFixed(1)),
      cloudCover: Math.round(cloud),
      windSpeed: convertWind(windMs, imperial),
      windGust: convertWind(gustMs, imperial),
      windDirection: Math.round(num(instantDetails.wind_from_direction)),
      precip: convertPrecip(precipMm, imperial),
      precipProb,
      uv: num(instantDetails.ultraviolet_index_clear_sky),
    };
  };

  const steps = timeseries.map(extractStep);
  const currentStep = steps[currentIdx] ?? steps[0]!;
  const hourlySlice = steps.slice(currentIdx, currentIdx + 36);

  const dayMap = new Map<string, {
    codes: number[];
    tMax: number;
    tMin: number;
    sunrise: string;
    sunset: string;
    uvMax: number;
    precipProbMax: number;
    windMax: number;
  }>();

  for (const step of steps) {
    const existing = dayMap.get(step.dateKey);
    if (!existing) {
      dayMap.set(step.dateKey, {
        codes: step.isDay ? [step.code] : [],
        tMax: Math.max(step.temp, step.tMax),
        tMin: Math.min(step.temp, step.tMin),
        sunrise: step.solar.sunrise,
        sunset: step.solar.sunset,
        uvMax: step.uv,
        precipProbMax: step.precipProb,
        windMax: step.windSpeed,
      });
    } else {
      if (step.isDay) existing.codes.push(step.code);
      existing.tMax = Math.max(existing.tMax, step.temp, step.tMax);
      existing.tMin = Math.min(existing.tMin, step.temp, step.tMin);
      existing.uvMax = Math.max(existing.uvMax, step.uv);
      existing.precipProbMax = Math.max(existing.precipProbMax, step.precipProb);
      existing.windMax = Math.max(existing.windMax, step.windSpeed);
    }
  }

  const dailyEntries = Array.from(dayMap.entries()).slice(0, 7);
  const dominantCode = (codes: number[], fallbackCode: number) => {
    if (!codes.length) return fallbackCode;
    // Prefer significant weather (thunder/snow/rain) if present, else modal daytime code.
    const severe = codes.find((c) => c >= 51);
    if (severe !== undefined) return severe;
    const counts = new Map<number, number>();
    for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallbackCode;
  };

  const offsetSign = utcOffsetSeconds >= 0 ? "+" : "-";
  const offsetHours = String(Math.floor(Math.abs(utcOffsetSeconds) / 3600)).padStart(2, "0");

  return {
    timezone: utcOffsetSeconds === 8 * 3600 ? "Asia/Shanghai" : `UTC${offsetSign}${offsetHours}:00`,
    utc_offset_seconds: utcOffsetSeconds,
    current: {
      time: currentStep.localTime,
      temperature_2m: currentStep.temp,
      relative_humidity_2m: currentStep.humidity,
      apparent_temperature: currentStep.apparent,
      is_day: currentStep.isDay,
      precipitation: currentStep.precip,
      weather_code: currentStep.code,
      cloud_cover: currentStep.cloudCover,
      pressure_msl: currentStep.pressure,
      wind_speed_10m: currentStep.windSpeed,
      wind_direction_10m: currentStep.windDirection,
      wind_gusts_10m: currentStep.windGust,
    },
    hourly: {
      time: hourlySlice.map((s) => s.localTime),
      temperature_2m: hourlySlice.map((s) => s.temp),
      weather_code: hourlySlice.map((s) => s.code),
      precipitation_probability: hourlySlice.map((s) => s.precipProb),
      is_day: hourlySlice.map((s) => s.isDay),
      wind_speed_10m: hourlySlice.map((s) => s.windSpeed),
    },
    daily: {
      time: dailyEntries.map(([date]) => date),
      weather_code: dailyEntries.map(([, d]) => dominantCode(d.codes, currentStep.code)),
      temperature_2m_max: dailyEntries.map(([, d]) => d.tMax),
      temperature_2m_min: dailyEntries.map(([, d]) => d.tMin),
      sunrise: dailyEntries.map(([, d]) => d.sunrise),
      sunset: dailyEntries.map(([, d]) => d.sunset),
      uv_index_max: dailyEntries.map(([, d]) => d.uvMax),
      precipitation_probability_max: dailyEntries.map(([, d]) => d.precipProbMax),
      wind_speed_10m_max: dailyEntries.map(([, d]) => d.windMax),
    },
  };
}

function rejectWeather(error: unknown, fallback: string): never {
  if (error instanceof OperationRejectedError) throw error;
  const message = error instanceof Error && error.message ? error.message : fallback;
  const isNetworkTimeout = message === 'fetch failed' || /aborted|timeout|timed out/i.test(message);
  throw new OperationRejectedError(isNetworkTimeout ? fallback : message);
}

/** Open-Meteo has no change stream. When api.open-meteo.com is unreachable, automatically fall back to MET Norway. */
export function registerWeatherResources(registry: {register(name: string, definition: ResourceDefinition): () => void}) {
  let openMeteoCooldownUntil = 0;

  const readJson = async (url: string, signal: AbortSignal, fallback: string, timeoutMs = 8000, maxRetries = 1) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': WEATHER_USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (!response.ok) {
          const error = new OperationRejectedError(`Weather service HTTP ${response.status}`);
          if (response.status >= 500 && attempt < maxRetries) throw new Error(error.message);
          throw error;
        }
        return await response.json() as Record<string, ResourceValue>;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof OperationRejectedError || attempt >= maxRetries) rejectWeather(error, fallback);
      }
    }
  };

  registry.register('extension.weather.search', {version:'1',cacheScope:'workspace',async load(input,context) {
    const query = (input as {query?:unknown})?.query;
    if (typeof query !== 'string' || query.length > 200) throw new OperationRejectedError('Invalid city search');
    if (!query.trim()) return {results:[]};
    const data = await readJson(
      `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({name:query.trim(),count:'6',language:'zh',format:'json'})}`,
      context.signal,
      '城市检索暂时不可用，请稍后重试',
    );
    return {results:data.results??[]};
  }});

  registry.register('extension.weather.location', {version:'1',async load(_input,context) {
    const data = await readJson(
      'https://ipwho.is/?fields=success,city,region,country,latitude,longitude,timezone',
      context.signal,
      '网络定位服务暂时不可用，请稍后重试',
    );
    if(data.success===false || typeof data.latitude!=='number' || typeof data.longitude!=='number') {
      throw new OperationRejectedError('网络定位未返回可用坐标');
    }
    return data;
  }});

  registry.register('extension.weather.forecast' , {
    version: '1', cacheScope: 'workspace', durable: true, poll: { intervalMs: 30 * 60 * 1000 },
    async load(input, context) {
      const value = input as {latitude: number; longitude: number; units: string};
      if (!value || !Number.isFinite(value.latitude) || Math.abs(value.latitude) > 90 || !Number.isFinite(value.longitude) || Math.abs(value.longitude) > 180 || !['metric','imperial'].includes(value.units)) {
        throw new OperationRejectedError('Invalid forecast parameters');
      }

      if (Date.now() >= openMeteoCooldownUntil) {
        try {
          const data = await readJson(
            forecastUrl(value, value.units),
            context.signal,
            '天气服务暂时不可用，请稍后重试',
            PRIMARY_FORECAST_TIMEOUT_MS,
            0,
          );
          openMeteoCooldownUntil = 0;
          return {
            current: data.current ?? null,
            hourly: data.hourly ?? null,
            daily: data.daily ?? null,
            timezone: data.timezone ?? null,
            utc_offset_seconds: data.utc_offset_seconds ?? null,
          };
        } catch (primaryError) {
          context.signal.throwIfAborted();
          openMeteoCooldownUntil = Date.now() + FALLBACK_COOLDOWN_MS;
          try {
            const metUrl = `${MET_NO_ENDPOINT}?lat=${value.latitude.toFixed(4)}&lon=${value.longitude.toFixed(4)}`;
            const metRaw = await readJson(metUrl, context.signal, '天气服务暂时不可用，请稍后重试', 10000);
            return convertMetNoToOpenMeteo(metRaw, value, value.units);
          } catch {
            context.signal.throwIfAborted();
            throw primaryError;
          }
        }
      }

      const metUrl = `${MET_NO_ENDPOINT}?lat=${value.latitude.toFixed(4)}&lon=${value.longitude.toFixed(4)}`;
      const metRaw = await readJson(metUrl, context.signal, '天气服务暂时不可用，请稍后重试', 10000);
      return convertMetNoToOpenMeteo(metRaw, value, value.units);
    },
  });
}
