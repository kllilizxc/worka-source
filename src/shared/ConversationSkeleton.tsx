import {useInsertionEffect} from 'react';
import designTokens from '../../sdk/runtime/src/design-tokens.css' with {type:'text'};

// Shared by the host's cold conversation load and the native setup slot.
const css = `
.worka-conversation-skeleton { --worka-skeleton-fill: color-mix(in srgb, var(--muted-foreground, var(--worka-muted, var(--dsw-alias-label-secondary, GrayText))) 16%, var(--chat-base, var(--background, var(--worka-paper, var(--dsw-alias-bg-base, Canvas))))); visibility: hidden; opacity: 0; animation: worka-conversation-reveal 160ms var(--worka-skeleton-delay, 200ms) ease-out both; display: grid; gap: 24px; width: 100%; }
.worka-conversation-skeleton-prompt { display: grid; justify-self: end; gap: 8px; width: min(320px, 70%); box-sizing: border-box; padding: var(--ui-gutter-compact); border-radius: var(--ui-radius-lg); background: color-mix(in srgb, var(--muted-foreground, var(--worka-muted, var(--dsw-alias-label-secondary, GrayText))) 8%, var(--chat-base, var(--background, var(--worka-paper, var(--dsw-alias-bg-base, Canvas))))); }
.worka-conversation-skeleton-reply { display: grid; gap: 16px; width: min(100%, 680px); }
.worka-conversation-skeleton-paragraph { display: grid; gap: 12px; }
.worka-conversation-skeleton-lines { animation: worka-conversation-breathe 2.8s ease-in-out infinite; }
.worka-conversation-skeleton-line { display: block; height: var(--ui-text-small); border-radius: var(--ui-radius-pill); background: var(--worka-skeleton-fill); }
.worka-conversation-skeleton-prompt > :first-child { width: 88%; }
.worka-conversation-skeleton-prompt > :last-child { width: 60%; }
.worka-conversation-skeleton-paragraph:first-child > :nth-child(2) { width: 94%; }
.worka-conversation-skeleton-paragraph:first-child > :last-child { width: 64%; }
.worka-conversation-skeleton-paragraph:nth-child(2) { width: 90%; }
.worka-conversation-skeleton-paragraph:nth-child(2) > :last-child { width: 74%; }
.worka-conversation-skeleton-paragraph:last-child > :nth-child(2) { width: 88%; }
.worka-conversation-skeleton-paragraph:last-child > :last-child { width: 46%; }
@keyframes worka-conversation-reveal { from { visibility: visible; opacity: 0; } to { visibility: visible; opacity: 1; } }
@keyframes worka-conversation-breathe { 0%, 100% { opacity: .65; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .worka-conversation-skeleton-lines { animation: none; } }
`;
function installStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document) {
  if (!doc?.head || doc.getElementById('worka-conversation-skeleton-style')) return;
  const style = doc.createElement('style'); style.id = 'worka-conversation-skeleton-style'; style.textContent = (typeof designTokens === 'string' ? designTokens : '') + css; doc.head.appendChild(style);
}
export function ConversationSkeleton({label}: {label: string}) {
  useInsertionEffect(() => installStyles(), []);
  return <div ref={node => { if (node) installStyles(node.ownerDocument); }} className="worka-conversation-skeleton" data-worka-conversation-skeleton="" role="status" aria-label={label}>
    <div className="worka-conversation-skeleton-prompt worka-conversation-skeleton-lines"><i className="worka-conversation-skeleton-line" /><i className="worka-conversation-skeleton-line" /></div>
    <div className="worka-conversation-skeleton-reply worka-conversation-skeleton-lines">{[3, 2, 3].map((count, index) => <div className="worka-conversation-skeleton-paragraph" key={index}>{Array.from({length: count}, (_, line) => <i className="worka-conversation-skeleton-line" key={line} />)}</div>)}</div>
  </div>;
}
