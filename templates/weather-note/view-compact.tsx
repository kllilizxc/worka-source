import { Button } from '@/components/ui/button';
import { QueryState } from "@realiz3r/worka-react";
import { ui } from "./messages";
import type { HourPoint } from "./model";
import { useWeather, styles, WeatherGlyph, RefreshButton, Dots, round, hourLabel } from "./view-shared";
export default function Compact() {
    const { forecast, data, host, metadata, sky, placeLine, busy, message, run, refresh, current, condition, daily, hourly, stale, updated } = useWeather();
    const content = (<section className="wx wx-compact" style={{ background: `linear-gradient(var(--wx-theme-shade, transparent), var(--wx-theme-shade, transparent)), ${sky}` }}>
        <style>{styles}</style>
        <header className="wx-top">
          <span className="wx-place">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/>
              <circle cx="12" cy="10" r="2.6"/>
            </svg>
            <span title={metadata.name || ui("天气")}>{metadata.name || ui("天气")} · {placeLine}</span>
          </span>
          <RefreshButton busy={busy} onPress={() => void run(() => refresh())}/>
        </header>

        {message && <p className="wx-message" role="alert">{message}</p>}
        {current ? (<>
            <div className="wx-hero">
              <div className="wx-hero-text">
                <div className="wx-temp">
                  {round(current.temperature)}
                  <sup>°</sup>
                </div>
                <div className="wx-cond">{condition.label}</div>
                <div className="wx-sub">
                  {ui.rich("体感 {p0}° · 最高 {p1}° 最低 {p2}°", { p0: round(current.apparent), p1: round(daily[0]?.tMax), p2: round(daily[0]?.tMin) })}</div>
              </div>
              <WeatherGlyph code={current.code} isDay={current.isDay} size={62}/>
            </div>

            {hourly.length >= 4 ? (<div className="wx-strip">
                {hourly.slice(0, 6).map((point: HourPoint, index: number) => (<div className="wx-strip-cell" key={point.time}>
                    <span>{index === 0 ? ui("现在") : hourLabel(point.time)}</span>
                    <WeatherGlyph code={point.code} isDay={point.isDay} size={22}/>
                    <b>{round(point.temperature)}°</b>
                  </div>))}
              </div>) : null}

            <footer className="wx-foot">
              <span className={stale ? "wx-warn" : undefined}>{stale ? ui("更新失败，显示旧数据") : updated}</span>
              <span>Open-Meteo</span>
            </footer>
          </>) : (<div className="wx-placeholder">
            <WeatherGlyph code={3} isDay size={44}/>
            <p>{busy ? ui("正在获取天气…") : (data.error ?? (data.place ? ui("还没有天气数据") : ui("选择城市，查看当地天气")))}</p>
            <Button size="sm" variant="secondary" className="wx-sky-btn" onClick={() => void run(() => data.place ? refresh() : host.openNote(metadata.id))} disabled={busy}>
              {busy ? <>{ui.rich("获取中")}<Dots /></> : data.place ? ui("立即获取") : ui("选择城市")}
            </Button>
          </div>)}
      </section>);
    return data.place ? <QueryState query={forecast}>{() => content}</QueryState> : content;
}
