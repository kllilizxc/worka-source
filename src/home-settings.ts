import type { CoreStore } from './core/store';

export const HOME_SETTINGS_KEY = 'desktop-home-agent';
export interface HomeSettings { enabled: boolean; revision: string }

export async function readHomeSettings(core: Pick<CoreStore, 'readRecord'>): Promise<HomeSettings> {
  const row = await core.readRecord<{ enabled?: boolean }>('states', HOME_SETTINGS_KEY);
  return { enabled: row?.value.enabled !== false, revision: row?.revision ?? '' };
}

/** Home authority follows this preference and the desktop's current pointer. */
export async function updateHomeSettings(core: Pick<CoreStore, 'writeRecord' | 'readRecord'>, enabled: boolean, baseRevision: string): Promise<HomeSettings> {
  const row = await core.writeRecord('states', HOME_SETTINGS_KEY, { enabled }, { expectedRevision: baseRevision || null });
  return { enabled, revision: row.revision };
}

/** The saved pointer only has Home meaning while the setting is enabled. */
export async function activeHomeSession(core: Pick<CoreStore, 'readRecord' | 'getSession'>, desktopId: string) {
  if (!(await readHomeSettings(core)).enabled) return;
  const desktop = await core.readRecord<import('./core/types').DesktopRecord>('desktops', desktopId);
  const id = desktop?.value.homeSessionId;
  if (!id) return;
  const session = (await core.getSession(id))?.value;
  return session?.desktopId === desktopId && session.scope !== 'workspace' ? session : undefined;
}

/** Resolve the desktop for a session using the Home notebook's ownership check. */
export async function activeHomeDesktop(core: Pick<CoreStore, 'readRecord' | 'getSession'>, sessionId: string): Promise<string | undefined> {
  if (!(await readHomeSettings(core)).enabled) return;
  const desktopId = (await core.getSession(sessionId))?.value.desktopId;
  if (!desktopId) return;
  const desktop = await core.readRecord<import('./core/types').DesktopRecord>('desktops', desktopId);
  return desktop?.value.homeSessionId === sessionId ? desktopId : undefined;
}
