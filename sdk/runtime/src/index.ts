/** Note and workbench-component author API. Host/bridge implementations live in ./internal and ./view. */
export * from './components';
export { z } from 'zod';
export { defineNote } from './note';
export { binding } from './bindings';
export type { BindingContract, BindingDeclaration, BindingsDeclarations, BindingsReader, BindingsWriter, NoteBindingsSnapshot, PathBindingOptions, NoteRefBindingOptions, SecretBindingOptions, ServiceBindingOptions } from './bindings';
export type { NoteOperation, InputOf, OutputOf, NoteEvent } from './capabilities';
export type { NoteModel, NoteConfig, NoteState, NoteBindings, NoteBindingsValues, StateDefinition, StateReader, StateWriter, NoteSingletons, SingletonDefinition, SingletonDeclarations, SingletonReader, SingletonWriter, ActionIdentity, NoteActionContext, NoteMutationContext, NoteQueryContext, NoteUpdate } from './note';
export type { JsonValue, JsonObject, Revision, AgentResult, AgentRunRef, AgentRunRequest, StoreRef } from './types';
export type { ActionSubprocess, SubprocessExecSpec, SubprocessExecResult } from './types';
export type { NotificationSendInput, NotificationSendResult } from './types';
export type { ActionOptions, ResourceSnapshot } from './resources';
export { OperationRejectedError, isOperationRejectedError } from './operation-error';
export { CommandOutcomeError, isCommandOutcomeError, type CommandOutcomeStatus } from './command-outcome-error';
export { currentTaskOutcome, taskOutcome, type TaskOutcomeSource } from './task-outcome';
export type { Theme, ThemeCatalog } from './theme';
export type { NotePaletteId } from './note-palette';
export { defineMessages, selectMessages, getLocale, createLocaleFormatters, type Messages, type MessageCatalog } from './locale';
export * from './note-metadata';
export * from './preview-spec';
export { parsePreviewProgress, type PreviewProgress } from './preview-progress';

export type { NoteFileRef, NoteFileInfo, NoteFilePutOptions, NoteFiles, NoteFilesReader } from './note-files';
export type { NoteQueryRequest, NoteCallRequest } from './note-call';
export type { NoteLink, NoteLinkTarget, NoteNavigationClient, NoteNavigationTarget } from './note-links';
export type { LinkInterface } from './link-interface';
export type { NoteInterfaceDirectory, NoteInterfaceDetail, NoteCapability } from './contracts';

export { fileRefSchema, NOTE_FILE_MAX_BYTES } from './note-files';

export { pageInput } from './collections';
export type { RecordSchema, ProjectedSchema, PageSchema, CollectionScope, CollectionDefinition, CollectionDeclarations, CollectionPage, CollectionPageInput, CollectionModel, CollectionReader, CollectionWriter, PageOptions, FindOptions, FindResult, FindScalar } from './collections';
/** @deprecated Retained for ABI 4 compatibility. */
export { ORDER_KEY_ALPHABET, prependOrderKey, appendOrderKey, betweenOrderKey, evenOrderKeys } from './order-key';
/** @deprecated Retained for ABI 4 compatibility. */
export { cleanGatewayText } from './gateway-text';
export type { NoteTriggerDeclaration, NoteTriggerSource, NoteTriggers } from './triggers';

/** @deprecated Import from `@realiz3r/worka/extension-contracts` in providers instead. */
export { extensionMethod, extensionResource, requestExtension, readExtension } from './extension-contract';
export type { ExtensionMethod, ExtensionResource } from './extension-contract';
/** @deprecated Import from `@realiz3r/worka/extension-contracts` in providers instead. */
export { defineProviderContract } from './provider-contract';
export type { ProviderContract, ProviderQuery, ProviderAction } from './provider-contract';

export { agentCompletionInput } from './managed-tasks';
export type { ManagedTaskRef, ManagedTaskSnapshot, AgentCompletion, NoteJobs, InferenceRequest } from './managed-tasks';
export type { DecideChoice, DecideItem, DecideRequest, DecideResult, DecideVerdict, DecideBackend } from './decide-types';

export { sha256 } from './sha256';

export * from './note-routing';
