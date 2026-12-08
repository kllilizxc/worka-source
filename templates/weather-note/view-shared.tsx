import { useMutation, useNote, useUi } from "@realiz3r/worka-react";
import { Button } from '@/components/ui/button';
import { useId, useMemo } from "react";
import { ui } from "./messages";
import { weatherForConfig, weatherMatches } from "./forecast";
/* ------------------------------------------------------------------ *
 * WMO 天气代码 → 中文描述 + 视觉分组
 * ------------------------------------------------------------------ */
type Group = "clear" | "partly" | "cloudy" | "fog" | "drizzle" | "rain" | "snow" | "thunder";
const CONDITIONS: Record<number, {
    label: string;
    group: Group;
}> = {
    0: { get label() { return ui("晴"); }, group: "clear" },
    1: { get label() { return ui("晴间多云"); }, group: "partly" },
    2: { get label() { return ui("多云"); }, group: "partly" },
    3: { get label() { return ui("阴"); }, group: "cloudy" },
    45: { get label() { return ui("有雾"); }, group: "fog" },
    48: { get label() { return ui("冻雾"); }, group: "fog" },
    51: { get label() { return ui("毛毛雨"); }, group: "drizzle" },
    53: { get label() { return ui("毛毛雨"); }, group: "drizzle" },
    55: { get label() { return ui("浓毛毛雨"); }, group: "drizzle" },
    56: { get label() { return ui("冻毛毛雨"); }, group: "drizzle" },
    57: { get label() { return ui("浓冻毛毛雨"); }, group: "drizzle" },
    61: { get label() { return ui("小雨"); }, group: "rain" },
    63: { get label() { return ui("中雨"); }, group: "rain" },
    65: { get label() { return ui("大雨"); }, group: "rain" },
    66: { get label() { return ui("冻雨"); }, group: "rain" },
    67: { get label() { return ui("强冻雨"); }, group: "rain" },
    71: { get label() { return ui("小雪"); }, group: "snow" },
    73: { get label() { return ui("中雪"); }, group: "snow" },
    75: { get label() { return ui("大雪"); }, group: "snow" },
    77: { get label() { return ui("米雪"); }, group: "snow" },
    80: { get label() { return ui("阵雨"); }, group: "rain" },
    81: { get label() { return ui("强阵雨"); }, group: "rain" },
    82: { get label() { return ui("暴雨"); }, group: "rain" },
    85: { get label() { return ui("阵雪"); }, group: "snow" },
    86: { get label() { return ui("强阵雪"); }, group: "snow" },
    95: { get label() { return ui("雷阵雨"); }, group: "thunder" },
    96: { get label() { return ui("雷阵雨伴冰雹"); }, group: "thunder" },
    99: { get label() { return ui("强雷雨伴冰雹"); }, group: "thunder" },
};
export function conditionOf(code: number | undefined): {
    label: string;
    group: Group;
} {
    return CONDITIONS[code ?? -1] ?? { label: ui("天气未知"), group: "cloudy" };
}
/**
 * 每类天气一套天空色：底色统一压到深色区间，使白色正文在小字号下也够对比，
 * 明亮的一侧交给天气图形背后的光晕，而不是靠整片浅色背景。
 */
const SKY: Record<Group, {
    day: string;
    night: string;
}> = {
    clear: {
        day: "var(--card)",
        night: "var(--card)",
    },
    partly: {
        day: "var(--card)",
        night: "var(--card)",
    },
    cloudy: {
        day: "var(--card)",
        night: "var(--card)",
    },
    fog: {
        day: "var(--card)",
        night: "var(--card)",
    },
    drizzle: {
        day: "var(--card)",
        night: "var(--card)",
    },
    rain: {
        day: "var(--card)",
        night: "var(--card)",
    },
    snow: {
        day: "var(--card)",
        night: "var(--card)",
    },
    thunder: {
        day: "var(--card)",
        night: "var(--card)",
    },
};
export function skyOf(group: Group, isDay: boolean): string {
    return (SKY[group] ?? SKY.cloudy)[isDay ? "day" : "night"];
}
/* ------------------------------------------------------------------ *
 * 自绘天气图形（不依赖图标库，日/夜与明暗底色都能保持清晰）
 * ------------------------------------------------------------------ */
