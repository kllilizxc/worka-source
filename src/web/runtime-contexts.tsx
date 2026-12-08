import { type CompactEvent } from "./surface-pool";
import { createNoteActivityStore } from "./note-activity-store";
import { createContext } from "react";

export const NoteNavigation = createContext<{
  setup?:(noteId:string)=>Promise<void>;
  open:(noteId:string,itemId?:string)=>Promise<void>;
  openHref?:(href:string, options?:{replace?:boolean;sourceSessionId?:string;anchor?:import('./ui-types').Anchor})=>Promise<void>;
  routes?: import('./note-route-store').NoteRouteStore;
  navigate?:(request:import('@dsh-workbench/runtime').NoteRouteNavigation)=>Promise<void>;
  waitForNavigation?:()=>Promise<void>;
  openConversation?:(request:Omit<import("./ui-types").ConversationTarget,"anchor">)=>unknown;
  activeSessionId?:(noteId:string)=>string|undefined;
  focus: ReturnType<typeof import("./note-focus-store").createNoteFocusStore>
} | null>(null);

export const ResourceClientContext = createContext<import("./resource-client").ResourceClient | undefined>(undefined);

/** Note views ask the interface to keep their surface mounted while they need to keep running. */

export type BackgroundHost = {
  compactPolicy?: { nearMarginPx: number };
  hold: (noteId: string, mode: "compact" | "expanded", key: string, reason?: string) => void;
  release: (noteId: string, mode: "compact" | "expanded", key: string) => void;
  clearSurface: (noteId: string, mode: "compact" | "expanded") => void;
  /** A held surface must keep its iframe instead of parking it. */
  held: (noteId: string, mode: "compact" | "expanded") => boolean;
  subscribeHeld: (noteId: string, mode: "compact" | "expanded", listener: () => void) => () => void;
  list: () => Array<{ noteId: string; key: string; reason?: string; since: number }>;
  /** Viewport transitions and removal feed the shared compact cache. */
  reportCompact: (event: CompactEvent) => void;
  /** Whether the compact awake budget currently admits this frame. */
  compactAwakeAllowed: (noteId: string) => boolean;
  subscribeCompact: (noteId: string, listener: () => void) => () => void;
};

export const BackgroundHostContext = createContext<BackgroundHost | undefined>(undefined);

export const NoteActivityContext = createContext(createNoteActivityStore());

export const SurfaceNavigationContext = createContext<import('./surface-navigation').SurfaceNavigationCoordinator | undefined>(undefined);
