import type { CoreStore } from './core/store';

export const CHAT_ICON_SETTINGS_KEY = 'desktop-chat-icon-settings';
export interface ChatIconSettings { enabled: boolean; revision: string }

export async function readChatIconSettings(core: Pick<CoreStore, 'readRecord'>): Promise<ChatIconSettings> {
  const row = await core.readRecord<{ enabled?: boolean }>('states', CHAT_ICON_SETTINGS_KEY);
  return { enabled: row?.value?.enabled === true, revision: row?.revision ?? '' };
}

export async function updateChatIconSettings(core: Pick<CoreStore, 'writeRecord'>, enabled: boolean, baseRevision: string): Promise<ChatIconSettings> {
  const row = await core.writeRecord('states', CHAT_ICON_SETTINGS_KEY, { enabled }, { expectedRevision: baseRevision || null });
  return { enabled, revision: row.revision };
}
