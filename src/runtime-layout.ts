import { IFRAME_BRIDGE_VERSION, IFRAME_PRESENTATION_VERSION } from '@dsh-workbench/runtime/internal';
import { RUNTIME_NOTE_ANNOTATION_HELPER } from './runtime-annotation';
import { injectRuntimeSnapshot } from './runtime-snapshot';
import { installNoteScrollMemory, installNotePresentationPaint } from './runtime-scroll';
import { runtimeNoteReadScript } from './runtime-note-read';
import {
  NOTE_RUNTIME_CHUNK_PREFIX,
  NOTE_RUNTIME_MODULES,
  NOTE_RUNTIME_ROOT,
  NOTE_RUNTIME_REQUEST_BUDGET_MS,
  noteRuntimeImports,
} from './note-runtime-contract';
import { installEscapePress } from './escape-press';
import { installExpandedNotePull } from './expanded-note-pull';
import { installNoteReorderGesture } from './note-reorder-gesture';
/**
 * Inline helper appended to activated note HTML by the host response path.
 * The parent owns fixed viewport dimensions; widgets never resize the host.
 */
import { WIDGET_LOADING_STYLES } from "../sdk/react/src/widget-loading-styles";

/** Read the viewport's backplane, excluding foreground cards and fixed footers.
 * This function is also serialized into the injected helper for existing notes. */
export function noteSurfaceColor(documentValue: Document, width: number, height: number, card = false): string | null {
  const layers: { r: number; g: number; b: number; a: number }[] = [];
  // A card is judged by the layer that fills most of it (inset margins and rounded corners allowed); a viewport by the one reaching its bottom edge.
  const slack = card ? 16 : 1;
  for (let node = documentValue.elementFromPoint(Math.max(1, width / 2), card ? Math.max(1, height / 2) : Math.max(1, height - 2)); node; node = node.parentElement) {
    const bounds = node.getBoundingClientRect();
    if (bounds.left > slack || bounds.top > slack || bounds.right < width - slack || bounds.bottom < height - slack) continue;
    const style = documentValue.defaultView!.getComputedStyle(node);
    // A card's gradient paints over its colour; its average stands in for the whole sheet.
    if (card && style.backgroundImage.includes("gradient(")) {
      const stops = Array.from(style.backgroundImage.matchAll(/rgba?\(([^)]+)\)/g), match => match[1].split(/[ ,\/]+/).filter(Boolean).map(Number))
        .filter(channels => channels.length >= 3 && channels.every(Number.isFinite) && (channels[3] ?? 1) > 0);
      const weight = stops.reduce((sum, channels) => sum + (channels[3] ?? 1), 0);
      if (weight > 0) {
        const mean = (index: number) => stops.reduce((sum, channels) => sum + channels[index] * (channels[3] ?? 1), 0) / weight;
        const alpha = stops.some(channels => (channels[3] ?? 1) >= 1) ? 1 : weight / stops.length;
        layers.push({ r: mean(0), g: mean(1), b: mean(2), a: alpha });
        if (alpha >= 1) break;
      }
    }
    const parts = /^rgba?\(([^)]+)\)$/.exec(style.backgroundColor);
    if (!parts) continue;
    const channels = parts[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
    if (channels.length < 3 || channels.some(value => !Number.isFinite(value))) continue;
    const alpha = channels[3] ?? 1;
    if (alpha <= 0) continue;
    layers.push({ r: channels[0], g: channels[1], b: channels[2], a: alpha });
    if (alpha >= 1) break;
  }
  const base = layers.pop();
  if (!base || base.a < 1) return null;
  while (layers.length) {
    const top = layers.pop()!;
    base.r += (top.r - base.r) * top.a;
    base.g += (top.g - base.g) * top.a;
    base.b += (top.b - base.b) * top.a;
  }
  return `rgb(${[base.r, base.g, base.b].map(value => Math.max(0, Math.min(255, Math.round(value)))).join(',')})`;
}

