import type { CSSProperties, ReactElement, ReactNode } from 'react';
import type { NoteIcon as NoteIconValue } from '@dsh-workbench/runtime/internal';
import { GitBranch } from 'lucide-react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { ConversationIcon } from '../web/ConversationIcon';
import objectTagStyles from './object-tag.css' with { type: 'text' };

export { objectTagStyles };
type ObjectTagPalette = { accent?: string; pale?: string; kind?: 'connection'; gradient?: readonly [string, string] };
type ObjectTagIdentity = ObjectTagPalette & { id: string; title: string; icon?: NoteIconValue };

/** The same object identity surface in a handoff and an inline message link. */
export function ObjectTag({ kind, id, icon, palette, href, title, home = false, reference, children }: {
  kind: 'note' | 'connection' | 'session'; id?: string; icon?: NoteIconValue; palette?: ObjectTagPalette;
  href?: string; title?: string; home?: boolean; reference?: ObjectTagIdentity; children: ReactNode;
}): ReactElement {
  const Tag = href === undefined ? 'span' : 'a';
  const size = home ? 12 : 14;
  const iconKind = reference ? reference.kind ?? 'note' : kind;
  return <Tag href={href} title={title} aria-label={reference ? title : undefined}
    data-worka-object-tag={kind} data-worka-object-reference={reference ? '' : undefined}
    data-worka-object-link={href === undefined ? undefined : kind}
    data-worka-object-tag-connection={kind === 'connection' || palette?.kind === 'connection' ? '' : undefined}
    data-worka-object-tag-gradient={palette?.gradient ? '' : undefined}
    data-worka-home-link-note={home ? '' : undefined}
    data-worka-home-link-gradient={home && palette?.gradient ? '' : undefined}
    data-note-id={kind === 'note' ? id : undefined} data-connection-id={kind === 'connection' ? id : undefined}
    data-session-id={kind === 'session' ? id : undefined}
    style={{ '--handoff-note-accent': palette?.accent, '--handoff-note-pale': palette?.pale,
      '--handoff-gradient-from': palette?.gradient?.[0], '--handoff-gradient-to': palette?.gradient?.[1] } as CSSProperties}>
    <span data-worka-object-tag-icon="" aria-hidden="true">
      {iconKind === 'connection' ? <GitBranch size={size} /> : iconKind === 'session' ? <ConversationIcon size={size} /> : <NoteIcon icon={reference ? reference.icon : icon} size={size} />}
    </span>
    {reference && <span data-worka-object-tag-name="" title={reference.title}>{reference.title}</span>}
    <span data-worka-object-tag-title="" data-worka-home-link-note-title={home ? '' : undefined}
      data-worka-object-reference-title={reference ? '' : undefined}>{children}</span>
    {reference && <span data-worka-object-tag-arrow="" aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12 12 4M5 4h7v7" /></svg>
    </span>}
  </Tag>;
}
