import { parseSavedFile, parseSavedImage, SAVED_FILE_LIMITS, SAVED_IMAGE_LIMITS, type SerializedSavedFile } from '@dsh-workbench/runtime/internal';
/** Display-only records. They never restore a transport cursor or admit a send. */
export interface SavedConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  time: number;
  partial?: boolean;
  attachments?: { kind: 'image' | 'file'; name: string; image?: string }[];
}
export interface SavedConversation {
  version: 1;
  sessionId: string;
  messages: SavedConversationMessage[];
  hasMore: boolean;
}
export interface SavedComposerDraft { version: 1; text: string; attachmentCount: number; attachments?: { id: string; kind: 'image' | 'file'; file: SerializedSavedFile }[] }
export interface ComposerDraftUpdate { version: 1; text: string; attachmentCount: number; attachments?: { id: string; kind: 'image' | 'file'; file?: SerializedSavedFile }[] }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const MAX_CONVERSATION_TEXT = 512 * 1024;
export function validSavedComposerDraft(value: unknown): value is SavedComposerDraft {
  if (!record(value) || value.version !== 1 || typeof value.text !== 'string' || value.text.length > MAX_CONVERSATION_TEXT
    || !Number.isSafeInteger(value.attachmentCount) || Number(value.attachmentCount) < 0 || Number(value.attachmentCount) > SAVED_FILE_LIMITS.count) return false;
  if (value.attachmentCount === 0 && value.attachments === undefined) return true;
  let bytes = 0;
  return Array.isArray(value.attachments) && value.attachments.length === value.attachmentCount && value.attachments.every(item =>
    record(item) && typeof item.id === 'string' && item.id.length <= 1024 && ['image', 'file'].includes(String(item.kind))
    && !!parseSavedFile(item.file) && (bytes += Number((item.file as SerializedSavedFile).size)) <= SAVED_FILE_LIMITS.totalBytes);
}
/** Already acknowledged attachment ids avoid retransmitting immutable bytes. */
export function validComposerDraftUpdate(value: unknown): value is ComposerDraftUpdate {
  if (!record(value) || value.version !== 1 || typeof value.text !== 'string' || value.text.length > MAX_CONVERSATION_TEXT
    || !Number.isSafeInteger(value.attachmentCount) || Number(value.attachmentCount) < 0 || Number(value.attachmentCount) > SAVED_FILE_LIMITS.count) return false;
  if (value.attachmentCount === 0 && value.attachments === undefined) return true;
  const ids = new Set<string>(); let bytes = 0;
  return Array.isArray(value.attachments) && value.attachments.length === value.attachmentCount && value.attachments.every(item =>
    record(item) && typeof item.id === 'string' && !!item.id && item.id.length <= 1024 && !ids.has(item.id) && !!ids.add(item.id)
    && ['image', 'file'].includes(String(item.kind)) && (item.file === undefined || !!parseSavedFile(item.file)
      && (bytes += Number((item.file as SerializedSavedFile).size)) <= SAVED_FILE_LIMITS.totalBytes));
}
export function validSavedConversation(value: unknown): value is SavedConversation {
  if (!record(value) || value.version !== 1 || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 1024
    || typeof value.hasMore !== 'boolean' || !Array.isArray(value.messages) || value.messages.length > 200) return false;
  let size = 0, imageBytes = 0, imageCount = 0;
  return value.messages.every(message => record(message) && typeof message.id === 'string' && message.id.length <= 1024
    && ['user', 'assistant'].includes(String(message.role)) && typeof message.text === 'string' && (size += message.text.length) <= MAX_CONVERSATION_TEXT
    && typeof message.time === 'number' && Number.isFinite(message.time)
    && (message.partial === undefined || typeof message.partial === 'boolean')
    && (message.attachments === undefined || Array.isArray(message.attachments) && message.attachments.length <= 256
      && message.attachments.every(item => record(item) && ['image', 'file'].includes(String(item.kind)) && typeof item.name === 'string' && item.name.length <= 1024
        && (item.image === undefined || !!parseSavedImage(item.image) && ++imageCount <= SAVED_IMAGE_LIMITS.count
          && (imageBytes += String(item.image).length * 0.75) <= SAVED_IMAGE_LIMITS.totalBytes))));
}