export const RUNTIME_NOTE_LAYOUT_HELPER = `<script data-dsh-workbench-layout>
(() => {
  const parentWindow = globalThis.parent;
  const documentValue = globalThis.document;
  const locationValue = globalThis.location;
  const url = new URL(locationValue.href);
  const token = url.searchParams.get("token");
  const targetOrigin = url.searchParams.get("origin") || "*";
  let mode = url.searchParams.get("mode");
  let surfaceActive = true;
  let mobileReorder = false;
  const body = documentValue?.body;
  if (!parentWindow || !documentValue || !body || !token) return;
  let documentOverflow = documentValue.documentElement.style.overflow || "";
  let bodyOverflow = body.style.overflow || "";
  let bodyCursor = body.style.cursor || "";
  const syncTouchAction = () => {
    if (mode === "compact" && !mobileReorder) documentValue.documentElement.style.touchAction = "none";
    else documentValue.documentElement.style.removeProperty("touch-action");
  };
  const applyMode = (next) => {
    if (next !== "compact" && next !== "expanded") return;
    if (next === "compact") {
      if (mode !== "compact") {
        documentOverflow = documentValue.documentElement.style.overflow || "";
        bodyOverflow = body.style.overflow || "";
        bodyCursor = body.style.cursor || "";
      }
      documentValue.documentElement.style.overflow = "hidden";
      body.style.overflow = "hidden";
      body.style.cursor = "pointer";
    } else if (mode === "compact") {
      documentValue.documentElement.style.overflow = documentOverflow;
      body.style.overflow = bodyOverflow;
      if (bodyCursor) body.style.cursor = bodyCursor;
      else body.style.removeProperty("cursor");
    }
    mode = next;
    syncTouchAction();
  };
  // Activated HTML predating this protocol has no marker. Answer init with an
  // explicit diagnostic even when its old bootstrap cannot mount the SDK.
  const compiledProtocol = documentValue.querySelector?.('meta[name="worka-iframe-protocol"]')?.content;
  const compiledPresentation = documentValue.querySelector?.('meta[name="worka-iframe-presentation"]')?.content;
  globalThis.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parentWindow || (targetOrigin !== "*" && event.origin !== targetOrigin) || message?.bridge !== 'dsh-workbench-parent' || message.token !== token) return;
    if (message.kind === 'init') {
      if (compiledProtocol !== String(${IFRAME_BRIDGE_VERSION})) parentWindow.postMessage({ bridge: 'dsh-workbench-iframe', version: ${IFRAME_BRIDGE_VERSION}, kind: 'notification', token, method: 'ui.protocolMismatch', params: {} }, targetOrigin);
      else if (message.version === ${IFRAME_BRIDGE_VERSION} && compiledPresentation !== String(${IFRAME_PRESENTATION_VERSION})) parentWindow.postMessage({ bridge: 'dsh-workbench-iframe', version: ${IFRAME_BRIDGE_VERSION}, kind: 'notification', token, method: 'ui.presentationMismatch', params: {} }, targetOrigin);
      if (message.version === ${IFRAME_BRIDGE_VERSION}) applyMode(message.mode);
      scheduleSurface();
    }
    if (message.kind === "theme") scheduleSurface();
    if (message.version === ${IFRAME_BRIDGE_VERSION} && message.kind === 'notification' && message.method === 'ui.surfaceActive' && typeof message.params?.active === 'boolean') {
      surfaceActive = message.params.active;
      if (surfaceActive) scheduleSurface();
    }
  });
  const baseStyle = documentValue.createElement("style");
  baseStyle.textContent = "html,body{margin:0;min-width:0;width:100%;height:100%;box-sizing:border-box}body>#root{min-width:0;max-width:100%;min-height:100%;box-sizing:border-box}";
  documentValue.head.appendChild(baseStyle);
  globalThis.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parentWindow || (targetOrigin !== "*" && event.origin !== targetOrigin) || message?.bridge !== "dsh-workbench-parent" || message.version !== ${IFRAME_BRIDGE_VERSION} || message.kind !== "layout" || message.token !== token) return;
    const layout = message.layout;
    if (!layout || !Number.isFinite(layout.width) || layout.width <= 0 || !Number.isFinite(layout.maxHeight) || layout.maxHeight <= 0) return;
    mobileReorder = message.mobileReorder === true;
    syncTouchAction();
    globalThis.__DSH_WIDGET_LAYOUT__ = layout;
    documentValue.documentElement.style.setProperty("--widget-max-height", layout.maxHeight + "px");
    globalThis.dispatchEvent(new CustomEvent("dsh-widget-layout", { detail: layout }));
  });
  documentValue.documentElement.style.minHeight = "0";
  body.style.minHeight = "0";
  // Clip compact previews, then restore the author's document scrolling policy
  // when the same iframe expands. The URL is only the initial mode hint.
  applyMode(mode);
  // A widget must never navigate itself, and its sandbox makes popups
  // unreliable for internal hosts. Route every absolute external link through
  // the host so existing notes keep working without their own bridge code.
  let linkRequest = 0;
  documentValue.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    const anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
    if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
    const href = anchor.href;
    if (!/^https?:/i.test(href || "")) return;
    event.preventDefault();
    try {
      parentWindow.postMessage({
        bridge: "dsh-workbench-iframe",
        version: ${IFRAME_BRIDGE_VERSION},
        token,
        kind: "request",
        id: "external-link-" + (++linkRequest),
        method: "ui.openExternal",
        params: { url: href },
      }, targetOrigin);
    } catch {
      // The host may be gone; the click is already suppressed, so drop it.
    }
  });
  // Continue the note's viewport background under the composer, not the last
  // card that happens to cross the bottom edge.
  const readSurfaceColor = (${noteSurfaceColor.toString()});
  let lastSurfaceColor;
  let lastSurfaceMode;
  const reportSurface = () => {
    // Compact cards report too: the host melts its expanded paper out of the card's own colour.
    if (mode === "expanded" && !surfaceActive) return;
    let color = null;
    try {
      color = readSurfaceColor(documentValue, globalThis.innerWidth, globalThis.innerHeight, mode !== "expanded");
    } catch { color = null; }
    if (color === lastSurfaceColor && mode === lastSurfaceMode) return;
    lastSurfaceColor = color;
    lastSurfaceMode = mode;
    parentWindow.postMessage({ bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification", token, method: "ui.surfaceBackground", params: { color, mode } }, targetOrigin);
  };
  globalThis.addEventListener("load", () => setTimeout(reportSurface, 120));
  // The colour only moves with content, style, theme or geometry, so probe on
  // those signals; equal results are already deduplicated inside reportSurface.
  let surfaceQueued = false;
  const scheduleSurface = () => {
    if (surfaceQueued) return;
    surfaceQueued = true;
    setTimeout(() => { surfaceQueued = false; reportSurface(); }, 120);
  };
  if (typeof globalThis.MutationObserver === "function") new globalThis.MutationObserver(scheduleSurface).observe(documentValue.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  globalThis.addEventListener("resize", scheduleSurface);
  globalThis.addEventListener("scroll", scheduleSurface, true);
  // A deliberate content press can dismiss the conversation above this document.
  globalThis.addEventListener("pointerdown", () => {
    if (mode === "expanded" && surfaceActive) parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification", token,
      method: "ui.surfaceActivity", params: { type: "press" },
    }, targetOrigin);
  }, true);
  (${installEscapePress.toString()})(globalThis, () => {
    parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.escape", params: { desktop: true },
    }, targetOrigin);
  }, { ignore: () => mode !== "expanded" || !surfaceActive });
  // A released tap visits note controls first, then the host's highest visible layer.
  globalThis.addEventListener("keydown", (event) => {
    if (mode !== "expanded" || !surfaceActive || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.escape", params: {},
    }, targetOrigin);
  });
  // Pointer events do not bubble across iframe documents. Notify the host in
  // capture phase so widget controls can stop propagation without losing focus.
  documentValue.addEventListener("pointerdown", (event) => {
    if (mode !== "compact" || event.button !== 0) return;
    parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.activate", params: {},
    }, targetOrigin);
  }, true);
  (${installNoteReorderGesture.toString()})(documentValue, {
    enabled: () => mode === "compact" && mobileReorder,
    emit: (phase, point) => parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.mobileReorder", params: { phase, ...point },
    }, targetOrigin),
  });
  (${installExpandedNotePull.toString()})(documentValue, {
    enabled: () => mode === "expanded" && surfaceActive,
    emit: (phase, point) => parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.expandedPull", params: { phase, ...point },
    }, targetOrigin),
  });
  // On wide DOM canvases (>768px, !mobileReorder), forward unclaimed compact touch
  // pointers to the host board so 1-finger pan, 2-finger pinch-zoom and lift-drag
  // work seamlessly across compact note iframes.
  const canvasTouches = new Map();
  let suppressCanvasTouchClick = false;
  const compactDragOnlySelector = "input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio]),textarea,select,video,audio,[contenteditable]:not([contenteditable=false]),[role=slider],[draggable=true],[data-canvas-pan=off]";
  const compactTapControlSelector = "a,button,label,summary,[role=button],[role=link],[role=checkbox],[role=switch],[role=tab],[role=menuitem]";
  const sendCanvasTouch = (type, event) => parentWindow.postMessage({
    bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
    token, method: "ui.canvasTouch", params: { type, pointerId: event.pointerId, isPrimary: event.isPrimary, x: event.clientX, y: event.clientY },
  }, targetOrigin);
  documentValue.addEventListener("pointerdown", (event) => {
    if (canvasTouches.size === 0) suppressCanvasTouchClick = false;
    if (mode !== "compact" || mobileReorder || event.pointerType !== "touch") return;
    const path = event.composedPath();
    if (canvasTouches.size === 0 && path.some((el) => el?.matches?.(compactDragOnlySelector))) return;
    const tapControl = path.some((el) => el?.matches?.(compactTapControlSelector));
    canvasTouches.set(event.pointerId, { x: event.clientX, y: event.clientY, startedAt: Date.now(), tapControl, sentDown: !tapControl || canvasTouches.size > 0 });
    if (canvasTouches.size > 1) {
      suppressCanvasTouchClick = true;
      for (const [id, info] of canvasTouches) {
        if (!info.sentDown) {
          info.sentDown = true;
          parentWindow.postMessage({
            bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
            token, method: "ui.canvasTouch", params: { type: "pointerdown", pointerId: id, isPrimary: true, x: info.x, y: info.y },
          }, targetOrigin);
        }
      }
    }
    if (!tapControl || canvasTouches.size > 1) sendCanvasTouch("pointerdown", event);
  }, true);
  globalThis.addEventListener("pointermove", (event) => {
    const start = canvasTouches.get(event.pointerId);
    if (!start) return;
    if (mode !== "compact" || mobileReorder) {
      const wasSent = start.sentDown;
      canvasTouches.clear();
      if (wasSent) sendCanvasTouch("pointercancel", event);
      return;
    }
    const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6;
    if (moved) {
      suppressCanvasTouchClick = true;
      if (!start.sentDown) {
        start.sentDown = true;
        parentWindow.postMessage({
          bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
          token, method: "ui.canvasTouch", params: { type: "pointerdown", pointerId: event.pointerId, isPrimary: true, x: start.x, y: start.y },
        }, targetOrigin);
      }
    }
    if (start.sentDown) sendCanvasTouch("pointermove", event);
  }, true);
  const endCanvasTouch = (type) => (event) => {
    const start = canvasTouches.get(event.pointerId);
    if (!start) return;
    canvasTouches.delete(event.pointerId);
    if (!start.sentDown) return;
    if (type === "pointerup" && !start.tapControl && Date.now() - start.startedAt >= 450) suppressCanvasTouchClick = true;
    sendCanvasTouch(type, event);
  };
  globalThis.addEventListener("pointerup", endCanvasTouch("pointerup"), true);
  globalThis.addEventListener("pointercancel", endCanvasTouch("pointercancel"), true);
  documentValue.addEventListener("visibilitychange", () => {
    if (!documentValue.hidden || !canvasTouches.size) return;
    for (const [pointerId, info] of canvasTouches) if (info.sentDown) parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.canvasTouch", params: { type: "pointercancel", pointerId, isPrimary: false, x: 0, y: 0 },
    }, targetOrigin);
    canvasTouches.clear();
  });
  // Only clicks left unclaimed by the widget can become the host's default
  // compact action. Window bubbling runs after React/root and document handlers.
  globalThis.addEventListener("click", (event) => {
    if (suppressCanvasTouchClick) { suppressCanvasTouchClick = false; event.preventDefault(); event.stopPropagation(); return; }
    if (mode !== "compact" || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (globalThis.getSelection?.()?.toString()) return;
    const path = event.composedPath();
    if (path.some((element) => element?.matches?.("a,button,input,textarea,select,label,summary,[contenteditable]:not([contenteditable=false]),[role=button],[role=link],[role=checkbox],[role=switch],[role=tab],[role=menuitem],[role=slider],[tabindex]"))) return;
    parentWindow.postMessage({
      bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "notification",
      token, method: "ui.expand", params: {},
    }, targetOrigin);
  });
})();
</script>`;

