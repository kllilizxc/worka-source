import { z, OperationRejectedError, type NoteMutationContext } from "@realiz3r/worka-runtime";
import { note, unitsSchema, placeSchema, placeCandidateSchema, weatherConfigSchema, weatherForecastSchema, type Units, type Place, type WeatherConfig } from "./model";
import { normalize, num } from "./forecast";
export { note } from "./model";

/**
 * 天气便笺的后台能力。
 *
 * 数据源：Open-Meteo（https://open-meteo.com）——免费、无需 API Key、
 * 非商业用途无需注册；其他用途请查看服务条款。地名检索使用同一家的 Geocoding API。
 * 框架适配器负责共享预报读取与新鲜度；便笺只保存城市配置并投影展示结果。
 */

const configResultSchema = weatherConfigSchema.partial();

export const view = note.query({description:"读取当前城市天气预报。",input:z.object({}).nullable(),output:weatherForecastSchema,visibility:'private',requiresConfig:false}, async (ctx, _input) => {
    const config = await ctx.config.read();
    if (!config.place) return { status: 'empty' as const, current: null, hourly: [], daily: [] };
    const units = config.units ?? 'metric';
    const forecastFor = { latitude: config.place.latitude, longitude: config.place.longitude, units };
    const forecast = await ctx.resources.read<Record<string, unknown>>({ name: 'extension.weather.forecast', input: forecastFor });
    if (!forecast.data) return { forecastFor, status: forecast.error ? 'error' as const : 'pending' as const, error: forecast.error ?? null, current: null, hourly: [], daily: [] };
    return { ...normalize(forecast.data!), forecastFor, status: forecast.error ? 'error' as const : 'ok' as const, stale: forecast.stale === true, error: forecast.error ?? null };
  });
export const searchPlaces = note.action({description:"按名称检索天气城市。",idempotent:true,input:z.object({query:z.string()}),output:z.object({results:z.array(placeCandidateSchema)}),visibility:'private',requiresConfig:false}, async (ctx, input) => {
  const query = (input.query ?? "").trim();
  if (query.length < 1) return { results: [] };
  const snapshot = await ctx.resources.revalidate<Record<string, unknown>>({name:'extension.weather.search',input:{query}});
  if (snapshot.error || !snapshot.data) throw new OperationRejectedError(snapshot.error ?? '城市检索失败');
  const payload = snapshot.data;
  const results = Array.isArray(payload.results) ? (payload.results as Record<string, unknown>[]) : [];
  return {
    results: results.map((item) => ({
      name: String(item.name ?? ""),
      admin1: item.admin1 ? String(item.admin1) : undefined,
      country: item.country ? String(item.country) : undefined,
      latitude: num(item.latitude),
      longitude: num(item.longitude),
      timezone: item.timezone ? String(item.timezone) : undefined,
    })),
  };
  });

/** Explicit ingestion; queries only observe the published provider snapshot. */
export const refreshForecast = note.action({ description: "刷新当前城市天气预报。", idempotent: true, visibility: 'private', requiresConfig: false,
  input: z.object({ onlyIfMissing: z.boolean().optional() }), output: z.object({ status: z.enum(['empty', 'ready']) }),
}, async (ctx, input) => {
  const current = await ctx.runQuery(view, {});
  if (!current.forecastFor) return { status: 'empty' as const };
  if (input.onlyIfMissing && current.status === 'ok' && !current.stale) return { status: 'ready' as const };
  const snapshot = await ctx.resources.revalidate<Record<string, unknown>>({ name: 'extension.weather.forecast', input: current.forecastFor });
  if (snapshot.error || !snapshot.data) throw new OperationRejectedError(snapshot.error ?? '天气预报尚未就绪');
  normalize(snapshot.data);
  return { status: 'ready' as const };
});
export const triggers = note.triggers([
  { id: 'initial-forecast', on: { type: 'install' }, run: refreshForecast, input: { onlyIfMissing: true } },
  { id: 'periodic-forecast', on: { type: 'interval', everyMs: 30 * 60 * 1000 }, run: refreshForecast },
]);

async function updateConfig(ctx: NoteMutationContext<typeof note>, patch: Partial<WeatherConfig>) {
  const current = await ctx.config.read();
  if (Object.entries(patch).every(([key,value]) => JSON.stringify(current[key as keyof WeatherConfig]) === JSON.stringify(value))) return current;
  await ctx.config.update(patch);
  await ctx.scheduler.runAfter(0, refreshForecast, {});
  return ctx.config.read();
}

/** 切换公制 / 英制单位并重新拉取。 */
export const setUnits = note.mutation({description:"切换天气显示单位。",input:z.object({units:unitsSchema}),output:configResultSchema,visibility:'private',requiresConfig:false}, async (ctx, input) => {
  const units: Units = input.units === "imperial" ? "imperial" : "metric";
  return updateConfig(ctx, { units });
});

/** 使用检索结果里的城市，并立即刷新。 */
export const usePlace = note.mutation({description:"保存选中的天气城市。",input:z.object({place:placeSchema}),output:configResultSchema,visibility:'private',requiresConfig:false}, async (ctx, input) => {
  const raw = input.place;
  if (!raw || typeof raw.latitude !== "number" || typeof raw.longitude !== "number") throw new OperationRejectedError("城市坐标无效");
  const place: Place = {
    name: String(raw.name ?? "未知地点"),
    admin1: raw.admin1 ? String(raw.admin1) : undefined,
    country: raw.country ? String(raw.country) : undefined,
    latitude: raw.latitude,
    longitude: raw.longitude,
    timezone: raw.timezone ? String(raw.timezone) : undefined,
    source: raw.source ?? "search",
  };
  return updateConfig(ctx, { place });
});

/** 城市检索（Open-Meteo Geocoding，免费无需密钥）。 */


/**
 * 按网络出口位置定位（ipwho.is，免费无需密钥）。
 * 出口 IP 可能与真实所在地不同；设置时仅在没有城市选择时作为默认值。
 */
export const locateByNetwork = note.action({description:"按网络出口位置设置天气城市。",input:z.object({reason:z.string().optional()}).default({}),output:configResultSchema.extend({place:placeSchema}),visibility:'private',requiresConfig:false}, async (ctx, _input) => {
  const snapshot = await ctx.resources.revalidate<Record<string, unknown>>({name:'extension.weather.location',input:{}});
  if (snapshot.error || !snapshot.data) throw new OperationRejectedError(snapshot.error ?? '定位失败');
  const payload = snapshot.data;
  if (payload.success === false || typeof payload.latitude !== "number" || typeof payload.longitude !== "number") {
    throw new OperationRejectedError("网络定位未返回可用坐标");
  }
  const timezone = typeof payload.timezone === "object" && payload.timezone !== null
    ? (payload.timezone as Record<string, unknown>).id
    : payload.timezone;
  const place: Place = {
    name: String(payload.city ?? "网络位置"),
    admin1: payload.region ? String(payload.region) : undefined,
    country: payload.country ? String(payload.country) : undefined,
    latitude: payload.latitude,
    longitude: payload.longitude,
    timezone: typeof timezone === "string" ? timezone : undefined,
    source: "network",
  };
  const result = await ctx.runMutation(usePlace, { place });
  return { ...result, place };
});
