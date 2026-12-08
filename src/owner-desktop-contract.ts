/** Narrow metadata protocol for an already paired owner device. Credentials and
 * browser cookies never enter the desktop directory returned to the web UI. */
export const OWNER_DESKTOP_PROTOCOL_VERSION = 1;
export interface OwnerDesktopEntry { id: string; name: string; archived: boolean }
export interface OwnerDesktopCatalog { desktopProtocolVersion: 1; instanceId: string; desktops: OwnerDesktopEntry[] }
export interface OwnerDesktopCreated { desktopProtocolVersion: 1; instanceId: string; desktopId: string }
export interface OwnerPendingNotification {
  id: string;
  occurrenceId: string;
  desktopId?: string;
  title: string;
  body: string;
  href?: string;
  replySessionId?: string;
  updatedAt: number;
}
export interface OwnerNotificationCatalog {
  desktopProtocolVersion: 1;
  instanceId: string;
  notifications: OwnerPendingNotification[];
}
export const OWNER_DESKTOP_ROUTES = {
  list: '/remote/v1/native/desktop-list',
  create: '/remote/v1/native/desktop-create',
  notes: '/remote/v1/native/desktop-notes',
  noteWidget: '/remote/v1/native/note-widget',
  notifications: '/remote/v1/native/notifications-pending',
  reply: '/remote/v1/native/notification-reply',
  mascot: '/remote/v1/native/mascot',
} as const;

export type OwnerWidgetIcon =
  | { type: 'emoji'; value: string }
  | { type: 'png'; base64: string; monochrome?: boolean };

export interface OwnerWidgetNoteItem {
  title: string;
  subtitle?: string;
  done?: boolean;
  badge?: string;
}

export interface OwnerWidgetPicture {
  mime: 'image/png' | 'image/webp';
  imageBase64: string;
  width: number;
  height: number;
  bare: boolean;
  capturedAt: number;
  fresh: boolean;
}

export interface OwnerWidgetNoteEntry {
  id: string;
  desktopId: string;
  desktopName: string;
  title: string;
  subtitle?: string;
  icon?: OwnerWidgetIcon;
  paletteId?: string;
  color?: string;
  kind?: 'content' | 'view' | 'code';
  activity?: string;
  updatedAt?: number;
}

export interface OwnerWidgetNoteCatalog {
  desktopProtocolVersion: 1;
  instanceId: string;
  notes: OwnerWidgetNoteEntry[];
}

export interface NoteWidgetInput {
  instanceId: string;
  desktopId: string;
  noteId: string;
  knownRevision?: string;
}

export interface OwnerNoteWidgetSnapshot {
  desktopProtocolVersion: 1;
  instanceId: string;
  desktopId: string;
  desktopName?: string;
  noteId: string;
  status: 'ok' | 'unavailable';
  unchanged?: true;
  revision?: string;
  title?: string;
  subtitle?: string;
  body?: string;
  icon?: OwnerWidgetIcon;
  paletteId?: string;
  color?: string;
  kind?: 'content' | 'view' | 'code';
  activity?: string;
  updatedAt?: number;
  items?: OwnerWidgetNoteItem[];
  pictures?: {
    light?: OwnerWidgetPicture;
    dark?: OwnerWidgetPicture;
    smallLight?: OwnerWidgetPicture;
    smallDark?: OwnerWidgetPicture;
  };
}

export interface MascotState { sessionId?: string; working: boolean; reply?: string }

/** SessionSummary.preview is the stored assistant reply, including after it was read. */
export function mascotState(home?: { id: string; status?: string; preview?: string }): MascotState {
  if (!home) return { working: false };
  const reply = Array.from((home.preview ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim()).slice(0, 140).join('');
  return { sessionId: home.id, working: home.status === 'running', ...(reply ? {reply} : {}) };
}
export interface NotificationReplyInput {
  instanceId: string; desktopId: string; sessionId: string; notificationId: string; occurrenceId: string; text: string;
}