export interface NoteRuntimeRelayOptions {
  startupModules: readonly string[];
  runtimeSpecifiers: readonly string[];
}

function createNoteRuntimeRelayBootstrap(
  version: string,
  options: NoteRuntimeRelayOptions,
): string {
  const startupJson = JSON.stringify(options.startupModules).replaceAll('<', '\\u003c');
  const specifiersJson = JSON.stringify(options.runtimeSpecifiers).replaceAll('<', '\\u003c');
  const moduleMapJson = JSON.stringify(NOTE_RUNTIME_MODULES).replaceAll('<', '\\u003c');
  return `<script data-worka-runtime-relay>
(() => {
  const u = new URL(location.href);
  const token = u.searchParams.get("token") || "";
  const parentOrigin = u.searchParams.get("origin") || "";
  if (!parent || parent === window || !token || !parentOrigin || parentOrigin === "null") return;
  const version = ${JSON.stringify(version)};
  const runtimeRoot = ${JSON.stringify(NOTE_RUNTIME_ROOT)} + version + "/";
  const chunkPrefix = ${JSON.stringify(NOTE_RUNTIME_CHUNK_PREFIX)};
  const startupModules = ${startupJson};
  const runtimeSpecifiers = ${specifiersJson};
  const moduleFiles = ${moduleMapJson};
  let booted = false;
  let entryReady = false;
  const earlyMessages = [];
  const captureEarly = (event) => {
    if (entryReady || event.source !== parent || event.origin !== parentOrigin) return;
    const msg = event.data;
    if (!msg || msg.bridge !== "dsh-workbench-parent" || msg.token !== token || (msg.kind === "runtime-pack" || msg.kind === "runtime-pending")) return;
    earlyMessages.push(event);
  };
  addEventListener("message", captureEarly);
  const boot = (pack) => {
    if (booted) return;
    booted = true;
    clearTimeout(fallbackTimer);
    removeEventListener("message", onPack);
    const imports = {};
    for (const [spec, file] of Object.entries(moduleFiles)) {
      imports[spec] = parentOrigin + runtimeRoot + file;
    }
    imports[chunkPrefix] = parentOrigin + runtimeRoot;
    if (pack && !pack.fallback && pack.modules && typeof pack.modules === "object") {
      const blobs = {};
      for (const [file, code] of Object.entries(pack.modules)) {
        if (typeof code === "string") {
          blobs[file] = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
        }
      }
      for (const [spec, file] of Object.entries(moduleFiles)) {
        if (blobs[file]) imports[spec] = blobs[file];
      }
      for (const [file, blobUrl] of Object.entries(blobs)) {
        imports[chunkPrefix + file] = blobUrl;
        imports[parentOrigin + runtimeRoot + file] = blobUrl;
      }
      if (typeof pack.snapshotSource === "string" && pack.snapshotSource) {
        globalThis.__WORKA_SNAPSHOT_SOURCE__ = pack.snapshotSource;
      }
    }
    const mapTag = document.createElement("script");
    mapTag.type = "importmap";
    mapTag.textContent = JSON.stringify({ imports });
    document.head.appendChild(mapTag);
    if (pack && !pack.fallback && typeof pack.css === "string") {
      const styleTag = document.createElement("style");
      styleTag.setAttribute("data-worka-design-css", version);
      styleTag.textContent = pack.css;
      document.head.appendChild(styleTag);
    } else {
      const linkTag = document.createElement("link");
      linkTag.rel = "stylesheet";
      linkTag.href = parentOrigin + runtimeRoot + "design.css";
      linkTag.crossOrigin = "anonymous";
      document.head.appendChild(linkTag);
    }
    for (const modName of startupModules) {
      if (modName === "entry-bundle.js") continue;
      const preload = document.createElement("link");
      preload.rel = "modulepreload";
      preload.href = "./" + modName;
      preload.crossOrigin = "anonymous";
      document.head.appendChild(preload);
    }
    const launch = () => {
      const entry = document.createElement("script");
      entry.type = "module";
      entry.src = "./entry-bundle.js";
      entry.onload = () => {
        entryReady = true;
        removeEventListener("message", captureEarly);
        const queued = earlyMessages.splice(0);
        for (const ev of queued) {
          dispatchEvent(new MessageEvent("message", { data: ev.data, origin: ev.origin, source: ev.source }));
        }
      };
      entry.onerror = () => {
        entryReady = true;
        removeEventListener("message", captureEarly);
      };
      (document.body || document.documentElement).appendChild(entry);
    };
    if (document.body) launch();
    else addEventListener("DOMContentLoaded", launch, { once: true });
  };
  const onPack = (event) => {
    if (event.source !== parent || event.origin !== parentOrigin) return;
    const msg = event.data;
    if (!msg || msg.bridge !== "dsh-workbench-parent" || msg.version !== ${IFRAME_BRIDGE_VERSION} || msg.token !== token) return;
    if (msg.kind === "runtime-pending" && !accepted) {
      accepted = true;
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(() => boot({ fallback: true }), ${NOTE_RUNTIME_REQUEST_BUDGET_MS + 1000});
    }
    if (msg.kind === "runtime-pack") boot(msg);
  };
  addEventListener("message", onPack);
  let accepted = false;
  let fallbackTimer = setTimeout(() => boot({ fallback: true }), 4000);
  parent.postMessage({ bridge: "dsh-workbench-iframe", version: ${IFRAME_BRIDGE_VERSION}, kind: "runtime-request", token, runtimeSpecifiers }, parentOrigin);
})();
</script>`;
}