type Ink = {
    sun: string;
    sunCore: string;
    cloud: string;
    cloudBack: string;
    rain: string;
    snow: string;
    bolt: string;
    moon: string;
};
const INK: Record<"glass" | "paper", Ink> = {
    glass: {
        sun: "var(--chart-1)",
        sunCore: "var(--chart-1)",
        cloud: "var(--muted-foreground)",
        cloudBack: "var(--muted-foreground)",
        rain: "var(--chart-1)",
        snow: "var(--chart-1)",
        bolt: "var(--chart-1)",
        moon: "var(--chart-1)",
    },
    paper: {
        sun: "var(--chart-1)",
        sunCore: "var(--chart-1)",
        cloud: "var(--chart-1)",
        cloudBack: "var(--chart-1)",
        rain: "var(--chart-1)",
        snow: "var(--chart-1)",
        bolt: "var(--chart-1)",
        moon: "var(--chart-1)",
    },
};
function SunShape({ ink, cx, cy, r, rays = true }: {
    ink: Ink;
    cx: number;
    cy: number;
    r: number;
    rays?: boolean;
}) {
    useUi(ui);
    return (<g transform={`translate(${cx} ${cy})`}>
      {rays ? (<g stroke={ink.sun} strokeWidth="3" strokeLinecap="round">
          {Array.from({ length: 8 }, (_, index) => {
                const angle = (index * 45 * Math.PI) / 180;
                return (<line key={index} x1={Math.cos(angle) * (r + 6)} y1={Math.sin(angle) * (r + 6)} x2={Math.cos(angle) * (r + 12)} y2={Math.sin(angle) * (r + 12)}/>);
            })}
        </g>) : null}
      <circle r={r} fill={ink.sunCore}/>
      <circle r={r * 0.62} fill={ink.sun}/>
    </g>);
}
function MoonShape({ ink, cx, cy, r }: {
    ink: Ink;
    cx: number;
    cy: number;
    r: number;
}) {
    useUi(ui);
    const maskId = `wx-moon-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
    return (<g>
      <mask id={maskId}>
        <rect x="0" y="0" width="72" height="72" fill="black"/>
        <circle cx={cx} cy={cy} r={r} fill="white"/>
        <circle cx={cx + r * 0.62} cy={cy - r * 0.42} r={r * 0.92} fill="black"/>
      </mask>
      <circle cx={cx} cy={cy} r={r} fill={ink.moon} mask={`url(#${maskId})`}/>
    </g>);
}
function CloudShape({ ink, x, y, scale, back = false }: {
    ink: Ink;
    x: number;
    y: number;
    scale: number;
    back?: boolean;
}) {
    useUi(ui);
    return (<g transform={`translate(${x} ${y}) scale(${scale})`} fill={back ? ink.cloudBack : ink.cloud}>
      <circle cx="20" cy="30" r="10"/>
      <circle cx="33" cy="23" r="13.5"/>
      <circle cx="46" cy="30" r="10"/>
      <rect x="18" y="29" width="30" height="11.5" rx="5.75"/>
    </g>);
}
export function WeatherGlyph({ code, isDay, size = 46, tone = "glass" }: {
    code: number | undefined;
    isDay: boolean;
    size?: number;
    tone?: "glass" | "paper";
}) {
    useUi(ui);
    const { group } = conditionOf(code);
    const ink = INK[tone];
    const night = !isDay;
    const drops = (y: number, length: number) => (<g stroke={ink.rain} strokeWidth="3.2" strokeLinecap="round">
      <line x1="24" y1={y} x2={22} y2={y + length}/>
      <line x1="36" y1={y} x2="34" y2={y + length}/>
      <line x1="48" y1={y} x2="46" y2={y + length}/>
    </g>);
    const flakes = (<g fill={ink.snow}>
      <circle cx="24" cy="47" r="2.6"/>
      <circle cx="36" cy="47" r="2.6"/>
      <circle cx="48" cy="47" r="2.6"/>
      <circle cx="30" cy="56" r="2.6"/>
      <circle cx="42" cy="56" r="2.6"/>
    </g>);
    return (<svg viewBox="0 0 72 72" width={size} height={size} className="wx-glyph" aria-hidden="true" focusable="false">
      {group === "clear" ? (night ? <MoonShape ink={ink} cx={36} cy={36} r={15}/> : <SunShape ink={ink} cx={36} cy={36} r={14}/>) : null}

      {group === "partly" ? (<>
          {night ? <MoonShape ink={ink} cx={26} cy={25} r={11}/> : <SunShape ink={ink} cx={26} cy={25} r={10}/>}
          <CloudShape ink={ink} x={6} y={10} scale={0.95}/>
        </>) : null}

      {group === "cloudy" ? (<>
          <CloudShape ink={ink} x={-5} y={-6} scale={0.78} back/>
          <CloudShape ink={ink} x={9} y={9} scale={0.95}/>
        </>) : null}

      {group === "fog" ? (<>
          <CloudShape ink={ink} x={6} y={-6} scale={0.95}/>
          <g stroke={ink.cloud} strokeWidth="3" strokeLinecap="round" opacity="0.85">
            <line x1="12" y1="45" x2="60" y2="45"/>
            <line x1="18" y1="54" x2="54" y2="54"/>
            <line x1="25" y1="63" x2="47" y2="63"/>
          </g>
        </>) : null}

      {group === "drizzle" ? (<>
          <CloudShape ink={ink} x={6} y={-6} scale={0.95}/>
          <g stroke={ink.rain} strokeWidth="3.2" strokeLinecap="round">
            <line x1="26" y1="44" x2="24" y2="50"/>
            <line x1="38" y1="44" x2="36" y2="50"/>
            <line x1="50" y1="44" x2="48" y2="50"/>
          </g>
        </>) : null}

      {group === "rain" ? (<>
          <CloudShape ink={ink} x={6} y={-6} scale={0.95}/>
          {drops(43, 12)}
        </>) : null}

      {group === "snow" ? (<>
          <CloudShape ink={ink} x={6} y={-6} scale={0.95}/>
          {flakes}
        </>) : null}

      {group === "thunder" ? (<>
          <CloudShape ink={ink} x={6} y={-8} scale={0.95}/>
          <path d="M38 40 L26 58 L35 58 L31 69 L45 49 L36 49 Z" fill={ink.bolt}/>
        </>) : null}
    </svg>);
}
/* ------------------------------------------------------------------ *
 * 文本与数值格式化
 * ------------------------------------------------------------------ */
