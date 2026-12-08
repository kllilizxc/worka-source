import type { ThemeCatalog } from '@dsh-workbench/runtime/internal';
import type { ContentIdentity } from './content-identity';
import type { OwnerPeerConfig } from './remote-access/owner-peer';
import type { WorkaSource } from './worka-source-contract';

export const WORKBENCH_BOOTSTRAP_PATH = '/workbench/bootstrap.json';
export const WORKBENCH_ONLINE_NAVIGATION = 'worka-online';

/** Online-only data. Persist display identity separately; never cache this object. */
export interface WorkbenchBootstrap {
  version: 1;
  protocolVersion: number;
  workbench: {
    token: string;
    session?: number;
    remoteOwner?: boolean;
    remotePeer?: OwnerPeerConfig;
    noteRuntimeVersion?: string;
    shellVersion?: string;
    staticAssetOrigin?: string;
    profileKey: string;
  };
  source?: WorkaSource;
  contentIdentity?: ContentIdentity;
  themes?: ThemeCatalog;
  opening?: OwnerDesktopOpening;
}

export const OWNER_OPENING_ELEMENT = 'worka-owner-opening';

export interface OwnerViewTicket {
  url: string;
  expiresAt: number;
}

export interface OwnerCompactItemPreview {
  title: string;
  done?: boolean;
  badge?: string;
}

export interface OwnerCompactPicture {
  metadata: {
    width: number;
    height: number;
    hot: { x: number; y: number; width: number; height: number }[];
    bare: boolean;
    capturedAt: number;
  };
  imageBase64: string;
  mime: 'image/webp' | 'image/png';
}

export interface OwnerDesktopOpening {
  desktopId: string;
  desktopName: string;
  cards: Array<{ id: string; title: string; summary: string }>;
  resources: Partial<Record<string, import('./resources/types').ResourceValue>>;
  views: Record<string, OwnerViewTicket>;
  homeEnabled?: boolean;
  modelReady?: boolean;
  homeSession?: { sessionId: string; desktopId?: string; paletteId?: string; historyUnavailable?: boolean };
  compactItems?: Record<string, OwnerCompactItemPreview[]>;
  compactPictures?: Record<string, { light?: OwnerCompactPicture; dark?: OwnerCompactPicture }>;
}

export interface OwnerOpeningDocument {
  bootstrap: WorkbenchBootstrap;
  desktop: OwnerDesktopOpening;
}
