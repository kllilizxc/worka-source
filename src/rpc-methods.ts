/** Authoritative built-in RPC definitions, shared by HTTP, browser, tool and dispatch.
 * Inputs are inferred from executable schemas. Outputs are checked at handler definitions.
 * Caller-kind admission lives here; contextual ownership/approval stays in domain services.
 */
import { HttpError } from './http/status-error';
import * as s from './rpc/schema';
import { sessionInputMethods } from './session-input-methods';
import { NOTE_FILE_ID_PATTERN, NOTE_FILE_MAX_BYTES } from '../sdk/runtime/src/note-file-reference';
import { NOTE_PALETTES } from '../sdk/runtime/src/note-palette';
import type * as P from './protocol';
import type { JsonValue } from './core/types';
import type { UpdateView } from './updates/types';
export type RpcCallerKind = 'user' | 'agent' | 'schedule' | 'action';
const all = ['user', 'agent', 'schedule', 'action'] as const;
const user = ['user'] as const;
const agent = ['agent'] as const;
const interactive = ['user', 'agent'] as const;
function method<O>() {
  return <I extends object>(input: s.Schema<I>, callers: readonly RpcCallerKind[] = all, options: { hidden?: boolean; repeatableRead?: true | ((input: I) => boolean) } = {}) => ({
    input, callers, hidden: options.hidden ?? false,
    // Only explicit query contracts may be re-executed after losing a response.
    // Everything else, including extensions and admission/receipt reconciliation,
    // keeps the session's non-repeating write recovery contract.
    repeatableRead(value: unknown): boolean {
      if (options.repeatableRead === true) return true;
      if (!options.repeatableRead) return false;
      try { return options.repeatableRead(input.parse(value)); } catch { return false; }
    },
    /** The handler must return this result contract; dynamic payloads remain explicitly JSON/unknown. */
    output: (value: O): O => value,
  });
}
const connectionSubscription = s.object({noteId: s.text, events: s.array(s.text), boundEvents: s.optional(s.array(s.text)), filters: s.optional(s.array(s.union(s.object({event: s.text, pointer: s.text, equals: s.union(s.string, s.number, s.boolean, s.literal(null))}), s.object({event: s.text, pointer: s.text, notEquals: s.union(s.string, s.number, s.boolean, s.literal(null))}))))});
const connectionRecordRef = s.object({noteId: s.text, recordId: s.text});
const shareSettings = {
  noteId: s.text, contextSessionId: s.optional(s.text),
  allowEdits: s.optional(s.boolean), allowPreviews: s.optional(s.boolean),
};
const connectionChange = s.object({enabled: s.optional(s.boolean), addNodeIds: s.optional(s.array(s.string)), removeNodeIds: s.optional(s.array(s.string)), subscriptions: s.optional(s.array(connectionSubscription)), name: s.optional(s.string), goal: s.optional(s.string), constraints: s.optional(s.array(s.string)), links: s.optional(s.array(s.object({source: connectionRecordRef, target: connectionRecordRef, label: s.optional(s.string)})))});
const scheduleRule = s.union(
  s.object({every: s.literal('once'), at: s.text, timeZone: s.text}),
  s.object({every: s.literal('interval'), intervalMs: s.positive}),
  s.object({every: s.literal('day'), at: s.text, timeZone: s.text}),
  s.object({every: s.literal('week'), weekday: s.refine(s.integer, value => value >= 0 && value <= 6, 'weekday 应为 0（周日）至 6（周六）'), at: s.text, timeZone: s.text}),
);
const agentObject = s.object({kind: s.union(s.literal('note'), s.literal('connection')), id: s.text});
const agentGrant = s.object({name: s.text, methods: s.array(s.text), noteIds: s.optional(s.array(s.text)), templateIds: s.optional(s.array(s.text)), nativeTools: s.optional(s.array(s.text)), fileWriteRoots: s.optional(s.array(s.text))});
const recordRoute = s.object({record:s.object({noteId:s.text,recordId:s.optional(s.text)}),target:s.union(s.literal('owner'),s.literal('note'))});
const referenceDelivery = s.refine(s.object({ replyContext:s.optional(s.object({sessionId:s.text,messageId:s.text})), annotation:s.optional(s.boolean), route:s.optional(s.object({record:s.object({noteId:s.text,recordId:s.optional(s.text)}),target:s.union(s.literal('owner'),s.literal('note')),additional:s.optional(s.array(recordRoute))})), mode: s.union(s.literal("queue"), s.literal("steer")), attachments: s.array(s.union(s.object({ type: s.literal("image"), mediaType: s.union(s.literal("image/png"), s.literal("image/jpeg"), s.literal("image/webp"), s.literal("image/gif")), data: s.text, name: s.optional(s.string) }), s.object({ type: s.literal("file"), receiptId: s.text }))) }), value => !value.route || value.annotation === true, '普通消息不使用记录路由');
const point = s.object({x: s.number, y: s.number});
const commandRequest = s.refine(s.object({requestId: s.text, name: s.text, input: s.wireJson, noteId: s.optional(s.text), componentId: s.optional(s.text)}), value => !!value.noteId !== !!value.componentId, '需要且只能指定一个 owner');
const model = s.object({provider: s.text, model: s.text, reasoningEffort: s.optional(s.string)});
const noteLayout = s.object({noteId: s.text, zIndex: s.optional(s.number), x: s.optional(s.number), y: s.optional(s.number), width: s.optional(s.positive), height: s.optional(s.positive), expandedWidth: s.optional(s.positive), expandedHeight: s.optional(s.positive), pinned: s.optional(s.boolean), groupId: s.optional(s.union(s.string, s.literal(null)))});
const groupLayout = s.object({id: s.text, name: s.optional(s.string), x: s.optional(s.number), y: s.optional(s.number), width: s.optional(s.positive), height: s.optional(s.positive)});
const switchContextMode = s.union(s.literal('direct'), s.literal('summary'), s.literal('empty'));
const sessionPrepare = s.object({initialTitle: s.optional(s.text), locale: s.optional(s.text), modelSelection: s.optional(model), creationRequestId: s.optional(s.text),canvasPosition: s.optional(point), desktopId: s.optional(s.text), noteId: s.optional(s.text), sessionId: s.optional(s.text), parentSessionId: s.optional(s.text), childId: s.optional(s.text), cwd: s.optional(s.string), adoptNote: s.optional(s.boolean), newSession: s.optional(s.boolean), delegationId: s.optional(s.text), delegationStateRef: s.optional(s.text), context: s.optional(s.object({linkFrom: s.optional(s.text), linkTo: s.optional(s.text), connectionId: s.optional(s.text), runId: s.optional(s.text), failureFingerprint: s.optional(s.string)}))});
const sessionSend = s.refine(s.refine(s.refine(s.object({record: s.optional(connectionRecordRef), modelSelection: s.optional(model), contextMode: s.optional(switchContextMode), title: s.optional(s.refine(s.text, value => Array.from(value.trim()).length <= 40 && !/[\r\n]/u.test(value), '标题须为 40 字以内的单行文本')), replyToRequestId: s.optional(s.text), locale: s.optional(s.text), delivery: s.optional(s.union(s.literal('queue'), s.literal('steer'))), sessionId: s.optional(s.text), newSession: s.optional(s.boolean), noteId: s.optional(s.text), desktopId: s.optional(s.text), content: s.text, context: s.optional(s.array(s.object({label: s.string, kind: s.optional(s.union(s.literal('workspace'), s.literal('note'), s.literal('store'), s.literal('file'), s.literal('run'))), href: s.optional(s.string), noteId: s.optional(s.text), revision: s.optional(s.string)}))), requestId: s.optional(s.text), cwd: s.optional(s.string), interactionId: s.optional(s.text), welcome: s.optional(s.boolean), delegationId: s.optional(s.text), delegationStateRef: s.optional(s.text)}), value => value.title === undefined || (value.newSession === true && !value.sessionId), 'title 仅用于新建独立会话'),
  value => value.modelSelection === undefined || (!value.replyToRequestId && ((value.newSession === true && !value.sessionId) || (value.newSession !== true && Boolean(value.sessionId || value.noteId)))), 'modelSelection 需要指定已有目标会话/便笺，或用于 newSession:true 新建会话（且不用于回信）'),
  value => value.contextMode === undefined || (value.modelSelection !== undefined && value.newSession !== true), 'contextMode 仅用于已有会话切换模型');