const WEEKDAYS = () => [ui("周日"), ui("周一"), ui("周二"), ui("周三"), ui("周四"), ui("周五"), ui("周六")];
const COMPASS = () => [ui("北"), ui("东北"), ui("东"), ui("东南"), ui("南"), ui("西南"), ui("西"), ui("西北")];
export function hourLabel(iso: string): string {
    const match = /T(\d{2})/.exec(iso);
    return match ? ui("{p0}时", { p0: Number(match[1]) }) : "";
}
export function clockLabel(iso: string): string {
    const match = /T(\d{2}:\d{2})/.exec(iso);
    return match?.[1] ?? "—";
}
export function dayLabel(date: string, index: number): string {
    if (index === 0)
        return ui("今天");
    if (index === 1)
        return ui("明天");
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isNaN(parsed.getTime()) ? date : WEEKDAYS()[parsed.getUTCDay()] ?? date;
}
export function compass(degrees: number): string {
    return COMPASS()[Math.round(degrees / 45) % 8] ?? ui("北");
}
export function round(value: number | undefined): string {
    return Number.isFinite(value) ? String(Math.round(value as number)) : "—";
}
/* ------------------------------------------------------------------ *
 * 骨架：图标按钮 / 状态点
 * ------------------------------------------------------------------ */
