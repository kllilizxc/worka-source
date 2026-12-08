import React, { type ReactNode } from 'react';
import { cn } from '@realiz3r/worka-ui/lib/utils';

interface VisualProps { label: string; className?: string }
const finite = (n: number, fallback = 0) => Number.isFinite(n) ? n : fallback;
export function normalizedProgress(value: number, max = 100): number {
  return max > 0 && Number.isFinite(max) ? Math.max(0, Math.min(1, finite(value) / max)) : 0;
}
/** A single visual answer. Unknown values remain unknown, not a false zero. */
export function HeroStat({ value, label, unit, delta, trend, className }: VisualProps & { value?: ReactNode; unit?: ReactNode; delta?: ReactNode; trend?: ReactNode }) {
  return <figure data-worka-visual="stat" className={cn('min-w-0 space-y-2', className)} aria-label={label}>
    <figcaption className="text-sm text-muted-foreground">{label}</figcaption>
    <div className="flex flex-wrap items-baseline gap-x-2"><strong className="text-4xl font-semibold tracking-tight tabular-nums">{value ?? '—'}</strong>{unit && <span className="text-sm text-muted-foreground">{unit}</span>}</div>
    {(delta !== undefined || trend !== undefined) && <div className="flex items-center gap-2 text-sm">{delta}{trend}</div>}
  </figure>;
}
/** Static SVG: no animation loop, even when compact mounts offscreen. */
export function Ring({ value, max = 100, label, center, className }: VisualProps & { value: number; max?: number; center?: ReactNode }) {
  const progress = normalizedProgress(value, max), percent = Math.round(progress * 100);
  return <figure data-worka-visual="ring" className={cn('relative mx-auto aspect-square w-full max-w-36', className)} role="img" aria-label={`${label}: ${percent}%`}>
    <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden="true"><circle cx="50" cy="50" r="42" fill="none" stroke="var(--muted)" strokeWidth="8"/><circle cx="50" cy="50" r="42" pathLength="100" fill="none" stroke="var(--primary)" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${progress * 100} 100`}/></svg>
    <div className="absolute inset-0 flex items-center justify-center text-center"><strong className="text-2xl font-semibold tabular-nums">{center ?? `${percent}%`}</strong></div>
  </figure>;
}
export function sparklinePoints(values: readonly number[]): string {
  if (!values.length) return '';
  const safe=values.map(n=>finite(n)), min=Math.min(...safe), max=Math.max(...safe), range=max-min;
  return safe.map((n,i)=>`${values.length === 1 ? 50 : i/(values.length-1)*100},${range ? 28-(n-min)/range*24 : 16}`).join(' ');
}
export function Sparkline({ values, label, className }: VisualProps & { values: readonly number[] }) {
  return <figure data-worka-visual="sparkline" className={cn('min-w-0',className)} role="img" aria-label={`${label}: ${values.length ? values.map(n=>Number.isFinite(n)?n:'—').join(', ') : '—'}`}><svg viewBox="0 0 100 32" className="h-12 w-full" preserveAspectRatio="none" aria-hidden="true"><polyline points={sparklinePoints(values)} fill="none" stroke="var(--chart-1)" strokeWidth="2" vectorEffect="non-scaling-stroke"/></svg><figcaption className="text-xs text-muted-foreground">{label}</figcaption></figure>;
}
export function BarMini({ items, label, className }: VisualProps & { items: readonly { label: string; value: number }[] }) {
  const max=Math.max(1,...items.map(item=>finite(item.value)));
  return <figure data-worka-visual="bar" className={cn('min-w-0 space-y-2',className)}><figcaption className="text-sm text-muted-foreground">{label}</figcaption><ul className="space-y-2">{items.map((item,i)=><li key={`${item.label}-${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 text-xs"><span className="break-words">{item.label}</span><span className="tabular-nums">{Number.isFinite(item.value)?item.value:'—'}</span><span className="col-span-2 h-2 rounded-full bg-muted" aria-hidden="true"><span className="block h-full rounded-full bg-primary" style={{width:`${normalizedProgress(item.value,max)*100}%`}}/></span></li>)}</ul></figure>;
}
/** Labels carry the value, so colour is never the only way to read a day. */
export function DayGrid({ days, label, className }: VisualProps & { days: readonly { date: string; value: number; label?: string }[] }) {
  return <figure data-worka-visual="day-grid" className={cn('min-w-0 space-y-2',className)}><figcaption className="text-sm text-muted-foreground">{label}</figcaption><ol className="grid grid-cols-7 gap-1">{days.map(day=><li key={day.date} title={`${day.label ?? day.date}: ${day.value}`} aria-label={`${day.label ?? day.date}: ${day.value}`} className={cn('flex aspect-square min-w-0 items-center justify-center rounded-sm text-xs tabular-nums', day.value>0 ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>{day.label ?? day.date.slice(-2)}</li>)}</ol></figure>;
}
