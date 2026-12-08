import { readChatIconSettings, updateChatIconSettings } from '../chat-icon-settings';
import type { DispatchHandlers } from './types';

export const chatIconHandlers = {
  'chatIcons.settings.get': ({ service }) => readChatIconSettings(service.core),
  'chatIcons.settings.update': ({ service, input }) => updateChatIconSettings(service.core, input.enabled, input.baseRevision),
} satisfies DispatchHandlers;
