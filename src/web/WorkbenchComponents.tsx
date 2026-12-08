import { useHostLocale } from './locales';
import { ui, uiLocale } from './ui-copy';
import { remoteNoteSource, connectionAssetUrl } from './preview-access';
import { useWorkbenchClient } from './connection-context';
import { useWorkbenchRpc } from './connection-context';
import {ComponentPresence} from './component-presence';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { memo, useContext, useEffect, useRef, useState, type CSSProperties } from "react";
import type { ComponentView } from "@dsh-workbench/runtime/internal";
import {
  createParentRuntimeBridge,
  type MessageEndpoint,
} from "../runtime/iframe-bridge";
import { type NoteSummary } from "./api";
import { ResourceClientContext } from "./runtime-contexts";
import { CANVAS_LAYOUT_CHANGE_EVENT, readCanvasGeometry } from "./canvas-geometry";
import { retainRecordListIdentity } from "./snapshot-identity";
import { useTheme } from "./themes";
import { COMPACT_LAUNCHER_QUERY, useMediaQuery } from "./use-media-query";
import type { ArchiveTarget } from './ui-types';

export const WorkbenchComponents = memo(function WorkbenchComponents(props: {
  notes?: NoteSummary[];
  desktopId?: string;
  camera?: {x: number; y: number; scale: number};
  blocked: boolean;
  onOpenSession: (id: string) => void;
  onOpenNote: (id: string) => void;
  onArchive: (target: ArchiveTarget) => void;
  flush: () => Promise<unknown>;
  refresh: () => Promise<unknown>;
}) {
  useHostLocale();
  const [components, setComponents] = useState<ComponentView[]>([]);
  const resources = useContext(ResourceClientContext);
  useEffect(() => {
    if (!resources) return;
    const resource = resources.get<ComponentView[]>('component.list', {});
    return resource.subscribe(() => {
      const value = resource.get().value;
      if (value) setComponents(previous => retainRecordListIdentity(previous, value));
    });
  }, [resources]);
  return (
    <>
      {components
        .filter((c) => c.enabled)
        .map((component) => (
          <ComponentSurface
            key={component.id}
            component={component}
            {...props}
          />
        ))}
    </>
  );
});
const ComponentSurface = memo(function ComponentSurface({
  component,
  ...props
}: {
  component: ComponentView;
  notes?: NoteSummary[];
  desktopId?: string;
  camera?: {x: number; y: number; scale: number};
  blocked: boolean;
  onOpenSession: (id: string) => void;
  onOpenNote: (id: string) => void;
  onArchive: (target: ArchiveTarget) => void;
  flush: () => Promise<unknown>;
  refresh: () => Promise<unknown>;
}) {
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const resources = useContext(ResourceClientContext);
  const compact = useMediaQuery(COMPACT_LAUNCHER_QUERY);
  const compactCanvas = compact && component.placement.space === "canvas";
  const onCanvas = component.placement.space === "canvas" && !compact;
  const canvasCamera = () => {
    const style = getComputedStyle(document.documentElement);
    return {x: parseFloat(style.getPropertyValue("--worka-camera-x")) || 0,
      y: parseFloat(style.getPropertyValue("--worka-camera-y")) || 0,
      scale: parseFloat(style.getPropertyValue("--worka-camera-scale")) || 1};
  };
  const surface = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [token] = useState(() => crypto.randomUUID());
  const [clientId] = useState(() => crypto.randomUUID());
  const [size, setSize] = useState({
    width: component.placement.width,
    height: component.placement.height,
    right: 0, bottom: 0,
  });
  const sizeRef = useRef(size);
  const [savedPosition, setSavedPosition] = useState(() => {
    const initialCamera = props.camera ?? (component.placement.space === "canvas" ? canvasCamera() : {x: 0, y: 0, scale: 1});
    return {
    x: component.placement.x ?? (component.placement.space === "canvas" ? (window.innerWidth - 40 - initialCamera.x) / initialCamera.scale : 20),
    y: component.placement.y ?? (component.placement.space === "canvas" ? (window.innerHeight - 40 - initialCamera.y) / initialCamera.scale : 20),
    };
  });
  // The single-column desktop has no canvas coordinates. Keep its temporary
  // screen position separate so resizing never overwrites the saved canvas.
  const [compactPosition, setCompactPosition] = useState({x: 20, y: 100});
  const position = compactCanvas ? compactPosition : savedPosition;
  const setPosition = compactCanvas ? setCompactPosition : setSavedPosition;
  const savedPositionRef = useRef(savedPosition);
  const compactPositionRef = useRef(compactPosition);
  const positionRef = compactCanvas ? compactPositionRef : savedPositionRef;
  useEffect(() => {
    if (onCanvas) return;
    const constrain = () =>
      setPosition((p) => {
        const next = {
        x: Math.max(4, Math.min(p.x, window.innerWidth - component.placement.width - 4)),
        y: Math.max(4, Math.min(p.y, window.innerHeight - component.placement.height - 4)),
        };
        positionRef.current = next;
        return next.x === p.x && next.y === p.y ? p : next;
      });
    constrain();
    window.addEventListener("resize", constrain);
    return () => window.removeEventListener("resize", constrain);
  }, [onCanvas, compactCanvas, component.placement.width, component.placement.height]);
  const layout = useRef({onCanvas, compactCanvas, positionRef, setPosition});
  layout.current = {onCanvas, compactCanvas, positionRef, setPosition};
  const cancelMovement = useRef<(() => void) | undefined>(undefined);
  useEffect(() => { cancelMovement.current?.(); }, [onCanvas]);
  const current = useRef({ ...props, position });
  current.current = { ...props, position: positionRef.current };
  const notifyContext = useRef<(() => void) | undefined>(undefined);
  useEffect(() => { notifyContext.current?.(); }, [props.notes, props.desktopId, props.blocked, position, onCanvas]);
  const lastActivity = useRef(Date.now());
  const { theme } = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [loaded, setLoaded] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    frame.current?.contentWindow?.postMessage(
      {
        bridge: "dsh-workbench-parent",
        version: IFRAME_BRIDGE_VERSION,
        kind: "theme",
        token: token,
        theme,
      },
      "*",
    );
  }, [theme, loaded]);
  const source = new URL(connectionAssetUrl(component.source + "index.html", client), window.location.href);
  source.searchParams.set("token", token);
  source.searchParams.set("origin", window.location.origin);
  source.searchParams.set("v", component.version);
  const sourceUrl=source.toString();
  const [remoteSource,setRemoteSource]=useState<{source:string;url:string}>();
  useEffect(()=>{
    if(!window.__WORKBENCH__?.remoteOwner)return;
    let cancelled=false;
    void remoteNoteSource(sourceUrl,client).then(url=>{if(!cancelled){setRemoteSource({source:sourceUrl,url});setError('')}},error=>{if(!cancelled)setError(String(error))});
    return()=>{cancelled=true};
  },[sourceUrl,client]);
  const frameSource=window.__WORKBENCH__?.remoteOwner?(remoteSource?.source===sourceUrl?remoteSource.url:undefined):sourceUrl;

  useEffect(() => {
    const active = () => {
      lastActivity.current = Date.now();
      cancelMovement.current?.();
    };
    window.addEventListener("pointerdown", active);
    window.addEventListener("keydown", active);
    return () => {
      window.removeEventListener("pointerdown", active);
      window.removeEventListener("keydown", active);
    };
  }, []);
  useEffect(() => {
    const target = frame.current?.contentWindow;
    if (!target) return;
    const readContext = () => {
            const {onCanvas} = layout.current;
            const camera = canvasCamera();
            const geometry = onCanvas ? readCanvasGeometry(undefined, camera.scale) : undefined;
            const scene = onCanvas ? {
              desktopId: current.current.desktopId,
              self: {...current.current.position, width: component.placement.width, height: component.placement.height},
              viewport: {x: -camera.x / camera.scale, y: -camera.y / camera.scale, width: window.innerWidth / camera.scale, height: window.innerHeight / camera.scale},
              scale: camera.scale,
              notes: (current.current.notes ?? []).map(note => {
                const box = geometry?.boxes.get(note.id);
                return {id: note.id, title: note.title, x: note.x, y: note.y,
                  width: box?.width ?? note.width ?? 300,
                  height: box?.height ?? note.height ?? 210};
              }),
            } : undefined;
            return {
              desktopId: current.current.desktopId,
              visible: document.visibilityState === "visible",
              busy: current.current.blocked,
              lastActivity: lastActivity.current,
              clientId: clientId,
              animatedMovement: true,
              surfaceInsets: onCanvas,
              hostArchive: true,
              scene,
            } as any;
    };
    let activity: {busy?:boolean;data?:Record<string,import('@dsh-workbench/runtime/internal').JsonValue>}={};
    const presence=new ComponentPresence(()=>{const value=readContext();return {...value,busy:value.busy||activity.busy===true,data:activity.data};},context=>rpc('component.presence',{componentId:component.id,context}));
    const contextSubscriptions = new Set<string>();
    const resourceSubscriptions = new Map<string, () => void>();
    let contextVersion = 0;
    let previousContext = '';
    const publishContext = (force = false) => {
      if (!contextSubscriptions.size) return;
      const data = readContext();
      const serialized = JSON.stringify(data);
      if (!force && serialized === previousContext) return;
      previousContext = serialized;
      contextVersion++;
      for (const id of contextSubscriptions) bridge.publishResource(id, { key: 'context', epoch: token, version: contextVersion, stale: false, data });
    };
    const bridge = createParentRuntimeBridge({
      parent: window as unknown as MessageEndpoint,
      frame: target as unknown as MessageEndpoint,
      frameSource: target,
      token: token,
      getLocale: uiLocale,
      async handleRequest(method, params) {
        const {onCanvas, compactCanvas, positionRef, setPosition} = layout.current;
        const input = (params ?? {}) as Record<string, any>;
        switch (method) {
          case 'component.presence':
            activity={...activity,...input};await presence.update();return null;
          case 'resources.subscribe':
            if (typeof input.subscriptionId !== 'string' || typeof input.resource?.name !== 'string') throw new Error('Invalid component resource');
            if (input.resource.name === 'context') { contextSubscriptions.add(input.subscriptionId); publishContext(true); return null; }
            if (!resources) throw new Error('Resource client unavailable');
            resourceSubscriptions.get(input.subscriptionId)?.();
            const resource = input.resource.name==='command' ? resources.get('command.get',{componentId:component.id,executionId:input.resource.input?.executionId??''}) : resources.get('component.query', {componentId:component.id,name:input.resource.name,input:input.resource.input ?? {}});
            resourceSubscriptions.set(input.subscriptionId, resource.subscribe(() => {
              const snapshot = resource.currentSnapshot();
              if (snapshot) bridge.publishResource(input.subscriptionId, snapshot);
            }));
            return null;
          case 'resources.read':
          case 'resources.revalidate': {
            if (!resources || typeof input.resource?.name !== 'string') throw new Error('Invalid component resource');
            const resource = input.resource.name==='command' ? resources.get('command.get',{componentId:component.id,executionId:input.resource.input?.executionId??''}) : resources.get('component.query', {componentId:component.id,name:input.resource.name,input:input.resource.input ?? {}});
            await resource.read(method === 'resources.revalidate');
            return resource.currentSnapshot() as any;
          }
          case 'resources.unsubscribe':
            contextSubscriptions.delete(input.subscriptionId);
            resourceSubscriptions.get(input.subscriptionId)?.(); resourceSubscriptions.delete(input.subscriptionId); return null;
          case "component.context": {
            return readContext();
          }
          case "theme.read":
            return themeRef.current as any;
          case "presentation.resize": {
            if (!Number.isFinite(input.width) || !Number.isFinite(input.height))
              throw new Error(ui("尺寸无效"));
            const inset = onCanvas ? input.inset : undefined;
            if (inset && (!Number.isFinite(inset.right) || !Number.isFinite(inset.bottom) || inset.right < 0 || inset.bottom < 0 || inset.right >= input.width || inset.bottom >= input.height))
              throw new Error(ui("组件边距无效"));
            const nextSize = {
              right: inset?.right ?? 0,
              bottom: inset?.bottom ?? 0,
              width: Math.max(
                48,
                Math.min(input.width, window.innerWidth - 16),
              ),
              height: Math.max(
                48,
                Math.min(input.height, window.innerHeight - 16),
              ),
            };
            if (sizeRef.current.width !== nextSize.width || sizeRef.current.height !== nextSize.height || sizeRef.current.right !== nextSize.right || sizeRef.current.bottom !== nextSize.bottom) {
              sizeRef.current = nextSize;
              setSize(nextSize);
            }
            return null;
          }
          case "presentation.move": {
            if (!Number.isFinite(input.x) || !Number.isFinite(input.y))
              throw new Error(ui("位置无效"));
            cancelMovement.current?.();
            const duration = Number.isFinite(input.durationMs) ? Math.max(0, Math.min(input.durationMs, 10_000)) : 0;
            const start = current.current.position;
            const next = onCanvas ? {
              x: current.current.position.x + input.x / canvasCamera().scale,
              y: current.current.position.y + input.y / canvasCamera().scale,
            } : {
              x: Math.max(
                4,
                Math.min(
                  window.innerWidth - component.placement.width,
                  current.current.position.x +
                    (component.placement.corner === "bottom-left"
                      ? input.x
                      : -input.x),
                ),
              ),
              y: Math.max(
                4,
                Math.min(
                  window.innerHeight - component.placement.height,
                  current.current.position.y - input.y,
                ),
              ),
            };
            if (duration && onCanvas) {
              const camera = canvasCamera();
              const limit = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
              next.x = limit(next.x, (component.placement.width * camera.scale + 8 - camera.x) / camera.scale, (window.innerWidth - 8 - camera.x) / camera.scale);
              next.y = limit(next.y, (component.placement.height * camera.scale + 8 - camera.y) / camera.scale, (window.innerHeight - 8 - camera.y) / camera.scale);
              // An offscreen canvas object must not jump back into view on its own.
              if (start.x < (8 - camera.x) / camera.scale || start.x > (window.innerWidth - camera.x) / camera.scale ||
                  start.y < (8 - camera.y) / camera.scale || start.y > (window.innerHeight - camera.y) / camera.scale) return null;
            }
            if (duration) {
              await new Promise<void>((resolve) => {
                let frameId = 0;
                const started = performance.now();
                const stop = () => {
                  cancelAnimationFrame(frameId);
                  cancelMovement.current = undefined;
                  setPosition(positionRef.current);
                  resolve();
                };
                cancelMovement.current = stop;
                const tick = (now: number) => {
                  if (document.visibilityState !== "visible" || current.current.blocked) { stop(); return; }
                  const progress = Math.min(1, (now - started) / duration);
                  const value = {x: start.x + (next.x - start.x) * progress, y: start.y + (next.y - start.y) * progress};
                  current.current.position = value;
                  positionRef.current = value;
                  surface.current?.style.setProperty("--component-x", `${value.x}px`);
                  surface.current?.style.setProperty("--component-y", `${value.y}px`);
                  if (progress < 1) frameId = requestAnimationFrame(tick);
                  else stop();
                };
                frameId = requestAnimationFrame(tick);
              });
            } else {
              current.current.position = next;
              positionRef.current = next;
              setPosition(next);
            }
            if (layout.current.positionRef !== positionRef) return null;
            if (!compactCanvas) await rpc("component.settings", {
              componentId: component.id,
              position: {...current.current.position, space: onCanvas ? "canvas" : "screen"},
            });
            return null;
          }
          case "presentation.note":
            current.current.onOpenNote(String(input.id));
            return null;
          case "presentation.session":
            current.current.onOpenSession(String(input.id));
            return null;
          case 'presentation.archive':
            current.current.onArchive({kind: 'workbench-component', componentId: component.id, title: component.title});
            return null;
          case "presentation.flush":
            await current.current.flush();
            return null;
          case "presentation.refresh":
            await current.current.refresh();
            return null;
          case 'commands.invoke':
            return rpc('commands.invoke',{componentId:component.id,name:'component.action',requestId:String(input.requestId??''),input:{name:String(input.name),input:input.input??{}}});
          case 'commands.cancel':
            if(!resources)throw new Error('Resource client unavailable');
            await resources.get('command.get',{componentId:component.id,executionId:String(input.executionId)}).read();
            return rpc('commands.cancel',{executionId:String(input.executionId)});
          default:
            throw new Error(ui("不支持的组件能力：{p0}", { p0: method }));
        }
      },
    });
    notifyContext.current = publishContext;
    const localChanged = () => publishContext();
    const visibilityChanged=()=>{void presence.update().catch(()=>{});};
    document.addEventListener('visibilitychange',visibilityChanged);
    const localEvents = ['resize', 'pointerdown', 'keydown', 'visibilitychange', CANVAS_LAYOUT_CHANGE_EVENT];
    for (const event of localEvents) window.addEventListener(event, localChanged);
    return () => {
      notifyContext.current = undefined;
      document.removeEventListener('visibilitychange',visibilityChanged);
      void presence.close().catch(()=>{});
      for (const release of resourceSubscriptions.values()) release();
      for (const event of localEvents) window.removeEventListener(event, localChanged);
      cancelMovement.current?.(); bridge.close();
    };
    // Child scripts subscribe before iframe load (which can wait for media).
    // Keep that bridge for the document source, not for the later load event.
  }, [frameSource, component.id, component.placement.width, component.placement.height, component.placement.corner, resources]);
  return (
    <aside
      ref={surface}
      aria-label={component.title}
      style={{
        "--component-x": `${position.x}px`,
        "--component-y": `${position.y}px`,
        position: "fixed",
        zIndex: "var(--z-components)",
        ...(onCanvas ? {
          left: `calc(var(--worka-camera-x, 0px) + var(--component-x) * var(--worka-camera-scale, 1))`,
          top: `calc(var(--worka-camera-y, 0px) + var(--component-y) * var(--worka-camera-scale, 1))`,
          transform: "scale(var(--worka-camera-scale, 1)) translate(-100%, -100%)",
          transformOrigin: "top left",
        } : { bottom: "var(--component-y)" }),
        ...(!onCanvas && component.placement.corner === "bottom-right"
          ? { right: "var(--component-x)" }
          : !onCanvas ? { left: "var(--component-x)" } : {}),
        width: onCanvas ? component.placement.width : size.width,
        height: onCanvas ? component.placement.height : size.height,
        maxWidth: onCanvas ? undefined : "calc(100vw - var(--component-x) - 4px)",
        maxHeight: onCanvas ? undefined : "calc(100vh - var(--component-y) - 4px)",
        pointerEvents: "none",
      } as CSSProperties & Record<`--component-${string}`, string>}
    >
      {frameSource&&<iframe
        ref={frame}
        title={component.title}
        src={frameSource}
        sandbox="allow-scripts allow-forms"
        onLoad={() => setLoaded((v) => v + 1)}
        onError={() => setError(ui("组件视图加载失败"))}
        style={{
          width: onCanvas ? size.width : "100%",
          height: onCanvas ? size.height : "100%",
          ...(onCanvas ? {position: "absolute" as const, right: -size.right, bottom: -size.bottom} : {}),
          border: 0,
          background: "transparent",
          pointerEvents: "auto",
          display: "block",
        }}
      />}
      {error && <p role="alert">{error}</p>}
    </aside>
  );
});
