import type {ResourceContext, ResourceDefinition, WorkaExtensionHost} from '@realiz3r/worka/host';

export type LinkedSession = {id: string; status?: string; parentId?: string; mode?: 'one-shot' | 'continuable'};

export function requestedSessionIds(input: unknown, limit = 100): string[] {
  if (!input || Array.isArray(input) || typeof input !== 'object' || !('sessionIds' in input) || !Array.isArray(input.sessionIds)
    || input.sessionIds.length > limit || input.sessionIds.some(id => typeof id !== 'string' || !id.trim()))
    throw new Error('Invalid session IDs');
  return [...new Set(input.sessionIds as string[])];
}

export async function linkedSessionPage(host: Pick<WorkaExtensionHost, 'app'>, input: unknown, context: ResourceContext, limit = 100) {
  const ids = requestedSessionIds(input, limit);
  const owner = await context.note();
  if (!owner) throw new Error('Session activity requires a note');
  const note = (await host.app.note(owner.id)).value;
  if (!note.desktopId) throw new Error('Note has no desktop');
  const snapshot = await context.read<{sessions: LinkedSession[]}>(
    {name: 'desktop.sessions', input: {desktopId: note.desktopId}},
  );
  return {ids, sessions: new Map(snapshot.sessions.map(session => [session.id, session]))};
}

/** Project existing native activity; no copied state, polling or model calls. */
export function sessionActivityResource(host: Pick<WorkaExtensionHost, 'app'>): ResourceDefinition {
  return {
    version: '1', access: 'owner',
    async load(input, context) {
      // This resource already observes native invalidations. Reading it as a
      // dependency keeps the note live without a second subscription system.
      const {ids, sessions} = await linkedSessionPage(host, input, context);
      return ids.map(id => {
        const status = sessions.get(id)?.status;
        return {id, status: status === 'running' || status === 'needs-input' || status === 'idle' ? status : 'unavailable'};
      });
    },
  };
}
