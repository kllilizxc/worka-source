import type { ButtonHTMLAttributes, ReactNode } from 'react';

/** A personal-menu tile: one setting with its current state on view, opening that setting's dialog. */
export function ProfileTile({ icon, title, detail, tone, count, className, ...button }: {
  icon: ReactNode;
  title: string;
  /** Current state in a few words, e.g. the chosen model; omitted while it loads. */
  detail?: string;
  tone?: 'accent' | 'neutral' | 'warning' | 'danger';
  count?: number;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'>) {
  return <button type="button" className={`profile-tile${className ? ` ${className}` : ''}`} data-profile-action {...button}>
    <span className="ui-tile" data-tone={tone === 'accent' ? undefined : tone ?? 'neutral'} aria-hidden="true">{icon}</span>
    <span className="profile-tile-copy"><strong>{title}</strong><small>{detail ?? ' '}</small></span>
    {!!count && <span className="ui-badge" data-solid aria-hidden="true">{count}</span>}
  </button>;
}
