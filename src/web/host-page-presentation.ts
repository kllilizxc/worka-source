import { parseWorkbenchHref } from '@dsh-workbench/runtime';

type HostPage = { kind: 'desktop' } | { kind: 'connection' | 'execution'; id: string };

/** Host pages own their surface independently of a conversation overlay. */
export function hostPagePresentation(href: string): HostPage | undefined {
  const route = parseWorkbenchHref(href);
  if (!route || route.noteId) return;
  if (route.pathname === '/') return { kind: 'desktop' };
  const match = /^\/(connections|executions)\/([^/]+)\/?$/.exec(route.pathname);
  if (match) return { kind: match[1] === 'connections' ? 'connection' : 'execution', id: decodeURIComponent(match[2]!) };
}

/** Recent/library/schedules are temporary; an execution detail is the parent. */
export function conversationParentPanel(href: string): 'activity' | null {
  return hostPagePresentation(href)?.kind === 'execution' ? 'activity' : null;
}
