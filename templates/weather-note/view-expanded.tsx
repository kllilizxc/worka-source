import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Input } from "@/components/ui/input";
import { useState } from "react";
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { QueryState, useMutation } from "@realiz3r/worka-react";
import { ui } from "./messages";
import type { DayPoint, PlaceCandidate } from "./model";
import { useWeather, styles, WeatherGlyph, RefreshButton, conditionOf, round, hourLabel, clockLabel, dayLabel, compass } from "./view-shared";
export default function Expanded() {
    const { forecast, data, metadata, usePlace, locateByNetwork, setUnits, actions, layout, busy, clearError, message, current, hourly, daily, condition, sky, stale, metric, tempUnit, speedUnit, precipUnit, run, refresh, updated, placeLine } = useWeather();
    const [query, setQuery] = useState("");
    const [submittedQuery, setSubmittedQuery] = useState("");
    const placeSearch = useMutation(actions.searchPlaces);
    const results = placeSearch.data?.results ?? [];
    const searching = placeSearch.status === 'pending';
    const [panelOpen, setPanelOpen] = useState(false);
    const runSearch = () => {
        const trimmed = query.trim();
        if (!trimmed || busy)
            return;
        clearError();
        setSubmittedQuery(trimmed);
        void placeSearch.mutate({ query: trimmed });
    };
    const searchMessage = placeSearch.error?.message ?? (submittedQuery && !searching && placeSearch.data?.results.length === 0 ? ui("没有找到匹配的城市") : null);
    const choose = async (place: PlaceCandidate) => {
        if (busy || !await usePlace.mutate({ place }))
            return;
        setSubmittedQuery("");
        placeSearch.reset();
        setQuery("");
        setPanelOpen(false);
    };
    const locate = async () => {
        if (!busy && await locateByNetwork.mutate({}))
            setPanelOpen(false);
    };
    const selectUnits = (units: "metric" | "imperial") => {
        if (busy || units === (metric ? "metric" : "imperial"))
            return;
        return setUnits.mutate({ units });
    };
    const searchPanel = (<section className="wx-search">
      <div className="wx-search-row">
        <div className="wx-search-field"><Label>{data.place ? ui("切换城市") : ui("选择城市")}</Label><Input aria-label={ui("输入城市名，例如 杭州 / Tokyo")} placeholder={ui("输入城市名，例如 杭州 / Tokyo")} value={query} onChange={event => setQuery(event.target.value)} type="search" onKeyDown={event => { if (event.key === "Enter")
        (() => void runSearch())(); }}/><Button aria-label={ui("清空搜索")} type="button" variant="ghost" onClick={() => setQuery("")}>×</Button></div>
        <Button size="sm" variant={data.place ? "secondary" : "default"} disabled={busy || searching || !query.trim()} onClick={() => void runSearch()}>
          {searching ? ui("搜索中…") : ui("搜索")}
        </Button>
        <Button size="sm" variant={data.place ? "ghost" : "secondary"} disabled={busy} onClick={() => void locate()}>
          {ui.rich("按网络定位")}</Button>
      </div>
      {results.length ? (<ul className="wx-results">
          {results.map((item, index) => (<li key={`${item.name}-${item.latitude}-${index}`}>
              <span className="wx-result-name">{item.name}</span>
              <span className="wx-result-area">{[item.admin1, item.country].filter(Boolean).join(" · ")}</span>
              <Button size="sm" variant="ghost" onClick={() => void choose(item)}>
                {ui.rich("使用")}</Button>
            </li>))}
        </ul>) : null}
      {message || searchMessage ? <p className="wx-message" role="alert">{message ?? searchMessage}</p> : null}
    </section>);
    /* ----------------------------- expanded ---------------------------- */
    if (!data.place) {
        return <section className="wx wx-expanded wx-setup">
      <style>{styles}</style>
      <div className="wx-setup-content">
        <WeatherGlyph code={1} isDay size={88} tone="paper"/>
        <h2>{ui.rich("从你的城市开始")}</h2>
        <p>{ui.rich("选择城市，查看实时天气、逐小时预报和未来几天的变化。")}</p>
        {searchPanel}
        <small>{ui.rich("之后随时可以更换城市。")}</small>
      </div>
    </section>;
    }
    const temps = hourly.map((point) => point.temperature);
    const minTemp = temps.length ? Math.min(...temps) : 0;
    const maxTemp = temps.length ? Math.max(...temps) : 1;
    const span = Math.max(1, maxTemp - minTemp);
    // A phone-width chart keeps its own coordinate width so labels render at their real size instead of being scaled down.
    const narrowChart = layout.width < 560;
    const chartWidth = narrowChart ? 340 : 720;
    const labelStep = narrowChart ? 6 : 4;
    const chart = { left: 24, right: chartWidth - 24, top: 20, bottom: 104 };
    const xAt = (index: number) => chart.left + (index * (chart.right - chart.left)) / Math.max(1, temps.length - 1);
    const yAt = (value: number) => chart.bottom - ((value - minTemp) / span) * (chart.bottom - chart.top);
    const points = temps.map((value, index) => ({ x: xAt(index), y: yAt(value), value }));
    const linePath = points.reduce((path, point, index) => {
        if (index === 0)
            return `M ${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
        const previous = points[index - 1]!;
        const midX = ((previous.x + point.x) / 2).toFixed(1);
        return `${path} C ${midX} ${previous.y.toFixed(1)}, ${midX} ${point.y.toFixed(1)}, ${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
    }, "");
    const areaPath = points.length ? `${linePath} L ${points[points.length - 1]!.x.toFixed(1)} 118 L ${points[0]!.x.toFixed(1)} 118 Z` : "";
    const peak = temps.length ? temps.indexOf(maxTemp) : -1;
    const trough = temps.length ? temps.indexOf(minTemp) : -1;
    const rainPeak = hourly.reduce((best, point) => (point.precipProb > best ? point.precipProb : best), 0);
    const rainHour = hourly.find((point) => point.precipProb === rainPeak);
    const dayMin = daily.length ? Math.min(...daily.map((day) => day.tMin)) : 0;
    const dayMax = daily.length ? Math.max(...daily.map((day) => day.tMax)) : 1;
    const daySpan = Math.max(1, dayMax - dayMin);
    return <QueryState query={forecast}>{() => (<section className="wx wx-expanded">
      <style>{styles}</style>

      <div className="wx-band" style={{ background: `linear-gradient(var(--wx-theme-shade, transparent), var(--wx-theme-shade, transparent)), ${sky}` }}>
        <header className="wx-top">
          <span className="wx-place">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/>
              <circle cx="12" cy="10" r="2.6"/>
            </svg>
            <span title={metadata.name || ui("天气")}>{metadata.name || ui("天气")} · {placeLine}</span>
          </span>
          <div className="wx-top-actions">
            <Button size="sm" className="wx-glassbtn" onClick={() => setPanelOpen((open) => !open)}>
              {panelOpen ? ui("收起") : ui("切换城市")}
            </Button>
            <RefreshButton busy={busy} onPress={() => void run(() => refresh())}/>
          </div>
        </header>

        {current ? (<>
            <div className="wx-band-main">
              <div className="wx-band-temp">
                <div className="wx-temp">
                  {round(current.temperature)}
                  <sup>°</sup>
                </div>
                <div className="wx-cond">{condition.label}</div>
                <div className="wx-sub">
                  {ui.rich("体感 {p0}° · 最高 {p1}° / 最低 {p2}°", { p0: round(current.apparent), p1: round(daily[0]?.tMax), p2: round(daily[0]?.tMin) })}</div>
              </div>
              <WeatherGlyph code={current.code} isDay={current.isDay} size={92}/>
            </div>
            <div className="wx-facts">
              <div>
                <span>{ui.rich("湿度")}</span>
                <b>{round(current.humidity)}%</b>
              </div>
              <div>
                <span>{ui.rich("风")}</span>
                <b>
                  {compass(current.windDirection)} {round(current.windSpeed)}
                  <small>{speedUnit}</small>
                </b>
              </div>
              <div>
                <span>{ui.rich("气压")}</span>
                <b>
                  {round(current.pressure)}
                  <small>hPa</small>
                </b>
              </div>
              <div>
                <span>{ui.rich("降水")}</span>
                <b>
                  {current.precipitation > 0 ? `${current.precipitation.toFixed(1)}${precipUnit}` : ui("无")}
                </b>
              </div>
              <div>
                <span>{ui.rich("紫外线")}</span>
                <b>{round(daily[0]?.uvMax)}</b>
              </div>
              <div>
                <span>{ui.rich("日出 / 日落")}</span>
                <b>
                  {clockLabel(daily[0]?.sunrise ?? "")} / {clockLabel(daily[0]?.sunset ?? "")}
                </b>
              </div>
            </div>
          </>) : (<div className="wx-placeholder wx-placeholder-wide">
            <WeatherGlyph code={3} isDay size={56}/>
            <p>{busy ? ui("正在获取天气…") : (data.error ?? ui("还没有天气数据，先选择一个城市"))}</p>
            <Button size="sm" className="wx-glassbtn" onClick={() => void run(() => refresh())} disabled={busy}>
              {busy ? ui("获取中…") : ui("立即获取")}
            </Button>
          </div>)}
      </div>

      <div className="wx-body">
        {panelOpen ? searchPanel : message ? <p className="wx-message" role="alert">{message}</p> : null}

        {current ? (<>
            <section className="wx-panel">
              <div className="wx-panel-head">
                <h3>{ui.rich("未来 24 小时")}</h3>
                <span>
                  {rainPeak >= 20 ? (rainHour ? ui("降水概率最高 {p0}%（{p1}）", { p0: rainPeak, p1: hourLabel(rainHour.time) }) : ui("降水概率最高 {p0}%", { p0: rainPeak })) : ui("未来 24 小时基本无降水")}
                </span>
              </div>
              <svg viewBox={`0 0 ${chartWidth} 170`} className="wx-chart" role="img" aria-label={ui("未来 24 小时气温与降水概率")}>
                <defs>
                  <linearGradient id="wxArea" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--foreground)" stopOpacity="0.3"/>
                    <stop offset="100%" stopColor="var(--foreground)" stopOpacity="0"/>
                  </linearGradient>
                </defs>
                <line x1={chart.left} y1={chart.bottom} x2={chart.right} y2={chart.bottom} stroke="var(--border)" strokeWidth="1"/>
                <path d={areaPath} fill="url(#wxArea)"/>
                <path d={linePath} fill="none" stroke="var(--foreground)" strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round"/>
                {points.map((point, index) => index % labelStep === 0 ? <circle key={`dot-${index}`} cx={point.x} cy={point.y} r="3" fill="var(--foreground)" stroke="var(--foreground)" strokeWidth="2"/> : null)}
                {peak >= 0 ? (<text x={points[peak]!.x} y={points[peak]!.y - 10} textAnchor="middle" className="wx-chart-temp">
                    {round(maxTemp)}°
                  </text>) : null}
                {trough >= 0 && trough !== peak ? (<text x={points[trough]!.x} y={points[trough]!.y + 17 > 112 ? points[trough]!.y - 10 : points[trough]!.y + 17} textAnchor="middle" className="wx-chart-temp is-cool">
                    {round(minTemp)}°
                  </text>) : null}
                {hourly.map((point, index) => index % labelStep === 0 ? (<text key={`hour-${index}`} x={xAt(index)} y="126" textAnchor="middle" className="wx-chart-label">
                      {index === 0 ? ui("现在") : hourLabel(point.time)}
                    </text>) : null)}
                {hourly.map((point, index) => {
                    const height = Math.max(0, (point.precipProb / 100) * 26);
                    return <rect key={`rain-${index}`} x={xAt(index) - 2.5} y={152 - height} width="5" height={height} rx="2.5" fill="var(--foreground)" opacity="0.55"/>;
                })}
                <text x={chart.left} y="168" className="wx-chart-label">
                  {ui.rich("降水概率")}</text>
              </svg>
            </section>

            <section className="wx-panel">
              <div className="wx-panel-head">
                <h3>{ui.rich("7 天预报")}</h3>
                <span>
                  {ui.rich("今天 {p0}° ~ {p1}°", { p0: round(daily[0]?.tMin), p1: round(daily[0]?.tMax) })}</span>
              </div>
              <div className="wx-days">
                {daily.map((day: DayPoint, index: number) => {
                    const left = ((day.tMin - dayMin) / daySpan) * 100;
                    const width = Math.max(6, ((day.tMax - day.tMin) / daySpan) * 100);
                    return (<div className="wx-day" key={day.date}>
                      <span className="wx-day-name">{dayLabel(day.date, index)}</span>
                      <WeatherGlyph code={day.code} isDay size={28} tone="paper"/>
                      <span className="wx-day-cond">{conditionOf(day.code).label}</span>
                      <span className="wx-day-pop">{day.precipProbMax >= 20 ? `${day.precipProbMax}%` : ""}</span>
                      <span className="wx-day-min">{round(day.tMin)}°</span>
                      <span className="wx-day-track">
                        <i style={{ left: `${left}%`, width: `${width}%` }}/>
                      </span>
                      <span className="wx-day-max">{round(day.tMax)}°</span>
                    </div>);
                })}
              </div>
            </section>

            <footer className="wx-footer">
              <span className={stale ? "wx-warn" : undefined}>
                {stale ? ui("更新失败（{p0}），显示 {p1}", { p0: data.error ?? ui("网络异常"), p1: updated.replace(ui("更新"), ui("前的数据")) }) : updated}
              </span>
              <ToggleGroup size="sm" aria-label={ui("温度单位")} type="single" disabled={busy} value={metric ? "metric" : "imperial"} onValueChange={next => {
                    if (next === "metric" || next === "imperial")
                        void selectUnits(next);
                }}>
                <ToggleGroupItem value="metric">°C</ToggleGroupItem>
                <ToggleGroupItem value="imperial">°F</ToggleGroupItem>
              </ToggleGroup>
              <span className="wx-source">{ui.rich("数据来源 Open-Meteo · 免费、无需 API Key · 每 30 分钟自动刷新（{p0}）", { p0: tempUnit })}</span>
            </footer>
          </>) : null}
      </div>
    </section>)}</QueryState>;
}