const scheduleUpsert = s.refine(s.object({reminder: s.optional(s.union(s.object({content: s.text, href: s.text}), s.literal(null))), home: s.optional(s.union(s.boolean, s.literal(null))), locale: s.optional(s.text), desktopId: s.optional(s.text), id: s.optional(s.text), name: s.optional(s.string), noteId: s.optional(s.union(s.text, s.literal(null))), rule: s.optional(s.string), when: s.optional(scheduleRule), timeZone: s.optional(s.string), modelSelection: s.optional(s.union(model, s.literal(null))), prompt: s.optional(s.union(s.string, s.literal(null))), action: s.optional(s.string), query: s.optional(s.union(s.string, s.literal(null))), connectionId: s.optional(s.union(s.text, s.literal(null))), input: s.optional(s.json), status: s.optional(s.union(s.literal('active'), s.literal('paused'))), paused: s.optional(s.boolean), draft: s.optional(s.boolean)}), value => value.rule !== undefined || value.when !== undefined || (value.id !== undefined && value.status !== undefined && Object.keys(value).every(key => ['id', 'status', 'locale'].includes(key))), '需要 rule 或 when，或只指定 id 与 status');
const commentContext = s.object({schemaVersion: s.literal(1), capturedAt: s.number, desktopId: s.string, selection: s.object({kind: s.union(s.literal('point'), s.literal('rect')), screenRect: s.object({x: s.number, y: s.number, width: s.number, height: s.number}), canvasRect: s.optional(s.object({x: s.number, y: s.number, width: s.number, height: s.number})), camera: s.optional(s.object({x: s.number, y: s.number, scale: s.number}))}), surfaces: s.array(s.object({surfaceId: s.string, kind: s.union(s.literal('note'), s.literal('canvas'), s.literal('host')), noteId: s.optional(s.string), hostSurface: s.optional(s.string), mode: s.optional(s.union(s.literal('compact'), s.literal('expanded'))), frameGeneration: s.optional(s.string), objectRevision: s.optional(s.string), stateRef: s.optional(s.string), stateRevision: s.optional(s.string), viewVersion: s.optional(s.string), viewport: s.object({width: s.number, height: s.number}), scroll: s.optional(s.object({x: s.number, y: s.number})), localRect: s.optional(s.object({x: s.number, y: s.number, width: s.number, height: s.number})), visibleRects: s.optional(s.array(s.object({x: s.number, y: s.number, width: s.number, height: s.number}))), normalizedRect: s.optional(s.object({x: s.number, y: s.number, width: s.number, height: s.number})), semantic: s.optional(s.object({anchorId: s.optional(s.string), itemId: s.optional(s.string), role: s.optional(s.string), elementId: s.optional(s.string), structuralPath: s.optional(s.string), itemKey: s.optional(s.string), listPath: s.optional(s.string), pageHint: s.optional(s.string), dataAttr: s.optional(s.string), dataValue: s.optional(s.string), frameRoute: s.optional(s.string)})), text: s.optional(s.object({exact: s.string, prefix: s.optional(s.string), suffix: s.optional(s.string), method: s.union(s.literal('selection'), s.literal('region-intersection')), truncated: s.boolean})), capture: s.union(s.literal('complete'), s.literal('partial'), s.literal('unavailable')), missing: s.optional(s.array(s.string))})), relatedSessionIds: s.array(s.string), relatedRunIds: s.array(s.string), record: s.optional(s.object({source: s.object({noteId:s.string,recordId:s.string}), owner:s.optional(s.object({noteId:s.string,recordId:s.string})), path:s.optional(s.array(s.object({from:s.object({noteId:s.string,recordId:s.string}),to:s.object({noteId:s.string,recordId:s.string}),via:s.string}))), ownerCount:s.number})), preview:s.optional(s.object({candidateKey:s.string,commits:s.array(s.string),route:s.string,candidateRoute:s.string,elementAccess:s.literal('cross-origin')})), image: s.optional(s.object({assetRef: s.string, mimeType: s.literal('image/png'), capturedAt: s.number, selectedAt: s.number, width: s.number, height: s.number, clip: s.object({x: s.number, y: s.number, width: s.number, height: s.number}), sourceMessageId: s.string})), capture: s.union(s.literal('complete'), s.literal('partial'), s.literal('unavailable')), missing: s.array(s.string)});

const placementViewport = s.object({x: s.number, y: s.number, width: s.number, height: s.number});

const noteFileRef = s.object({id: s.refine(s.text, value => NOTE_FILE_ID_PATTERN.test(value), '需要有效便笺附件引用')});
const noteFilePut = s.object({
  name: s.refine(s.text, value => value.length <= 255, '附件名称过长'),
  mime: s.refine(s.text, value => value.length <= 255, '附件类型过长'),
  requestId: s.refine(s.text, value => value.length <= 256, '附件请求标识过长'),
  base64: s.refine(s.string, value => value.length <= Math.ceil(NOTE_FILE_MAX_BYTES / 3) * 4 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), '附件需要 20 MiB 以内的 base64 数据'),
});
const appearancePatch = s.object({
  bodyId: s.optional(s.string), eyesId: s.optional(s.string), theme: s.optional(s.string),
  userMessageColor: s.optional(s.union(s.literal('gray'), s.literal('blue'), s.literal('teal'), s.literal('violet'), s.literal('coral'), s.literal('pink'))),
  composerBlur: s.optional(s.boolean), hoverBlur: s.optional(s.boolean), expandedBlur: s.optional(s.boolean),
});