export function RefreshButton({ busy, onPress, label = ui("刷新") }: {
    busy: boolean;
    onPress: () => void;
    label?: string;
}) {
    useUi(ui);
    return (<Button size="sm" className={`wx-iconbtn${busy ? " is-busy" : ""}`} onClick={onPress} disabled={busy} aria-label={label}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/>
        <path d="M20.6 4.2v5h-5"/>
      </svg>
    </Button>);
}
export function Dots() {
    useUi(ui);
    return (<span className="wx-dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>);
}
export function useWeather() {
    useUi(ui);
    const { config, actions, mutations, useQuery, metadata, host, layout } = useNote<typeof import("./actions")>();
    const forecast = useQuery('view', {}, {
        prepare: ({ refresh, data: value }) => refresh || value?.status === 'pending' || value?.status === 'ok' && value.stale === true || value?.status === 'error' && !value.current
            ? actions.refreshForecast({ onlyIfMissing: !refresh }) : Promise.resolve(),
        hasContent: value => value.status === 'ok' && !value.stale || value.status === 'empty',
    });
    const data = { ...weatherForConfig(forecast.data, config), ...config };
    const refreshWrite = useMutation(actions.refreshForecast, {
        query: forecast,
        confirm: (result) => result.status === 'ok' && !result.stale && weatherMatches(result, config),
    });
    const refresh = () => refreshWrite.mutate({});
    const local = useMutation();
    const usePlace = useMutation(mutations.usePlace, { query: forecast });
    const locateByNetwork = useMutation(actions.locateByNetwork, { query: forecast });
    const setUnits = useMutation(mutations.setUnits, { query: forecast });
    const writes = [usePlace, locateByNetwork, setUnits, refreshWrite];
    const busy = local.pending || writes.some(write => write.status === 'pending');
    const clearError = () => { local.clearError(); writes.forEach(write => write.reset()); };
    const message = (local.error ?? writes.find(write => write.error)?.error)?.message ?? null;
    const current = data.current ?? null;
    const hourly = useMemo(() => (data.hourly ?? []).slice(0, 24), [data.hourly]);
    const daily = data.daily ?? [];
    const condition = conditionOf(current?.code ?? daily[0]?.code);
    const sky = skyOf(condition.group, current?.isDay ?? true);
    const stale = data.status === "error" || !!forecast.error;
    const metric = (data.units ?? "metric") !== "imperial";
    const tempUnit = metric ? "°C" : "°F";
    const speedUnit = metric ? "km/h" : "mph";
    const precipUnit = metric ? "mm" : "in";
    const run = (work: () => Promise<unknown>) => {
        if (busy)
            return;
        void local.run(work);
    };
    const updated = data.current?.time ? ui("观测时间 {p0}", { p0: clockLabel(data.current.time) }) : ui("尚无观测数据");
    const placeName = data.place?.name ?? ui("未设置城市");
    const region = [data.place?.admin1, data.place?.country]
        .filter((item): item is string => Boolean(item) && !item!.includes(placeName) && !placeName.includes(item!))
        .join(" · ");
    const placeLine = region ? `${placeName} · ${region}` : placeName;
    return { config, actions, usePlace, locateByNetwork, setUnits, useQuery, metadata, host, layout, forecast, data, refresh, busy, clearError, message, current, hourly, daily, condition, sky, stale, metric, tempUnit, speedUnit, precipUnit, run, updated, placeName, placeLine };
}
export const styles = `
.wx{box-sizing:border-box;width:100%;margin-inline:auto;color:var(--foreground);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.5;border-radius:18px;overflow:hidden;text-shadow:none}
[data-theme="dark"] .wx{--wx-theme-shade:color-mix(in srgb,var(--card) 45%,transparent)}
.wx *{box-sizing:border-box}
.wx h3,.wx p,.wx ul{margin:0;padding:0}
.wx sup{font-size:.36em;font-weight:300;line-height:1;margin:.3em 0 0 .06em;opacity:.8}
.wx-glyph{display:block;filter:drop-shadow(0 3px 7px var(--foreground))}
.wx-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
.wx-place{display:inline-flex;align-items:center;gap:5px;font-size:13px;font-weight:600;letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wx-top-actions{display:flex;align-items:center;gap:8px}
.wx-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-width:0;padding:0;border:0;border-radius:50%;background:var(--card);color:var(--foreground);cursor:pointer;transition:background .15s,transform .15s;text-shadow:none}
.wx-iconbtn:hover{background:var(--card)}
.wx-iconbtn:active{transform:scale(.94)}
.wx-iconbtn[data-disabled]{opacity:.6;cursor:default}
.wx-iconbtn.is-busy svg{animation:wx-spin 1s linear infinite}
@keyframes wx-spin{to{transform:rotate(360deg)}}
.wx-glassbtn{height:auto;min-height:28px;padding:5px 12px;border-radius:999px;border:1px solid var(--border);background:var(--card);color:var(--foreground);font-size:12px;font-family:inherit;cursor:pointer;transition:background .15s;text-shadow:none}
.wx-glassbtn:hover{background:var(--card)}
.wx-glassbtn[data-disabled]{opacity:.6;cursor:default}
.wx-temp{display:flex;align-items:flex-start;font-size:64px;font-weight:250;line-height:.98;letter-spacing:-.055em;font-variant-numeric:tabular-nums}
.wx-cond{font-size:15px;font-weight:600;margin-top:8px}
.wx-sub{font-size:12px;opacity:.86;margin-top:5px}

/* compact */
.wx-compact{min-height:100dvh;box-sizing:border-box;padding:16px 18px 12px;display:flex;flex-direction:column}
.wx-compact .wx-hero{flex:1}
.wx-compact .wx-placeholder{flex:1;align-content:center;padding-block:20px}
.wx-hero{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px}
.wx-hero-text{min-width:0}
.wx-strip{display:grid;grid-template-columns:repeat(6,1fr);gap:2px;margin-top:12px;padding-top:10px;border-top:1px solid var(--border)}
.wx-strip-cell{display:grid;justify-items:center;gap:5px;font-size:12px}
.wx-strip-cell span{opacity:.84;white-space:nowrap}
.wx-strip-cell b{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums}
.wx-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;font-size:12px;opacity:.88}
.wx-placeholder{display:grid;justify-items:center;gap:10px;padding:18px 0 6px;text-align:center}
.wx-placeholder p{font-size:12px;opacity:.85;max-width:80%}
.wx-placeholder-wide{padding:26px 0 20px}
/* On the sky the call to action is frosted glass in the sky's own ink, not the palette accent. */
.wx-sky-btn{color:var(--foreground);background:var(--card);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);font-weight:600}
.wx-sky-btn:hover{background:var(--card)}

/* expanded */
.wx-expanded{background:var(--background);color:var(--foreground);text-shadow:none;border-radius:18px}
.wx-setup{min-height:100dvh;display:grid;place-items:center;padding:32px 24px}
.wx-setup-content{width:100%;max-width:540px;text-align:center}
.wx-setup-content>.wx-glyph{margin:0 auto 20px}
.wx-setup h2{font-size:24px;font-weight:600;letter-spacing:-.03em}
.wx-setup-content>p{margin:12px 0 28px;color:var(--muted-foreground);line-height:1.8}
.wx-setup .wx-search{text-align:left;border:0;padding:0;background:transparent}
.wx-setup .wx-search-field{flex-basis:100%;min-width:0}
.wx-setup .wx-search-row{justify-content:center;row-gap:14px}
.wx-setup-content>small{display:block;margin-top:4px;color:var(--muted-foreground);font-size:12px}
.wx-band{padding:20px 26px 22px;color:var(--foreground);text-shadow:none}
.wx-band-main{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-top:12px}
.wx-band .wx-temp{font-size:74px}
.wx-band-temp{min-width:0}
.wx-facts{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:14px;margin-top:20px;padding-top:16px;border-top:1px solid var(--border)}
.wx-facts>div{min-width:0}
.wx-facts span{display:block;font-size:12px;opacity:.86;margin-bottom:4px}
.wx-facts b{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.wx-facts b small{font-size:12px;font-weight:400;opacity:.82;margin-left:2px}
.wx-body{padding:20px 26px 22px;background:var(--background)}
.wx-panel+.wx-panel{margin-top:22px}
.wx-panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px}
.wx-panel-head h3{font-size:14px;font-weight:650;color:var(--foreground);white-space:nowrap}
.wx-panel-head span{font-size:12px;color:var(--muted-foreground);text-align:right}
.wx-chart{display:block;width:100%;height:auto}
.wx-chart-temp{font-size:12px;font-weight:600;fill:var(--primary);font-family:inherit}
.wx-chart-temp.is-cool{fill:var(--muted-foreground)}
.wx-chart-label{font-size:12px;fill:var(--muted-foreground);font-family:inherit}
.wx-days{display:grid;gap:2px}
.wx-day{display:grid;grid-template-columns:48px 30px 1fr 42px 38px 132px 38px;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)}
.wx-day:last-child{border-bottom:0}
.wx-day-name{font-size:13px;white-space:nowrap;color:var(--foreground);font-weight:600}
.wx-day-cond{font-size:12px;color:var(--muted-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wx-day-pop{font-size:12px;color:var(--foreground);text-align:right;font-variant-numeric:tabular-nums}
.wx-day-min{font-size:12px;color:var(--muted-foreground);text-align:right;font-variant-numeric:tabular-nums}
.wx-day-max{font-size:13px;color:var(--foreground);font-weight:600;text-align:right;font-variant-numeric:tabular-nums}
.wx-day-track{position:relative;display:block;height:5px;border-radius:999px;background:var(--border)}
.wx-day-track i{position:absolute;top:0;height:5px;border-radius:999px;background:var(--card)}
.wx-search{margin-bottom:20px;padding:14px 16px;border:1px solid var(--border);border-radius:14px;background:var(--card)}
.wx-search-row{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.wx-search-field{flex:1;min-width:200px}
.wx-results{list-style:none;margin-top:12px!important;display:grid;gap:2px}
.wx-results li{display:flex;align-items:center;gap:10px;padding:7px 2px;border-top:1px solid var(--border)}
.wx-result-name{font-size:13px;font-weight:600;color:var(--foreground)}
.wx-result-area{flex:1;font-size:12px;color:var(--muted-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wx-message{margin-top:10px!important;font-size:12px;color:var(--warning)}
.wx-footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:22px;padding-top:14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted-foreground)}
.wx-source{margin-left:auto;text-align:right}
.wx-warn{color:var(--foreground)}
.wx-body .wx-warn{color:var(--warning)}
.wx-dots{display:inline-flex;gap:4px;margin-left:6px;vertical-align:middle}
.wx-dots i{width:4px;height:4px;border-radius:50%;background:currentColor;opacity:.5;animation:wx-blink 1.1s infinite}
.wx-dots i:nth-child(2){animation-delay:.18s}
.wx-dots i:nth-child(3){animation-delay:.36s}
@keyframes wx-blink{0%,80%,100%{opacity:.25}40%{opacity:.9}}
@media(max-width:640px){
  .wx-band{padding:18px 18px 20px}
  .wx-body{padding:14px}
  .wx-search-field{min-width:0;flex-basis:100%}
  .wx input{font-size:16px}
  .wx-glassbtn{min-height:40px}
  .wx-glassbtn{white-space:nowrap;flex-shrink:0}
  .wx-top{align-items:flex-start}
  /* Long place names wrap onto a second line instead of losing the country. */
  .wx-expanded .wx-place{white-space:normal;min-width:0;align-items:flex-start;line-height:1.4;padding-top:10px}
  .wx-expanded .wx-place svg{flex-shrink:0;margin-top:2px}
  .wx-iconbtn{width:40px;height:40px}
  /* The larger target overlaps the card padding instead of pushing the hero down. */
  .wx-compact .wx-iconbtn{margin:-6px -8px -6px 0}
  .wx-day>span{min-width:0;overflow-wrap:anywhere}
  .wx-facts{grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
  .wx-day{grid-template-columns:76px 24px minmax(0,1fr) 30px 48px 30px;gap:6px}
  .wx-day-pop{display:none}
  .wx-band .wx-temp{font-size:62px}
  .wx-source{margin-left:0;text-align:left}
}
`;
