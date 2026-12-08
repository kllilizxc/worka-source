/** Trusted in-process ports. Transport identities never come from browser RPC
 * arguments or forwarded headers. The separately installed mobile plugin owns
 * the records and their transactions; Worka owns remote owner admission. */
export interface MobileOwnerIdentity { workspaceId: string; ownerDeviceId: string }
export interface MobileBindingRequest { requestId: string; noteId: string; label: string; credential: string; adapterMode: 'fake' | 'eventkit' }
export interface MobileBinding {
  bindingId: string; workspaceId: string; ownerDeviceId: string; mobileInstanceId: string;
  mobileDeviceId?: string; noteId: string; bindingRevision: number; scopeRevision: number;
  label: string; adapterMode: 'fake' | 'eventkit'; status: 'pending' | 'approved' | 'disabled'; expiresAt: string;
}
export interface NativeMobileIdentity extends MobileOwnerIdentity { deviceId: string; bindingRevision: number }
export type NativeMobileOperation =
  | { kind: 'info' }
  | { kind: 'actions'; before?: string; activeOnly: boolean }
  | { kind: 'action' | 'cancel' | 'receipt-status'; requestId: string }
  | { kind: 'start'; requestId: string; payloadHash: string }
  | { kind: 'reminder-scope'; listRef: string }
  | { kind: 'calendar-scope'; calendarRefs: string[]; includeLocation: boolean }
  | { kind: 'snapshot-read' | 'snapshot-delete' }
  | { kind: 'snapshot-write'; snapshot: Record<string, unknown> }
  | { kind: 'receipt'; requestId: string; input: Record<string, unknown> };
export type MobileFinishOperation = { kind: 'receipt'; requestId: string; input: Record<string, unknown> }
  | { kind: 'receipt-status'; requestId: string };
export interface NativeMobileProvider {
  bindingTargets(): Promise<{noteId:string;title:string}[]> | {noteId:string;title:string}[];
  requestBinding(owner: MobileOwnerIdentity, input: MobileBindingRequest): Promise<MobileBinding> | MobileBinding;
  bindingStatus(owner: MobileOwnerIdentity, bindingId: string): Promise<MobileBinding> | MobileBinding;
  pendingBindings(): Promise<MobileBinding[]> | MobileBinding[];
  bindings(): Promise<MobileBinding[]> | MobileBinding[];
  approveBinding(bindingId: string, noteId: string, restoreDeviceId?: string): Promise<MobileBinding> | MobileBinding;
  disableBinding(bindingId: string): Promise<void> | void;
  revokeCleanup(requestId: string): Promise<void> | void;
  authenticate(credential: string): Promise<NativeMobileIdentity> | NativeMobileIdentity;
  execute(identity: NativeMobileIdentity, operation: NativeMobileOperation): Promise<unknown> | unknown;
  finish(credential: string, operation: MobileFinishOperation): Promise<unknown> | unknown;
}
