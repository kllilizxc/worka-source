import type { WorkbenchClient } from './api';
import type { ModelSettingsStatus } from '../model-settings-contract';
export interface ModelSetupStatus extends ModelSettingsStatus { firstLocalModelSetupPending?: boolean }
export interface DesktopStatus extends ModelSetupStatus {
  capabilities?: { openDesktopSource?: boolean };
  workspace: string;
  active: boolean;
}
export interface AgentStatus {
  provider: string; name: string; kind: 'binary' | 'plugin'; sizeMB: number;
  installed: boolean; outdated: boolean; configured?: boolean; configProbe?: string; bundledConfig?: boolean; settingsSection?: string; version?: string; path?: string;
}
/** The host's advertised catalog is the authority for routes configured by official model settings. */
export function desktopProviderConnected(status: ModelSettingsStatus, provider: string): boolean {
  if (provider === 'deepseek-official') return status.deepseek;
  if (provider === 'relay-codex') return status.codex;
  if (provider === 'relay-claude') return status.claude;
  if (Object.hasOwn(status.providers, provider)) return status.providers[provider] === true;
  return status.catalog.groups.some(group => group.id === provider && group.models.length > 0);
}
declare global {
  interface Window { workaDesktop?: { call(method: string, input?: unknown): Promise<any>; onNotification?(callback: (event: {notificationId:string;href?:string;entryUrl:string;connectionId:string}) => void): () => void; onHostUpdate?(callback: () => void): () => void; onUpdates(callback: () => void): () => void; onSettings(callback: () => void): () => void; onAgentProgress(callback: (event: { provider: string; percent: number }) => void): () => void } }
}
export function localDesktopBridge(client: WorkbenchClient) {
  return client.transport.connectionId === 'local' ? window.workaDesktop : undefined;
}

export function readModelSettings(client: WorkbenchClient): Promise<ModelSetupStatus> {
  const bridge = localDesktopBridge(client);
  return bridge ? bridge.call('status') : client.rpc('model.settings.get', {});
}

export function hasConnectedModel(status: ModelSettingsStatus): boolean {
  return status.catalog.routableProviders.some(provider => desktopProviderConnected(status, provider));
}

/** Whether the host can route the user's saved default provider. */
export function selectedDesktopModelReady(status: ModelSettingsStatus): boolean {
  return status.modelSelected && desktopProviderConnected(status, status.defaultModel.provider);
}

export function needsDesktopModelSetup(status: ModelSettingsStatus, emptyDesktop: boolean): boolean {
  if (selectedDesktopModelReady(status)) return false;
  return emptyDesktop || (status.modelSelected && !hasConnectedModel(status));
}

/** A local App without a chosen model must offer setup before the first conversation. */
export function shouldPromptForDesktopModel(status: ModelSetupStatus, hasConversation: boolean, emptyDesktop: boolean): boolean {
  return status.firstLocalModelSetupPending === true || (hasConversation && (!status.modelSelected || needsDesktopModelSetup(status, emptyDesktop)));
}

// The page can request a model before the Canvas worker mounts the picker.
// Keep one outstanding answer for every caller until the user chooses or closes.
let invitation: PromiseWithResolvers<boolean> | undefined;
let showInvitation: (() => void) | undefined;
export function requestDesktopModel(): Promise<boolean> {
  // Another caller must leave an in-progress provider login or API form in place.
  if (invitation) return invitation.promise;
  const pending = invitation = Promise.withResolvers<boolean>();
  showInvitation?.();
  return pending.promise;
}
export function onDesktopModelRequest(show: () => void) {
  showInvitation = show;
  if (invitation) show();
  return () => { if (showInvitation === show) showInvitation = undefined; };
}
export function finishDesktopModelRequest(connected: boolean) {
  invitation?.resolve(connected);
  invitation = undefined;
}
export async function ensureDesktopModel(current = () => true): Promise<boolean> {
  if (!window.workaDesktop) return true;
  const status: DesktopStatus = await window.workaDesktop.call('status');
  if (!current()) return false;
  return needsDesktopModelSetup(status, true) ? requestDesktopModel() : true;
}