/** Pin one runtime graph to each served document before its first script. */
export function injectNoteRuntime(html: string, version: string | undefined, relay?: NoteRuntimeRelayOptions): string {
  if (!version || !/^v[a-f0-9]{16}$/.test(version)) return html;
  const entryTagPattern = /<script\b[^>]*\btype\s*=\s*["']module["'][^>]*\bsrc\s*=\s*["'](?:\.\/)?entry-bundle\.js["'][^>]*>\s*<\/script>/i;
  const head = /<head\b[^>]*>/i.exec(html);
  if (relay && head && !/<base\b/i.test(html) && entryTagPattern.test(html)) {
    const withoutEntry = html.replace(entryTagPattern, '');
    const headMatch = /<head\b[^>]*>/i.exec(withoutEntry)!;
    const bootstrap = createNoteRuntimeRelayBootstrap(version, relay);
    return withoutEntry.slice(0, headMatch.index! + headMatch[0].length) + bootstrap + withoutEntry.slice(headMatch.index! + headMatch[0].length);
  }
  const imports = JSON.stringify({ imports: noteRuntimeImports(version) }).replaceAll('<', '\\u003c');
  const tags = `<script type="importmap">${imports}</script><link rel="stylesheet" href="${NOTE_RUNTIME_ROOT}${version}/design.css" crossorigin="anonymous" />`;
  return head ? html.slice(0, head.index! + head[0].length) + tags + html.slice(head.index! + head[0].length) : tags + html;
}

/** Inject once so already-activated note builds gain responsive sizing too. */
export function injectRuntimeNoteLayout(html: string, snapshot = true): string {
  // Published note CSS and the shared design sheet are served with ACAO=*.
  // An opaque ticket document needs a CORS-mode link for snapshot font embedding
  // to read cssRules, including when an already-activated note is served again.
  html = html.replace(/(<link rel="stylesheet" href="\.\/[A-Za-z0-9_.-]+\.css")(?=\s*\/?>)/gi, '$1 crossorigin="anonymous"');
  html = injectRuntimeSnapshot(html, snapshot);
  const read = runtimeNoteReadScript();
  if (html.includes('data-worka-note-read')) html = html.replace(/<script\b[^>]*data-worka-note-read[^>]*>[\s\S]*?<\/script>/, () => read);
  else {
    const bodyEnd = html.lastIndexOf('</body>');
    html = bodyEnd < 0 ? `${html}\n${read}` : `${html.slice(0, bodyEnd)}${read}\n${html.slice(bodyEnd)}`;
  }
  const scroll = `<script data-dsh-workbench-scroll>(${installNoteScrollMemory.toString()})(${IFRAME_BRIDGE_VERSION});(${installNotePresentationPaint.toString()})(${IFRAME_BRIDGE_VERSION});</script>`;
  if (html.includes('data-dsh-workbench-scroll')) html = html.replace(/<script\b[^>]*data-dsh-workbench-scroll[^>]*>[\s\S]*?<\/script>/, () => scroll);
  else {
    const bodyEnd = html.lastIndexOf('</body>');
    html = bodyEnd < 0 ? `${html}\n${scroll}` : `${html.slice(0, bodyEnd)}${scroll}\n${html.slice(bodyEnd)}`;
  }
  const style = `<style data-dsh-workbench-loading>${WIDGET_LOADING_STYLES}</style>`;
  if (html.includes("data-dsh-workbench-loading")) {
    html = html.replace(/<style\b[^>]*data-dsh-workbench-loading[^>]*>[\s\S]*?<\/style>/, () => style);
  } else {
    const headEnd = html.lastIndexOf("</head>");
    html = headEnd < 0 ? `${style}\n${html}` : `${html.slice(0, headEnd)}${style}\n${html.slice(headEnd)}`;
  }
  // Replace an older embedded helper too, so activated views lose auto-measuring.
  if (html.includes("data-dsh-workbench-layout")) html = html.replace(/<script\b[^>]*data-dsh-workbench-layout[^>]*>[\s\S]*?<\/script>/, RUNTIME_NOTE_LAYOUT_HELPER);
  else {
    const marker = "</body>";
    const position = html.lastIndexOf(marker);
    html = position < 0 ? `${html}\n${RUNTIME_NOTE_LAYOUT_HELPER}\n` : `${html.slice(0, position)}${RUNTIME_NOTE_LAYOUT_HELPER}\n${html.slice(position)}`;
  }
  if (html.includes("data-dsh-workbench-annotation")) return html.replace(/<script\b[^>]*data-dsh-workbench-annotation[^>]*>[\s\S]*?<\/script>/, RUNTIME_NOTE_ANNOTATION_HELPER);
  const marker = "</body>";
  const position = html.lastIndexOf(marker);
  if (position < 0) return `${html}\n${RUNTIME_NOTE_ANNOTATION_HELPER}\n`;
  return `${html.slice(0, position)}${RUNTIME_NOTE_ANNOTATION_HELPER}\n${html.slice(position)}`;
}
