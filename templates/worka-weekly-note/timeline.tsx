import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { dayLabel, weekLabel } from './calendar';
import type { WeeklyIssue } from './model';
import type { zh } from './messages';
import './timeline.css';

interface Props {
  issue: WeeklyIssue;
  previous?: string | null;
  next?: string | null;
  select: (published: string) => void;
  openSource?: (url: string) => void;
  labels: typeof zh;
  locale: string;
}

export function WeekTimeline({ issue, previous, next, select, labels, locale }: Props) {
  return (
    <article className="product-week" aria-label={labels.name}>
      <nav className="week-navigation" aria-label={labels.issues}>
        <Button variant="ghost" size="icon" aria-label={labels.previous} title={labels.previous}
          disabled={!previous} onClick={() => previous && select(previous)}><ChevronLeft size={17} /></Button>
        <time dateTime={issue.published} aria-live="polite">{weekLabel(issue.published, locale)}</time>
        <Button variant="ghost" size="icon" aria-label={labels.next} title={labels.next}
          disabled={!next} onClick={() => next && select(next)}><ChevronRight size={17} /></Button>
      </nav>
      <h2>{issue.headline}</h2>
      <ol className="week-timeline" aria-label={labels.timeline}>
        {issue.changes.map((change) => {
          return <li key={change.commit}>
            <time dateTime={change.date}>{dayLabel(change.date, locale)}</time>
            <div><h3>{change.title}</h3><p>{change.detail}</p></div>
          </li>;
        })}
      </ol>
    </article>
  );
}