export const rpcMethods = {
  'navigation.open': method<{ requested: true; requestId: string }>()(s.object({href:s.text}), interactive),
  ...sessionInputMethods,
  'suggestion.shown': method<{accepted:boolean}>()(s.object({desktopId:s.text,sessionId:s.text,candidateId:s.text,token:s.text}), user, {hidden:true}),
  'suggestion.dismiss': method<{accepted:boolean}>()(s.object({desktopId:s.text,sessionId:s.text,candidateId:s.text,token:s.text}), user),
  "suggestion.send": method<import('./conversation-reference-contract').ReferenceSubmission & { message?: string }>()(s.object({ locale: s.optional(s.text), desktopId: s.text, sessionId: s.text, requestId: s.text, text: s.string, allowEdited: s.optional(s.boolean), candidate: s.object({ id: s.text, command: s.text, token: s.text }), delivery: s.object({ mode: s.union(s.literal('queue'), s.literal('steer')), attachments: s.array(s.json) }) }), user),
  'home.settings.get': method<import('./home-settings').HomeSettings>()(s.object({}), user, { repeatableRead: true }),
  'home.settings.update': method<import('./home-settings').HomeSettings>()(s.object({enabled: s.boolean, baseRevision: s.string}), user),
  'home.welcome.get': method<import('./home-welcome-contract').HomeWelcomeStatus>()(s.object({}), user, { repeatableRead: true }),
  'home.welcome.complete': method<import('./home-welcome-contract').HomeWelcomeResult>()(s.object({desktopId: s.text, locale: s.optional(s.text)}), user),
  'mascot.packs.list': method<import('./shared/mascot/pack').MascotPackListing[]>()(s.object({}), all, { repeatableRead: true }),
  'mascot.packs.install': method<import('./shared/mascot/pack').MascotPackListing>()(s.object({manifest: s.record(s.json), source: s.string}), all),
  'mascot.packs.fork': method<import('./shared/mascot/pack').MascotPackListing>()(s.object({id: s.text, newId: s.optional(s.text), name: s.optional(s.text), manifest: s.optional(s.record(s.json)), source: s.optional(s.string)}), interactive),
  'mascot.packs.remove': method<{removed: boolean}>()(s.object({id: s.text}), all),
  'mascot.packs.preview': method<import('./shared/mascot/pack').MascotPackListing>()(s.object({source: s.text, path: s.optional(s.text)}), interactive),
  'mascot.packs.installFromMarket': method<import('./shared/mascot/pack').MascotPackListing>()(s.object({source: s.text, path: s.optional(s.text), expectedCommit: s.optional(s.text), expectedHash: s.optional(s.text)}), interactive),
  'chatIcons.settings.get': method<import('./chat-icon-settings').ChatIconSettings>()(s.object({}), user, { repeatableRead: true }),
  'chatIcons.settings.update': method<import('./chat-icon-settings').ChatIconSettings>()(s.object({enabled: s.boolean, baseRevision: s.string}), user),
  'mobileGestureHint.acknowledge': method<{seen: true}>()(s.object({}), user, { hidden: true }),
  'home.todo.list': method<import('./home-todo').HomeTodoSnapshot>()(s.object({desktopId:s.text}), user, {repeatableRead:true,hidden:true}),
  'home.presence': method<{accepted:true}>()(s.object({desktopId:s.text,sessionId:s.text,view:s.text,visible:s.boolean}), user, {hidden:true}),
  'session.presence': method<{accepted:true}>()(s.object({desktopId:s.text,sessionId:s.text,view:s.text,visible:s.boolean}), user, {hidden:true}),
  'home.attention.executions': method<import('./home-attention-observations').AttentionRun[]>()(s.object({}), user, {repeatableRead:true,hidden:true}),
  'decisions.settings.get': method<import('./decision-settings').DecisionStatus>()(s.object({}), user, { repeatableRead: true }),
  'decisions.settings.save': method<import('./decision-settings').DecisionStatus>()(s.object({model:s.optional(s.string),experimental:s.boolean}), user),
  'decisions.key.set': method<import('./decision-settings').DecisionStatus>()(s.object({key:s.union(s.string,s.literal(null))}), user),
  'decisions.test': method<{ok:boolean;error?:string;status:import('./decision-settings').DecisionStatus}>()(s.object({}), user),
  'model.settings.get': method<import('./model-settings-contract').ModelSettingsStatus>()(s.object({}), user, { repeatableRead: true }),
  'model.settings.update': method<{saved:true}>()(model, user),
  'model.assignments.list': method<{items:import('./model-assignments').ModelAssignment[]}>()(s.object({}), user, { repeatableRead: true }),
  'model.assignments.update': method<import('./model-assignments').ModelAssignmentSnapshot>()(s.object({
    kind: s.union(s.literal('note'), s.literal('connection'), s.literal('schedule'), s.literal('agent')),
    id: s.text, modelSelection: s.union(model, s.literal(null)), baseRevision: s.string,
  }), user),
  'model.preferences.get': method<import('./model-preference').ModelPreferences>()(s.object({}), user, { repeatableRead: true }),
  'model.preferences.update': method<import('./model-preference').ModelPreferenceSnapshot>()(s.object({
    role: s.union(s.literal('recommendation'), s.literal('connection'), s.literal('note'), s.literal('decisions')),
    preference: s.object({model: s.union(s.object({provider:s.text, model:s.text}), s.literal(null)), effort: s.union(s.literal('inherit'), s.literal('second'), s.literal('lowest'), s.object({id:s.text}))}),
    baseRevision: s.string,
  }), user),

  "call": method<JsonValue>()(s.object({noteId: s.text, kind: s.union(s.literal("query"), s.literal("action")), name: s.text, input: s.optional(s.json), requestId: s.optional(s.text)}), interactive, { repeatableRead: input => input.kind === 'query' }),
  'mobileAccess.status': method<{available:boolean;bindings:import('./mobile-access/contracts').MobileBinding[]}>()(s.object({}), user, { repeatableRead: true }),
  'mobileAccess.binding.approve': method<import('./mobile-access/contracts').MobileBinding>()(s.object({bindingId:s.text,noteId:s.text,restoreDeviceId:s.optional(s.text)}),user),
  'mobileAccess.binding.disable': method<{accepted:true}>()(s.object({bindingId:s.text}),user),
  'mobileAccess.cleanup.revoke': method<{accepted:true}>()(s.object({requestId:s.text}),user),
  'remoteAccess.configuration.get': method<import('./remote-access/configuration').RemoteConfigurationState>()(s.object({}), user, { repeatableRead: true }),
  'remoteAccess.configuration.set': method<import('./remote-access/configuration').RemoteConfigurationState>()(s.object({relayOrigin:s.union(s.string,s.literal(null))}),user),
  'remoteAccess.owner.connection.status': method<import('./remote-access/connection').ConnectionState | {phase:'not-configured'}>()(s.object({}), user, { repeatableRead: true }),
  'remoteAccess.owner.connection.connect': method<import('./remote-access/connection').ConnectionState>()(s.object({}),user),
  'remoteAccess.owner.connection.disconnect': method<{accepted:true}>()(s.object({}),user),
  'note.files.put': method<import('@dsh-workbench/runtime').NoteFileInfo>()(s.object({noteId:s.text,input:noteFilePut}), interactive),
  'note.files.info': method<import('@dsh-workbench/runtime').NoteFileInfo>()(s.object({noteId:s.text,ref:noteFileRef}), interactive, { repeatableRead: true }),
  'note.files.read': method<import('@dsh-workbench/runtime/internal').NoteFileReadWire>()(s.object({noteId:s.text,ref:noteFileRef}), interactive, { repeatableRead: true }),
  'note.files.remove': method<{removed:boolean}>()(s.object({noteId:s.text,ref:noteFileRef}), interactive),
  "conversation.reference.cancelUnadmitted": method<Awaited<ReturnType<import('./application/reference-submission').ReferenceSubmissionService['cancelUnadmitted']>>>()(s.object({ desktopId: s.text, sessionId: s.text, requestId: s.text }), user),
  "conversation.reference.status": method<Awaited<ReturnType<import('./application/reference-submission').ReferenceSubmissionService['status']>>>()(s.object({ desktopId: s.text, sessionId: s.text, requestId: s.text }), user),
  "conversation.reference.submit": method<import("./conversation-reference-contract").ReferenceSubmission>()(s.object({ locale: s.optional(s.text), desktopId: s.text, sessionId: s.text, requestId: s.text, text: s.string, references: s.array(s.object({ referenceId: s.text, revision: s.positiveInteger })), delivery: referenceDelivery }), user),
  "conversation.reference.add": method<Awaited<ReturnType<import('./application/conversation-references').ConversationReferences['add']>>>()(s.object({desktopId: s.text, sessionId: s.text, referenceId: s.text, body: s.text, context: s.refine(commentContext, value => value.image === undefined, '新引用不能使用旧批注图片'), screenshot: s.optional(s.object({assetId: s.text, sha256: s.text, mediaType: s.union(s.literal('image/png'), s.literal('image/jpeg')), width: s.positiveInteger, height: s.positiveInteger, capturedAt: s.number}))}), user),
  "conversation.reference.list": method<Awaited<ReturnType<import('./application/conversation-references').ConversationReferences['list']>>>()(s.object({desktopId: s.text, sessionId: s.text}), user, { repeatableRead: true }),
  "conversation.reference.replies": method<import('./conversation-reference-contract').HomeReplyQuote[]>()(s.object({desktopId: s.text, sessionId: s.text}), user, { repeatableRead: true }),
  "conversation.reference.recordReply": method<{ accepted: boolean }>()(s.object({desktopId: s.text, sessionId: s.text, requestId: s.text, preview: s.text}), user),
  "annotation.list": method<import('./conversation-reference-contract').AnnotationPin[]>()(s.object({desktopId:s.text}), user, { repeatableRead:true }),
  "conversation.reference.edit": method<import('./conversation-reference-contract').ConversationReference>()(s.object({desktopId: s.text, sessionId: s.text, referenceId: s.text, revision: s.positiveInteger, body: s.text}), user),
  "conversation.reference.remove": method<{ accepted: true }>()(s.object({desktopId: s.text, sessionId: s.text, referenceId: s.text}), user),
  'remoteAccess.status': method<Awaited<ReturnType<import('./remote-access/authority').RemoteAccessAuthority['status']>>>()(s.object({}), user, { repeatableRead: true }),
  'remoteAccess.connection.status': method<import('./remote-access/connection').ConnectionState | {phase:'not-configured'}>()(s.object({}), user, { repeatableRead: true }),
  'remoteAccess.connection.connect': method<import('./remote-access/connection').ConnectionState>()(s.object({}),user),
  'remoteAccess.connection.disconnect': method<{accepted:true}>()(s.object({}),user),
  'remoteAccess.share.inspect': method<Awaited<ReturnType<import('./remote-access/note-sharing').NoteSharing['inspect']>>>()(s.object({noteId:s.text}), user, { repeatableRead: true }),
  'remoteAccess.share.create': method<Awaited<ReturnType<import('./remote-access/note-sharing').NoteSharing['create']>>>()(s.object(shareSettings),user),
  'remoteAccess.share.update': method<Awaited<ReturnType<import('./remote-access/note-sharing').NoteSharing['update']>>>()(s.object({shareId:s.text,...shareSettings}),user),
  'remoteAccess.share.disable': method<Awaited<ReturnType<import('./remote-access/note-sharing').NoteSharing['disable']>>>()(s.object({shareId:s.text}),user),
  'remoteAccess.share.rotate': method<Awaited<ReturnType<import('./remote-access/note-sharing').NoteSharing['rotate']>>>()(s.object({shareId:s.text,replacement:s.optional(s.object({...shareSettings,expectedRevision:s.positiveInteger}))}),user),
  'remoteAccess.pairing.begin': method<Awaited<ReturnType<import('./remote-access/authority').RemoteAccessAuthority['beginPairing']>>>()(s.object({}), user),
  'remoteAccess.device.approve': method<{ accepted: true }>()(s.object({deviceId: s.text}), user),
  'remoteAccess.device.revoke': method<{ accepted: true }>()(s.object({deviceId: s.text}), user),
  "updates.reloadPlugin": method<Awaited<ReturnType<import('./updates/service').Updates['reloadPlugin']>>>()(s.object({packageName: s.text, directory: s.optional(s.text), source: s.optional(s.text), origin: s.optional(s.object({repository:s.text,ref:s.optional(s.text),pinned:s.optional(s.boolean),commit:s.text}))}), all),
  "updates.pause": method<UpdateView>()(s.object({roundId: s.text}), user),
  "hostUpdates.get": method<import('./updates/host-update').HostUpdateView>()(s.object({}), user),
  "hostUpdates.check": method<import('./updates/host-update').HostUpdateView>()(s.object({}), user),
  "updates.get": method<UpdateView>()(s.object({}), all, { repeatableRead: true }),
  "updates.configure": method<UpdateView>()(s.object({config: s.object({repositories: s.optional(s.record(s.object({repository: s.string, ref: s.optional(s.string), pinned: s.optional(s.boolean)}))), autoUpdate: s.optional(s.boolean)})}), user),
  "updates.check": method<UpdateView>()(s.object({autoApply: s.optional(s.boolean)}), user),
  "updates.decidePermissions": method<UpdateView>()(s.object({itemId: s.text, hash: s.text, approve: s.boolean, roundId: s.optional(s.text)}), user),
  "updates.enqueue": method<UpdateView>()(s.object({ids: s.array(s.string), desktopId: s.optional(s.string)}), user),
  "updates.activate": method<UpdateView>()(s.object({itemId: s.text, roundId: s.optional(s.text)}), all),
  "updates.validate": method<Awaited<ReturnType<import('./updates/service').Updates['validate']>>>()(s.object({itemId: s.text, roundId: s.optional(s.text)}), all),
  "updates.candidate.read": method<Awaited<ReturnType<import('./updates/service').Updates['readCandidateFile']>>>()(s.object({itemId: s.text, roundId: s.optional(s.text), path: s.text}), all),
  "updates.candidate.write": method<{path: string; sha256: string}>()(s.object({itemId: s.text, roundId: s.optional(s.text), path: s.text, sha256: s.text, content: s.string}), all),
  "updates.removePlugin": method<Awaited<ReturnType<import('./updates/service').Updates['removePlugin']>>>()(s.object({packageName: s.text}), all),
  "updates.rollbackPlugin": method<Awaited<ReturnType<import('./updates/service').Updates['rollbackPlugin']>>>()(s.object({packageName: s.text}), all),
  "commands.invoke": method<{ executionId: string; status: string }>()(commandRequest, user),
  "commands.receipt": method<import('./resources/commands').CommandAdmissionReceipt | null>()(commandRequest, user, { repeatableRead: true }),
  "commands.cancel": method<{ accepted: boolean }>()(s.object({executionId: s.text}), all),
  "resources.connect": method<{ id: string; epoch: string }>()(s.object({}), user),
  "resources.subscribeMany": method<Array<{subscriptionId:string;error?:string}>>()(s.object({channel: s.text, subscriptions: s.array(s.object({subscriptionId: s.text, resource: s.object({name: s.text, input: s.json, displayContract: s.optional(s.literal(1)), displayNoteId: s.optional(s.text)})}))}), user),
  "resources.unsubscribeMany": method<{accepted:boolean}>()(s.object({channel: s.text, subscriptionIds: s.array(s.string)}), user),
  "resources.subscribe": method<{ accepted: boolean }>()(s.object({channel: s.text, subscriptionId: s.text, resource: s.object({name: s.text, input: s.json, displayContract: s.optional(s.literal(1)), displayNoteId: s.optional(s.text)})}), user),
  "resources.unsubscribe": method<{ accepted: boolean }>()(s.object({channel: s.text, subscriptionId: s.text}), user),
  "resources.disconnect": method<{ accepted: boolean }>()(s.object({channel: s.text}), user),
  "resources.read": method<import('./resources/types').ResourceSnapshot>()(s.object({channel: s.text, resource: s.object({name: s.text, input: s.json, displayContract: s.optional(s.literal(1)), displayNoteId: s.optional(s.text)})}), user, { repeatableRead: true }),
  "resources.revalidate": method<import('./resources/types').ResourceSnapshot>()(s.object({channel: s.text, resource: s.object({name: s.text, input: s.json, displayContract: s.optional(s.literal(1)), displayNoteId: s.optional(s.text)})}), user, { repeatableRead: true }),
  "desktop.list": method<import('./core/types').DesktopRecord[]>()(s.object({}), all, { repeatableRead: true }),
  "component.list": method<import("@dsh-workbench/runtime/internal").ComponentView[]>()(s.object({}), all, { repeatableRead: true }),
  "component.presence": method<{accepted:boolean}>()(s.object({componentId: s.string, context: s.object({desktopId: s.optional(s.string), visible: s.boolean, busy: s.boolean, lastActivity: s.number, clientId: s.string, animatedMovement: s.optional(s.boolean), surfaceInsets: s.optional(s.boolean), hostArchive: s.optional(s.boolean), scene: s.optional(s.object({desktopId: s.optional(s.string), self: s.object({x: s.number, y: s.number, width: s.number, height: s.number}), viewport: s.object({x: s.number, y: s.number, width: s.number, height: s.number}), scale: s.number, notes: s.array(s.object({id: s.text, title: s.string, x: s.number, y: s.number, width: s.number, height: s.number}))})), data: s.optional(s.record(s.wireJson))})}), user),
  "component.query": method<P.JsonValue>()(s.object({componentId: s.string, name: s.text, input: s.optional(s.record(s.json))}), all, { repeatableRead: true }),
  "component.settings": method<{accepted:boolean}>()(s.object({componentId: s.string, enabled: s.optional(s.boolean), position: s.optional(s.object({x: s.number, y: s.number, space: s.optional(s.union(s.literal("screen"), s.literal("canvas")))}))}), user),
  "desktop.create": method<import('./core/types').DesktopRecord>()(s.object({name: s.text}), all),
  "desktop.update": method<import('./core/types').DesktopRecord>()(s.object({desktopId: s.text, name: s.optional(s.string), camera: s.optional(s.object({x: s.number, y: s.number, scale: s.number})), appearance: s.optional(appearancePatch), appearanceSeed: s.optional(appearancePatch), mascotAppearance: s.optional(s.object({bodyId: s.string, eyesId: s.string}))}), all),
  "desktop.reorderNote": method<import('./core/types').DesktopRecord>()(s.object({desktopId: s.text, noteId: s.text, beforeId: s.union(s.text, s.literal(null))}), user),
  "desktop.archive": method<{accepted:boolean}>()(s.object({desktopId: s.text}), all),
  "desktop.restore": method<{accepted:boolean}>()(s.object({desktopId: s.text}), all),
  "desktop.import": method<import('./desktop-template').DesktopImportResult>()(s.object({url: s.optional(s.string), official: s.optional(s.boolean), requestId: s.text, interactive: s.optional(s.boolean), chooseNotes: s.optional(s.boolean), review: s.optional(s.text), path: s.optional(s.text)}), all),
  "desktop.selectImport": method<{accepted:boolean}>()(s.object({requestId:s.text, selectionId:s.text, noteKeys:s.array(s.text)}), all),
  "desktop.importProgress": method<import('./desktop-template').DesktopImportProgress | null>()(s.object({requestId: s.optional(s.text), desktopId: s.optional(s.text)}), all, { repeatableRead: true }),
  "desktop.resolveImport": method<{accepted:boolean}>()(s.object({requestId:s.text, failureId:s.text, decision:s.union(s.literal('retry'),s.literal('skip'))}), all),
  "desktop.cancelImport": method<{accepted:boolean;cancelled:boolean}>()(s.object({requestId: s.text}), all),
  "desktop.export": method<{name:string;base64:string;downloadId?:string;preview:{manifest:string;files:string[];externalCapabilities?:import('./desktop-source-project').DesktopExportExternalCapability[];handoff?:string}}>()(s.object({desktopId: s.text, draft: s.optional(s.json), includeData: s.optional(s.boolean), includeHandoff: s.optional(s.boolean), omitBase64: s.optional(s.boolean)}), all),
  "note.linkPublication": method<Awaited<ReturnType<import('./desktop-member-releases').DesktopMemberReleases['link']>>>()(s.object({noteId:s.text,repository:s.text,path:s.optional(s.text),ref:s.optional(s.text)}), interactive),
  "desktop.source": method<import('./desktop-source-project').DesktopSourceProject | null>()(s.object({desktopId:s.text}), all, { repeatableRead: true }),
  "desktop.bindSources": method<{accepted:boolean;directory:string;recoveryKey:string}>()(s.object({desktopId:s.text,directory:s.text,noteIds:s.optional(s.record(s.text)),relationIds:s.optional(s.record(s.text)),expectedVersions:s.optional(s.record(s.text))}), interactive),
  "note.model.get": method<{modelSelection: import('./core/types').ScheduleModel | null; revision:string}>()(s.object({noteId: s.text}), all, { repeatableRead: true }),
  "note.model.update": method<{modelSelection: import('./core/types').ScheduleModel | null; revision:string}>()(s.object({noteId: s.text, modelSelection: s.union(s.object({provider: s.string, model: s.string, reasoningEffort: s.optional(s.string)}), s.literal(null)), baseRevision: s.text}), interactive),
  "note.initialization.start": method<import('./note-provider-initialization').InitializationStart>()(s.object({noteId:s.text,requestId:s.text,repair:s.optional(s.boolean)}), interactive),
  "note.initialization.complete": method<{verifiedAt:number;verification:string}>()(s.object({noteId:s.text,verification:s.text}), interactive),
  "note.config.get": method<{ref:string;value:unknown;revision:string;required:readonly string[]}>()(s.object({noteId: s.text}), all),
  "note.config.update": method<{ref:string;value:unknown;revision:string;runtimeError?:string}>()(s.object({noteId: s.text, value: s.record(s.json), baseRevision: s.text}), interactive),
  "desktop.background": method<{notes:{id:string;name:string;desktopId?:string}[];runs:import('./core/execution-store').ExecutionMeta[]}>()(s.object({}), all, { repeatableRead: true }),
  "note.get": method<P.NoteDetail>()(s.object({noteId: s.text}), all, { repeatableRead: true }),
  "note.updateLayout": method<P.MutationAck>()(noteLayout, all),
  "note.archive": method<P.MutationAck>()(s.object({noteId: s.text}), all),
  "note.delete": method<P.MutationAck>()(s.object({noteId: s.text, buildingOnly: s.optional(s.boolean)}), interactive),
  "note.preview": method<import('./runtime/compact-check').CompactCheckResult>()(s.object({noteId: s.text}), all),
  "note.describe": method<import('@dsh-workbench/runtime/internal').NoteInterfaceDirectory>()(s.object({noteId: s.text}), all, { repeatableRead: true }),
  "note.interface": method<import('@dsh-workbench/runtime/internal').NoteInterfaceDetail>()(s.object({noteId: s.text, kind: s.union(s.literal('actions'), s.literal('action'), s.literal('queries'), s.literal('query'), s.literal('events'), s.literal('event')), name: s.text}), all, { repeatableRead: true }),
  'note.linkInterface': method<unknown>()(s.object({noteId:s.text, recordId:s.text, linkId:s.text, call:s.union(
    s.object({operation:s.literal('describe')}),
    s.object({operation:s.literal('read'),kind:s.union(s.literal('actions'),s.literal('queries'),s.literal('events')),name:s.text}),
    s.object({operation:s.literal('query'),name:s.text,input:s.wireJson}),
    s.object({operation:s.literal('action'),name:s.text,input:s.wireJson,requestId:s.text})
  )}), user, {hidden:true, repeatableRead: input => input.call.operation !== 'action' }),
  "note.query": method<import('./resources/types').ResourceSnapshot>()(s.refine(s.object({noteId: s.text, name: s.optional(s.text), query: s.optional(s.text), input: s.optional(s.json)}), value => Boolean(value.name || value.query), '需提供查询名称 name'), all, { repeatableRead: true }),
  "note.query.revalidate": method<import('./resources/types').ResourceSnapshot>()(s.refine(s.object({noteId: s.text, name: s.optional(s.text), query: s.optional(s.text), input: s.optional(s.json)}), value => Boolean(value.name || value.query), '需提供查询名称 name'), all, { repeatableRead: true }),
  "note.contract.read": method<import('@dsh-workbench/runtime/internal').NoteContractRead>()(s.object({noteId: s.text, path: s.optional(s.string), offset: s.optional(s.integer), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "note.restore": method<P.MutationAck>()(s.object({noteId: s.text}), all),
  "note.pause": method<P.MutationAck>()(s.object({noteId: s.text}), all),
  "note.resume": method<P.MutationAck>()(s.object({noteId: s.text}), all),
  "note.update": method<P.MutationAck>()(s.refine(s.object({noteId: s.text, paletteId: s.optional(s.union(...NOTE_PALETTES.map(s.literal))), title: s.optional(s.string), summary: s.optional(s.string), skills: s.optional(s.array(s.string)), cwd: s.optional(s.string), workspaceId: s.optional(s.string), stateRef: s.optional(s.text), baseRevision: s.optional(s.text), value: s.optional(s.json), patch: s.optional(s.record(s.json))}), input => {
    const state = Object.hasOwn(input, 'value') || Object.hasOwn(input, 'patch');
    return state ? Object.hasOwn(input, 'value') !== Object.hasOwn(input, 'patch') && !!input.stateRef && !!input.baseRevision && !['paletteId','title','summary','skills','cwd','workspaceId'].some(key => Object.hasOwn(input, key)) : !input.stateRef && !input.baseRevision;
  }, '状态更新需提供 stateRef、baseRevision 和 value 或 patch，且不能同时修改元数据'), all),
  "note.runtime": method<P.NoteRuntimeWire>()(s.object({noteId: s.text, method: s.text, params: s.optional(s.json)}), all),
  "canvas.layout.batch": method<{ results: Array<{ accepted: true } | { accepted: false; error: string }> }>()(s.refine(s.object({items: s.array(s.union(s.object({kind: s.literal('note'), input: noteLayout}), s.object({kind: s.literal('group'), input: groupLayout}), s.object({kind: s.literal('session'), input: s.object({sessionId: s.text, canvasPosition: point})}))) }), value => value.items.length > 0 && value.items.length <= 1000, '布局批次需要 1–1000 项'), user),
  "canvas.group.create": method<P.CanvasGroup>()(s.object({id: s.optional(s.text), desktopId: s.optional(s.text), name: s.text, x: s.number, y: s.number, width: s.positive, height: s.positive}), all),
  "canvas.group.update": method<P.MutationAck>()(s.object({id: s.text, name: s.optional(s.text), x: s.optional(s.number), y: s.optional(s.number), width: s.optional(s.positive), height: s.optional(s.positive)}), all),
  "canvas.group.delete": method<P.MutationAck>()(s.object({groupId: s.text}), all),
  "session.list": method<P.SessionSummary[]>()(s.object({noteId: s.optional(s.text), limit: s.optional(s.positiveInteger), query: s.optional(s.string), includeArchived: s.optional(s.boolean), record: s.optional(connectionRecordRef), references: s.optional(s.refine(s.array(s.string), value => value.length <= 20, '最多 20 个引用'))}), all, { repeatableRead: true }),
  "session.interrupted.list": method<P.HostInterruptedConversation[]>()(s.object({}), user, { repeatableRead: true }),
  "session.interrupted.continue": method<{accepted:true;sessionId:string;runId:string;duplicate:boolean}>()(
    s.object({sessionId:s.text,runId:s.text,turn:s.positiveInteger,endSeq:s.integer}), user),
  "session.interrupted.dismiss": method<P.MutationAck>()(
    s.object({sessionId:s.text,runId:s.text,turn:s.positiveInteger,endSeq:s.integer}), user),
  'session.modelSwitch.choose': method<{accepted:true}>()(s.object({sessionId:s.text, operationId:s.text, choice:s.union(s.literal('direct'),s.literal('summary'),s.literal('empty'),s.literal('cancel'))}), user),
  "session.get": method<P.SessionGetResult>()(s.refine(s.object({sessionId: s.text, noteId: s.optional(s.text), view: s.optional(s.union(s.literal('raw'), s.literal('conversation'))), fromMessageId: s.optional(s.text), toMessageId: s.optional(s.text), cursor: s.optional(s.integer), direction: s.optional(s.union(s.literal('forward'), s.literal('backward'))), limit: s.optional(s.positiveInteger)}),
    value => value.view !== 'conversation' || value.limit === undefined || value.limit <= 20, '对话页最多 20 条消息'), all, { repeatableRead: true }),
  "session.getBatch": method<{results: Array<{ok:true; data:P.SessionGetResult} | {ok:false; error:string}>}>()(s.refine(s.object({items:s.array(s.object({sessionId:s.text, view:s.optional(s.union(s.literal('raw'),s.literal('conversation'))), fromMessageId:s.optional(s.text), toMessageId:s.optional(s.text), cursor:s.optional(s.integer), direction:s.optional(s.union(s.literal('forward'),s.literal('backward'))), limit:s.positiveInteger}))}),
    value => value.items.length > 0 && value.items.length <= 10 && value.items.every(item => item.limit <= 20), '会话批次需要 1–10 项，每项最多 20 条'), all, {repeatableRead:true}),
  "session.record": method<{accepted:true;duplicate:boolean}>()(s.object({sessionId: s.text, requestId: s.text, content: s.text}), agent),
  "session.watch": method<{accepted:true}>()(s.object({sessionId: s.text}), all),
  "session.unwatch": method<{accepted:true}>()(s.object({sessionId: s.text}), all),
  "session.presentation": method<P.MutationAck>()(s.object({sessionId: s.text, canvasPosition: s.optional(s.union(s.object({x: s.number, y: s.number}), s.literal(null))), readThrough: s.optional(s.number)}), user),
  "session.moveNote": method<{accepted:true;sessionId:string;noteId:string}>()(s.object({sessionId:s.text,fromNoteId:s.text,toNoteId:s.text}), user),
  "note.conversation.open": method<P.SessionPrepareResult>()(s.object({noteId: s.text}), interactive),
  "session.prepare": method<P.SessionPrepareResult>()(sessionPrepare, all),
  "session.send": method<(Awaited<ReturnType<import('./application/sessions').SessionApplication['send']>> & { continuedFromSessionId?: string }) | ReturnType<import('./session-delivery-blocked').SessionDeliveryBlockedError['result']>>()(sessionSend, all),
  "session.stop": method<{ accepted: true; sessionId: string; stopped: boolean; message?: string }>()(s.object({ sessionId: s.text }), all),
  'session.requestFromNote': method<{accepted:true;sessionId:string;runId:string}>()(s.object({sourceNoteId:s.text, query:s.text, queryInput:s.json, requestId:s.text, sessionId:s.optional(s.text)}), user),
  "session.childPrompt": method<P.MutationAck>()(s.object({parentId: s.text, childId: s.text, content: s.string, requestId: s.text}), user),
  "session.childStop": method<P.MutationAck>()(s.object({parentId: s.text, childId: s.text}), user),
  "interaction.answer": method<P.MutationAck>()(s.object({id: s.text, answer: s.json}), user),
  "task.archive.plan": method<import('./action-review').ActionReviewPlan | null>()(s.object({noteId: s.text, action: s.text, input: s.json}), interactive),
  "action.invoke": method<JsonValue>()(s.refine(s.object({noteId: s.text, action: s.optional(s.text), name: s.optional(s.text), input: s.optional(s.json), requestId: s.optional(s.string), dryRun: s.optional(s.boolean)}), value => Boolean(value.action || value.name), '需提供动作名称 action'), all),
  "schedule.models": method<import("@deepseek-ai/dsh-api-session-controller").ModelCatalog>()(s.object({}), all, { repeatableRead: true }),
  "schedule.list": method<P.ScheduleSummary[]>()(s.object({noteId: s.optional(s.text)}), all, { repeatableRead: true }),
  "schedule.upsert": method<P.ScheduleSummary>()(scheduleUpsert, all),
  "schedule.run": method<P.ScheduleSummary>()(s.object({scheduleId: s.text}), all),
  "trigger.cancelJob": method<P.MutationAck>()(s.object({noteId: s.text, jobId: s.text}), user),
  "schedule.delete": method<P.MutationAck>()(s.object({scheduleId: s.text}), all),
  "notification.send": method<import('@dsh-workbench/runtime/internal').NotificationSendResult>()(s.object({content: s.text, href: s.text}), all),
  "notification.list": method<P.NotificationSummary[]>()(s.object({includeResolved: s.optional(s.boolean)}), all, { repeatableRead: true }),
  "notification.page": method<P.NotificationListPage>()(s.object({includeResolved: s.optional(s.boolean), historyOnly: s.optional(s.boolean), metadataOnly: s.optional(s.boolean), limit: s.optional(s.positiveInteger), cursor: s.optional(s.string)}), all, { repeatableRead: true }),
  "notification.get": method<P.NotificationSummary>()(s.object({notificationId: s.text, occurrenceId: s.optional(s.string)}), all, { repeatableRead: true }),
  "notification.read": method<P.MutationAck>()(s.object({notificationId: s.text, occurrenceId: s.optional(s.string)}), all),
  "notification.resolve": method<P.MutationAck>()(s.object({notificationId: s.text, occurrenceId: s.optional(s.string)}), all),
  "notification.archive": method<P.MutationAck>()(s.object({notificationId: s.text, occurrenceId: s.optional(s.string)}), all),
  "notification.unarchive": method<P.MutationAck>()(s.object({notificationId: s.text}), all),
  "notification.clear": method<P.MutationAck>()(s.object({notificationId: s.text, occurrenceId: s.optional(s.string)}), all),
  "connection.event": method<JsonValue>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), eventId: s.text, path: s.optional(s.string)}), agent, { repeatableRead: true }),
  "connection.history": method<Awaited<ReturnType<import('./skill-connection-activity').SkillConnectionActivity['history']>>>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), itemKey: s.optional(s.text), turnId: s.optional(s.text), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "connection.open": method<{sessionId: string}>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text)}), v => Boolean(v.id || v.connectionId), '需要连线 id'), interactive),
  "connection.sessionReset": method<{ sessionId: string; previousSessionId: string }>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text)}), v => Boolean(v.id || v.connectionId), '需要连线 id'), user),
  "connection.events": method<Awaited<ReturnType<import('./skill-connection-activity').SkillConnectionActivity['list']>>>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "connection.deliveryRead": method<{ accepted: boolean }>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), failureKey: s.text}), v => Boolean(v.id || v.connectionId), '需要连线 id'), user),
  "connection.failureRead": method<{ accepted: boolean }>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), executionId: s.optional(s.text), executionKey: s.optional(s.text), pendingFailureKey: s.optional(s.text)}), v => Boolean(v.id || v.connectionId) && Boolean(v.executionId) === Boolean(v.executionKey) && Boolean(v.executionId || v.pendingFailureKey), '需要连线 id 和已查看的错误'), user),
  "connection.get": method<import('./skill-connection-model').SkillConnectionView>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text)}), all, { repeatableRead: true }),
  "connection.create": method<import('./skill-connection-model').SkillConnectionView>()(s.object({nodeIds: s.array(s.string), name: s.text, goal: s.string, constraints: s.optional(s.array(s.string)), subscriptions: s.optional(s.array(connectionSubscription))}), interactive),
  "connection.candidates": method<Awaited<ReturnType<import('./skill-connection-lifecycle').SkillConnectionLifecycle['candidates']>>>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text)}), interactive, { repeatableRead: true }),
  "connection.update": method<import('./skill-connection-model').SkillConnectionView>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), revision: s.string, change: connectionChange}), interactive),
  "connection.bindingList": method<Awaited<ReturnType<import('./skill-connection-bindings').SkillConnectionBindings['list']>>>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text)}), agent, { repeatableRead: true }),
  "connection.bindingLink": method<Awaited<ReturnType<import('./skill-connection-bindings').SkillConnectionBindings['link']>>>()(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), kind: s.string, source: s.object({noteId: s.text, objectId: s.string}), target: s.object({noteId: s.text, objectId: s.string})}), agent),
  "connection.script": method<{ path: string; exists: boolean; content: string | null }>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), action: s.union(s.literal('read'), s.literal('save')), content: s.optional(s.string)}), v => Boolean(v.id || v.connectionId) && (v.action === 'read' || typeof v.content === 'string'), '需要连线 id，且 save 时需提供 content'), interactive),
  "connection.archive": method<import('./skill-connection-model').SkillConnectionView>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), revision: s.string}), v => Boolean(v.id || v.connectionId), '需要连线 id'), user),
  "connection.restore": method<import('./skill-connection-model').SkillConnectionView>()(s.refine(s.object({id: s.optional(s.text), connectionId: s.optional(s.text), revision: s.string, enabled: s.optional(s.boolean)}), v => Boolean(v.id || v.connectionId), '需要连线 id'), user),
  "run.list": method<P.RunListPage>()(s.object({noteId: s.optional(s.text), activeOnly: s.optional(s.boolean), limit: s.optional(s.positiveInteger), cursor: s.optional(s.string)}), all, { repeatableRead: true }),
  "run.get": method<P.RunSummary>()(s.object({runId: s.text}), all, { repeatableRead: true }),
  "run.detail": method<P.RunDetailChunk>()(s.object({runId: s.text, offset: s.optional(s.integer), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "run.stop": method<P.MutationAck>()(s.object({runId: s.text}), all),
  "code.get": method<P.CodeState>()(s.object({noteId: s.text, path:s.optional(s.text), offset:s.optional(s.integer), limit:s.optional(s.refine(s.positiveInteger, value => value <= 4000, '不能超过 4000')), sourceVersion:s.optional(s.text)}), all, { repeatableRead: true }),
  "code.save": method<P.CodeMutationResult>()(s.refine(s.object({deleteFiles: s.optional(s.array(s.string)), noteId: s.text, files: s.optional(s.array(s.object({path: s.string, content: s.string, language: s.optional(s.string)}))), edits: s.optional(s.array(s.object({path:s.text,oldText:s.refine(s.string, value => value.length > 0, '不能为空'),newText:s.string}))), sourceVersion: s.optional(s.string)}), value => (value.files !== undefined) !== (value.edits !== undefined), 'files 与 edits 需且只能提供一个'), all),
  "code.cancel": method<P.CodeMutationResult>()(s.object({noteId: s.text}), all),
  // Legacy acknowledge input is accepted and ignored; render diagnostics do not gate publication.
  "code.replace": method<P.CodeMutationResult>()(s.object({noteId:s.text,sourceVersion:s.text,acknowledge:s.optional(s.string),codeVersion:s.union(s.text,s.literal(null)),stateRevision:s.text,state:s.json,config:s.optional(s.json)}), interactive),
  // A candidate version binds activation to the exact inspected build.
  "code.activate": method<P.CodeMutationResult>()(s.object({noteId: s.text, version: s.optional(s.text), sourceVersion: s.optional(s.text), acknowledge: s.optional(s.string), published: s.optional(s.boolean), retire: s.optional(s.object({codeVersion: s.text, actions: s.optional(s.array(s.text)), queries: s.optional(s.array(s.text))}))}), all),
  "code.rollback": method<P.CodeMutationResult>()(s.object({noteId: s.text, version: s.text}), all),
  "run.timeline": method<import('./run-operations').RunTimeline>()(s.object({runId: s.text, afterSeq: s.optional(s.integer), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "inference.run": method<{ id: P.RunId; status: string }>()(s.object({prompt: s.string, requestId: s.optional(s.string), noteId: s.optional(s.text), locale: s.optional(s.text)}), all),
  "run.failures": method<import('./run-operations').FailureCard[]>()(s.object({desktopId: s.optional(s.string), includeIgnored: s.optional(s.boolean), includeResolved: s.optional(s.boolean)}), all, { repeatableRead: true }),
  "run.retry": method<{ runId: P.RunId }>()(s.object({runId: s.text, failedTurn: s.optional(s.positiveInteger)}), all),
  "run.archiveFailure": method<{ archived: number }>()(s.object({fingerprint: s.optional(s.string), fingerprints: s.optional(s.array(s.string))}), all),
  "run.unarchiveFailure": method<{ restored: number }>()(s.object({fingerprint: s.optional(s.string), fingerprints: s.optional(s.array(s.string))}), all),
  "profile.get": method<import('./profile').UserProfile>()(s.object({}), all, { repeatableRead: true }),
  "profile.update": method<import('./profile').UserProfile>()(s.object({timeZone: s.optional(s.string), locale: s.optional(s.string)}), all),
  "memory.read": method<import('./file-memory').MemoryReadResult>()(s.object({path: s.optional(s.text)}), interactive, { repeatableRead: true }),
  "memory.write": method<import('./file-memory').MemoryWriteResult>()(s.refine(s.object({
    path: s.optional(s.text),
    content: s.optional(s.string),
    edits: s.optional(s.array(s.object({ old: s.string, new: s.string }))),
    delete: s.optional(s.boolean),
    sessionId: s.optional(s.text),
    messageId: s.optional(s.text),
    writes: s.optional(s.array(s.object({
      path: s.text,
      content: s.optional(s.string),
      edits: s.optional(s.array(s.object({ old: s.string, new: s.string }))),
      delete: s.optional(s.boolean),
      sessionId: s.optional(s.text),
      messageId: s.optional(s.text),
    }))),
  }), value => (value.writes !== undefined) !== (value.path !== undefined), 'path 与 writes 需且只能提供一个'), interactive),
  "market.publishTargets": method<import('./market/types').PublicationTarget[]>()(s.object({desktopId:s.optional(s.text)}), user, { repeatableRead: true }),
  "market.publishPrepare": method<import('./market/types').PublicationPreview>()(s.object({kind:s.union(s.literal('note'),s.literal('desktop'),s.literal('mascot')),objectId:s.text,name:s.text,description:s.optional(s.string),repository:s.optional(s.text),path:s.optional(s.text),destination:s.optional(s.union(s.literal('release'),s.literal('fork'))),includeCanvasLayout:s.optional(s.boolean),memberModes:s.optional(s.record(s.union(s.literal('latest'),s.literal('fixed'),s.literal('embed')))),createPrivate:s.optional(s.boolean),bump:s.optional(s.union(s.literal('patch'),s.literal('minor'),s.literal('major')))}), user),
  "market.contributeInspect": method<import('./market/types').ContributionInspection>()(s.object({kind:s.union(s.literal('note'),s.literal('desktop'),s.literal('mascot')),objectId:s.text,includeCanvasLayout:s.optional(s.boolean),memberModes:s.optional(s.record(s.union(s.literal('latest'),s.literal('fixed'),s.literal('embed'))))}), user),
  "market.contributePrepare": method<import('./market/types').PublicationPreview>()(s.object({kind:s.union(s.literal('note'),s.literal('desktop'),s.literal('mascot')),objectId:s.text,name:s.text,description:s.optional(s.string),selections:s.array(s.object({path:s.text,hunks:s.optional(s.array(s.integer))})),includeCanvasLayout:s.optional(s.boolean),memberModes:s.optional(s.record(s.union(s.literal('latest'),s.literal('fixed'),s.literal('embed'))))}), user),
  "market.publishPreview": method<import('./market/types').PublicationPreview>()(s.object({id:s.text}), user, { repeatableRead: true }),
  "market.publishFile": method<{path:string;content:string|null}>()(s.object({id:s.text,path:s.text}), user, { repeatableRead: true }),
  "market.publishSubmit": method<import('./market/types').PublicationJob>()(s.object({id:s.text,replaceCommit:s.optional(s.text)}), user),
  "market.publishStatus": method<import('./market/types').PublicationJob[]>()(s.object({id:s.optional(s.text)}), user, { repeatableRead: true }),
  "market.submitListing": method<import('./market/submissions').ListingResult>()(s.object({kind:s.union(s.literal('note'),s.literal('desktop'),s.literal('mascot')),objectId:s.text,name:s.text,description:s.text}), user),
  "market.publishMembers": method<Awaited<ReturnType<import('./desktop-template').DesktopTemplates['publicationMembers']>>>()(s.object({desktopId:s.text}), user, {repeatableRead:true}),
  "market.list": method<import('./market/types').MarketView>()(s.object({refresh: s.optional(s.boolean)}), user, { repeatableRead: true }),
  "market.inspectLink": method<import('./market/types').MarketLinkResolution>()(s.object({source: s.text, path: s.optional(s.text)}), user),
  "market.previewDesktop": method<import('./market/types').DesktopMarketPreview>()(s.object({source: s.text, path:s.optional(s.text)}), user),
  "note.importPreview": method<import('./market/types').NoteImportPreview>()(s.object({source: s.text, path:s.optional(s.text), previewId: s.optional(s.text)}), interactive),
  "note.import": method<import('./market/types').NoteImportJob>()(s.object({previewId: s.text, desktopId: s.text, requestId: s.text, retry: s.optional(s.boolean), providerPlanHash: s.optional(s.text)}), interactive),
  "note.importStatus": method<import('./market/types').NoteImportJob[]>()(s.object({requestId: s.optional(s.text), desktopId: s.optional(s.text)}), interactive, { repeatableRead: true }),
  "skills.list": method<import('./skills-library').DiscoveredSkill[]>()(s.object({desktopId: s.optional(s.string), query: s.optional(s.string), offset: s.optional(s.integer), limit: s.optional(s.positiveInteger)}), all, { repeatableRead: true }),
  "skill.instantiate": method<import('./skills-library').InstantiateResult>()(s.object({skillId: s.string, requestId: s.optional(s.text), locale: s.optional(s.text), initialDocuments: s.optional(s.array(s.object({collection: s.text, id: s.text, value: s.record(s.json)}))), name: s.optional(s.string), config: s.optional(s.record(s.json)), near: s.optional(s.text), viewport: s.optional(placementViewport), desktopId: s.optional(s.string), purpose: s.optional(s.string), cwd: s.optional(s.string)}), all),
  "note.extractTemplate": method<{ directory: string; skillId: string; warnings: import('./skills-library').ExtractWarning[] }>()(s.object({noteId: s.text}), all),
  "workbench.discover": method<{ currentNoteId?: string; workspaceRoot: string; candidates: object[]; total: number; nextOffset: number | null; scope: string; library?: import('./library-discovery').LibraryCandidate[] }>()(s.object({query: s.optional(s.string), offset: s.optional(s.integer), includeArchived: s.optional(s.boolean)}), all, { repeatableRead: true }),
  "workbench.help": method<Record<string, unknown>>()(s.object({method: s.optional(s.text)}), all, { repeatableRead: true }),
  "extension.invoke": method<unknown>()(s.object({extension: s.text, method: s.text, input: s.optional(s.record(s.json))}), all),
  "note.create": method<Awaited<ReturnType<typeof import('./note-create').createNote>>>()(s.object({requestId: s.optional(s.text), name: s.text, purpose: s.optional(s.string), desktopId: s.optional(s.text), near: s.optional(s.text), viewport: s.optional(placementViewport), skills: s.optional(s.array(s.string)), cwd: s.optional(s.string), workspaceId: s.optional(s.string), conversationRole: s.optional(s.union(s.literal('note'), s.literal('task'))), initialState: s.optional(s.json), stateRef: s.optional(s.text), followingPaused: s.optional(s.boolean), sourceSessionId: s.optional(s.text)}), all),
  "note.find": method<P.NoteSummary[] | P.NoteFindPage>()(s.object({query: s.optional(s.string), desktopId: s.optional(s.text), offset: s.optional(s.integer), limit: s.optional(s.refine(s.positiveInteger, value => value <= 100, '不能超过 100'))}), all, { repeatableRead: true }),
  "note.read": method<{ id: string; title: string; storeRef?: string; state?: P.JsonValue; queries?: { name: string; description: string }[]; stateRevision?: string; offset?: number; totalCharacters?: number; nextOffset?: number; offsetUnit?: 'unicode-code-points'; [key: string]: unknown }>()(s.object({noteId: s.text, path: s.optional(s.string), offset: s.optional(s.integer), limit: s.optional(s.refine(s.positiveInteger, value => value <= 4000, '不能超过 4000')), stateRevision: s.optional(s.text)}), all, { repeatableRead: true }),
  "note.publication.adopt": method<{ accepted: boolean; mode: string; definition: import('./note-publication').NotePublication }>()(s.object({noteId: s.text, baseVersion: s.optional(s.union(s.text, s.literal(null)))}), interactive),
  "session.children": method<P.RunSummary[]>()(s.object({sessionId: s.text}), all, { repeatableRead: true }),
  "schedule.retry": method<P.ScheduleSummary>()(s.object({scheduleId: s.text}), all),
  "run.reconcile": method<P.RunSummary>()(s.object({runId: s.text}), all),
  "notification.upsert": method<Awaited<ReturnType<import('./core/store').CoreStore['upsertNotification']>>>()(s.object({key: s.text, kind: s.optional(s.union(s.literal('action'), s.literal('info'))), occurrenceId: s.optional(s.string), summary: s.optional(s.string), title: s.optional(s.string), body: s.optional(s.string), noteId: s.optional(s.text), runId: s.optional(s.text), target: s.optional(s.json), status: s.optional(s.union(s.literal('unread'), s.literal('read'), s.literal('resolved')))}), all),
  "preview.start": method<import('./preview').PreviewRecord>()(s.object({key: s.text, noteId: s.optional(s.text), cwd: s.text, argv: s.array(s.string), url: s.text, revision: s.text, readinessPath: s.optional(s.string), readinessTimeoutMs: s.optional(s.positive), env: s.optional(s.record(s.string)), readiness: s.optional(s.union(s.literal('http'), s.literal('tcp'))), logPath: s.optional(s.string), audit: s.optional(s.boolean)}), all),
  "preview.get": method<import('./preview').PreviewRecord | undefined>()(s.object({key: s.text}), all, { repeatableRead: true }),
  "preview.list": method<import('./preview').PreviewRecord[]>()(s.object({}), all, { repeatableRead: true }),
  "preview.stop": method<import('./preview').PreviewRecord | undefined>()(s.object({key: s.text}), all),
  "proposal.get": method<Awaited<ReturnType<import('./proposals').ProposalService['get']>>>()(s.object({noteId: s.text, delegationId: s.text, proposalId: s.text, hash: s.optional(s.string)}), all),
  "proposal.apply": method<Awaited<ReturnType<import('./proposals').ProposalService['apply']>>>()(s.object({noteId: s.text, delegationId: s.text, proposalId: s.text, expectedHash: s.optional(s.text)}), all),
  "trigger.authorize": method<Awaited<ReturnType<import('./agent-triggers').AgentTriggers['authorize']>>>()(s.object({id: s.text, expectedRevision: s.text, limits: s.object({minIntervalMs: s.integer, maxRunsPerDay: s.union(s.integer, s.literal(null))})}), interactive),
  "trigger.update": method<Awaited<ReturnType<import('./agent-triggers').AgentTriggers['update']>>>()(s.object({id: s.text, expectedRevision: s.text, settings: s.object({minIntervalMs: s.optional(s.integer), maxRunsPerDay: s.optional(s.union(s.integer, s.literal(null))), minSources: s.optional(s.integer)})}), interactive),
  "object.get": method<Awaited<ReturnType<import('./worka-objects').WorkaObjects['get']>>>()(s.object({object: agentObject}), user, { repeatableRead: true }),
  "object.update": method<Awaited<ReturnType<import('./worka-objects').WorkaObjects['update']>>>()(s.object({object: agentObject, expectedRevision: s.text, change: s.object({name: s.optional(s.text), goal: s.optional(s.text), enabled: s.optional(s.boolean), state: s.optional(s.object({revision: s.text, operationId: s.text, bindings: s.array(s.object({kind: s.text, source: s.object({noteId: s.text, objectId: s.text}), target: s.object({noteId: s.text, objectId: s.text})}))}))})}), user),
  "agent.get": method<Awaited<ReturnType<import('./object-agents').ObjectAgents['get']>>>()(s.object({object: agentObject}), interactive, { repeatableRead: true }),
  "agent.attach": method<Awaited<ReturnType<import('./object-agents').ObjectAgents['attach']>>>()(s.object({object: agentObject, goal: s.text, contextFiles: s.array(s.text), grant: s.union(agentGrant, s.literal(null)), model: s.optional(model), modelFallbacks: s.optional(s.array(model)), schedule: s.optional(scheduleRule), expectedRevision: s.union(s.text, s.literal(null))}), interactive),
  "agent.run": method<Awaited<ReturnType<import('./object-agents').ObjectAgents['run']>>>()(s.object({object: agentObject, requestId: s.text, wakeReason: s.text}), interactive),
} as const;

export type RpcMethod = keyof typeof rpcMethods;
export type RpcInput<M extends RpcMethod> = s.Infer<(typeof rpcMethods)[M]['input']>;
export type RpcOutput<M extends RpcMethod> = ReturnType<(typeof rpcMethods)[M]['output']>;
/** Correlated arguments for dynamic CLI wrappers that keep a local response projection. */
export type RpcCallArguments = { [M in RpcMethod]: {} extends RpcInput<M>
  ? [method: M, input?: RpcInput<M>] : [method: M, input: RpcInput<M>]
}[RpcMethod];
export function isRpcMethod(method: string): method is RpcMethod { return Object.hasOwn(rpcMethods, method); }
/** Shared client/host replay decision; never infer effects from a method's name. */
export function isRepeatableRpcRead(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { method, input } = body as Record<string, unknown>;
  if (typeof method !== 'string' || !isRpcMethod(method)) return false;
  return rpcMethods[method].repeatableRead(input);
}
export function validateRpcCall<M extends RpcMethod>(method: M, input: unknown, caller: RpcCallerKind): RpcInput<M> {
  const definition = rpcMethods[method];
  if (!(definition.callers as readonly RpcCallerKind[]).includes(caller)) throw new HttpError(403, `${method} 不允许 ${caller} 调用；需要 ${definition.callers.map(kind => ({user:'用户',agent:'Agent',schedule:'计划',action:'动作'})[kind]).join(' / ')}入口`);
  // The indexed definition binds this parser to M. Its result is never trusted before parsing.
  return definition.input.parse(input, method) as RpcInput<M>;
}
