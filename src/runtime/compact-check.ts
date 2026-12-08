import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { IFRAME_BRIDGE_VERSION, noteTheme, resolveTheme, type Theme, type ThemeCatalog } from '@dsh-workbench/runtime/internal';
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_COMPACT_WIDTH, DEFAULT_EXPANDED_WIDTH, DEFAULT_EXPANDED_HEIGHT, fixedExpandedHeight } from '../widget-layout';
import { textKey } from '../core/note-documents';
import { widgetResource } from './widget-resource';
import type { JsonValue } from './types';
import { measureDesign, combineDesignChecks, type DesignCheck, type DesignIssue } from './design-measurements';
import type { PreviewSession } from './preview-fixture';

/** Explicit service operations; no dependency on the composition root. */
export interface CompactCheckCapabilities {
  readonly core: import('../core/store').CoreStore;
  readonly dataRoot: string;
  readonly note: import('../application/queries').WorkbenchQueries['note'];
  readonly requireEngine: () => import('../application/contracts').CodeEngine;
  readonly resources: import('../resources/registry').ResourceRegistry;
  readonly workspaceRoot: string;
}


/**
 * How the view looks where people actually use it: compact on a desktop canvas
 * (light and dark), compact in the phone feed, and expanded on desktop and
 * phone. Each view gets a screenshot; problems a person would notice come back
 * as plain sentences. These are diagnostics; `unchecked` means evidence is unavailable.
 */
export interface CompactCheckResult {
  status: 'ok' | 'issues' | 'unchecked';
  /** Evidence from the activated note, never the synthetic preview fixture. */
  actual?: { status: 'verified' | 'issues' | 'unverified'; reason?: string };
  version?: string;
  design?: DesignCheck;
  /** What to fix, one sentence each; absent when nothing was found. */
  issues?: string[];
  /** Screenshot path per view, e.g. { compact, 'compact-dark', phone, expanded, 'expanded-phone' }. */
  screenshots?: Record<string, string>;
  /** Overflow of the desktop compact card, in CSS px. */
  overflow?: { vertical: number; horizontal: number };
  reason?: string;
  scenarios?: { preview?: CompactCheckResult; live: CompactCheckResult };
  clock?: 'page-only';
  fixture?: { source: string; revision: string };
}
export type CompactChecker = (noteId: string, version: string, signal?: AbortSignal) => Promise<CompactCheckResult>;

/** The playwright-core surface the check uses; tests inject fakes. */
export interface CheckPage {
  exposeBinding(name: string, callback: (source: unknown, method: string, params: unknown) => unknown): Promise<void>;
  addInitScript(script: { content: string }): Promise<void>;
  goto(url: string, options: { waitUntil: 'load'; timeout: number }): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  screenshot(options: { path: string; clip?: { x: number; y: number; width: number; height: number } }): Promise<unknown>;
  clock?: { setFixedTime(time: Date): Promise<void> };
  on?(event: 'pageerror' | 'console', listener: (value: any) => void): unknown;
}
export interface CheckBrowser {
  newPage(options: { viewport: { width: number; height: number }; colorScheme: 'light' | 'dark'; hasTouch?: boolean; deviceScaleFactor?: number }): Promise<CheckPage>;
  close(): Promise<void>;
}
export type LaunchBrowser = () => Promise<CheckBrowser>;

/** Bridge answers for one render: the response plus resource events to publish after it. */
export interface CheckBridgeReply { result: JsonValue; events?: { subscriptionId: string; snapshot: unknown }[] }
export interface CompactCheckRequest {
  signal?: AbortSignal;
  /** View URL without bridge parameters, e.g. http://localhost:4280/workbench/notes/<id>/view/index.html */
  url: string;
  version: string;
  /** Compact content size on the desktop canvas. */
  width: number;
  height: number;
  /** Expanded content size on the desktop; defaults to the host default. */
  expanded?: { width: number; height: number };
  themes: { light: Theme; dark: Theme };
  init: { noteId: string; metadata: { name: string; icon?: unknown }; mode: 'compact'; stateRef?: string; locale?: string };
  directory: string;
  now?: string;
  emptyLive?: boolean;
  preview?: boolean;
  customStyle?: boolean;
  bridge(method: string, params: unknown): Promise<CheckBridgeReply>;
}

export const COMPACT_CHECK_TIMEOUT_MS = 15_000;
/** Sub-pixel layout rounding is not an overflow. */
const TOLERANCE = 1;
const QUIET_MS = 300;
/** Phone feed: a 390px phone minus the list gutters; expanded keeps 10px each side above the composer. */
export const PHONE_COMPACT_WIDTH = 358;
export const PHONE_EXPANDED = { width: 370, height: 680 } as const;
/** Below this a finger misses; an invisible larger hit area counts if the element itself is that large. */
const TAP_TARGET = 40;
const SMALL_TEXT = 12;

interface ViewSpec { name: string; label: string; mode: 'compact' | 'expanded'; scheme: 'light' | 'dark'; width: number; height: number; phone: boolean }
interface Measured {
  vertical: number; horizontal: number; blank: boolean;
  smallText: number; minFont: number;
  smallTargets: { label: string; width: number; height: number }[];
  /** Signs the view hand-builds what the kit, shared controls or theme already provide. Absent from older fakes. */
  design?: DesignSigns;
  /** Authenticated SDK load/render failure, even if its error UI contains text. */
  fault?: string;
  contentHeight?: number;
}
/** Hand-made controls (by label), fully boxed containers, gradients and colours outside the theme. */
export interface DesignSigns { controls: string[]; boxed: number; gradients: number; colors: number }

export function unchecked(reason: string): CompactCheckResult { return { status: 'unchecked', reason, actual: { status: 'unverified', reason } }; }

/** Discover only installed browsers. Every attempt requires Chromium's OS sandbox;
 * failure must never fall back to --no-sandbox or a personal browser profile. */
export async function launchSandboxedChromium(
  chromium: Pick<import('playwright-core').BrowserType, 'launch'>,
  executableAvailable: (path: string) => Promise<boolean> = async path => {
    try { await access(path, constants.X_OK); return true; } catch { return false; }
  },
  platform: NodeJS.Platform = process.platform,
): Promise<CheckBrowser> {
  const attempts: import('playwright-core').LaunchOptions[] = [{ channel: 'chrome' }];
  if (platform === 'linux') {
    for (const executablePath of ['/usr/bin/chromium', '/usr/bin/chromium-browser']) {
      if (await executableAvailable(executablePath)) attempts.push({ executablePath });
    }
  }
  // playwright-core only uses an existing cache here; it never installs browsers.
  attempts.push({});
  const errors: unknown[] = [];
  for (const options of attempts) {
    try { return await chromium.launch({ ...options, headless: true, chromiumSandbox: true }) as unknown as CheckBrowser; }
    catch (error) { errors.push(error); }
  }
  throw new AggregateError(errors, 'No installed Chromium could start with the required browser sandbox');
}

export const launchChrome: LaunchBrowser = async () => {
  let playwright: typeof import('playwright-core');
  try {
    playwright = await import('playwright-core');
  } catch (error) {
    const runtimeRoot = process.env.WORKA_DESKTOP_RUNTIME;
    if (!runtimeRoot) throw error;
    const helper = await import(pathToFileURL(resolve(runtimeRoot, 'bin/optional-package.mjs')).href);
    const pkgDir = await helper.ensureOptionalRuntimePackage('playwright-core', { runtime: runtimeRoot });
    playwright = await import(pathToFileURL(resolve(pkgDir, 'index.mjs')).href);
  }
  return launchSandboxedChromium(playwright.chromium);
};

function views(request: CompactCheckRequest): ViewSpec[] {
  const expanded = request.expanded ?? { width: DEFAULT_EXPANDED_WIDTH, height: DEFAULT_EXPANDED_HEIGHT };
  const specs: ViewSpec[] = [
    { name: 'compact', label: `compact（${request.width}×${request.height}）`, mode: 'compact', scheme: 'light', width: request.width, height: request.height, phone: false },
    { name: 'compact-dark', label: `深色 compact（${request.width}×${request.height}）`, mode: 'compact', scheme: 'dark', width: request.width, height: request.height, phone: false },
    { name: 'phone', label: `手机 compact（${PHONE_COMPACT_WIDTH}×${request.height}）`, mode: 'compact', scheme: 'light', width: PHONE_COMPACT_WIDTH, height: request.height, phone: true },
    { name: 'expanded', label: `expanded（${expanded.width}×${expanded.height}）`, mode: 'expanded', scheme: 'light', width: expanded.width, height: expanded.height, phone: false },
    { name: 'expanded-phone', label: `深色手机 expanded（${PHONE_EXPANDED.width}×${PHONE_EXPANDED.height}）`, mode: 'expanded', scheme: 'dark', ...PHONE_EXPANDED, phone: true },
  ];
  return request.emptyLive ? specs.filter(spec => spec.name === 'compact' || spec.name === 'expanded') : specs;
}

/** Renders every view in one browser and turns what it measured into sentences the model can act on. */
export async function runCompactCheck(request: CompactCheckRequest, launch: LaunchBrowser = launchChrome, timeoutMs = COMPACT_CHECK_TIMEOUT_MS): Promise<CompactCheckResult> {
  request.signal?.throwIfAborted();
  let browser: CheckBrowser | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (browser) closing ??= browser.close().catch(() => {});
  };
  const deadline = Date.now() + timeoutMs;
  const work = (async (): Promise<CompactCheckResult> => {
    try { browser = await launch(); }
    catch (error) { return unchecked(missingChrome(error) ? `本机没有可用的 Chrome：${firstLine(error)}` : `无法启动 Chrome：${firstLine(error)}`); }
    if (expired || request.signal?.aborted) { close(); request.signal?.throwIfAborted(); return unchecked('界面检查已超时'); }
    await mkdir(request.directory, { recursive: true });
    const specs = views(request);
    const errors = new Set<string>();
    // A failed view must not close the browser while sibling protocol calls are still running.
    const captures = await Promise.allSettled(specs.map(spec => capture(browser!, request, spec, Math.max(1, deadline - Date.now()), errors)));
    const measured = captures.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
    const screenshots = Object.fromEntries(specs.map((spec, index) => [spec.name, measured[index]!.path]));
    const issues = describeIssues(specs, measured, [...errors]);
    const checks = measured.map((m,index) => {
      const view=specs[index]!.name;
      const check: DesignCheck = m.designCheck;
      const extra: DesignIssue[] = [];
      if(m.blank) extra.push({severity:'blocking',code:'blank',message:'视图没有可见内容',view,selector:'body'});
      if(m.fault) extra.push({severity:'blocking',code:'page-error',message:m.fault,view,selector:'body'});
      return combineDesignChecks([check,{status:extra.length?'blocking':'ok',issues:extra}]);
    });
    const extras: DesignIssue[] = [...errors].map(message => ({severity:'blocking',code:'page-error',message,view:'all',selector:'body'}));
    for(const message of issues.filter(message => !message.startsWith('页面报错：') && !message.includes('画面空白：'))) extras.push({severity:'advice',code:'layout',message,view:'all',selector:'body'});
    const design=combineDesignChecks([...checks,{status:extras.length?'advice':'ok',issues:extras}]);
    for(const issue of design.issues) if(!['page-error','blank','layout'].includes(issue.code) && !issues.includes(issue.message)) issues.push(issue.message);
    const compact = measured[0]!;
    const overflow = { vertical: compact.vertical > TOLERANCE ? compact.vertical : 0, horizontal: compact.horizontal > TOLERANCE ? compact.horizontal : 0 };
    return { ...(request.now ? { clock: 'page-only' as const } : {}), status: issues.length ? 'issues' : 'ok', design, ...(issues.length ? { issues } : {}), screenshots, ...(overflow.vertical || overflow.horizontal ? { overflow } : {}) };
  })();
  const timeout = new Promise<CompactCheckResult>(done => { timer = setTimeout(() => {
    expired = true; close(); done(unchecked(`界面检查超时（${Math.round(timeoutMs / 1000)} 秒）`));
  }, timeoutMs); });
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => { close(); reject(request.signal!.reason); };
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
  });
  try {
    return await Promise.race([work.catch(error => { request.signal?.throwIfAborted(); return unchecked(`界面检查未完成：${firstLine(error)}`); }), timeout, cancelled]);
  } finally {
    if (abort) request.signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    // Closing a hung browser must not hold activation; late results are dropped.
    void work.then(close, close);
  }
}

function describeIssues(specs: readonly ViewSpec[], measured: readonly Measured[], errors: readonly string[]): string[] {
  const issues: string[] = [];
  const failures = [...new Set([...errors, ...measured.flatMap(view => view.fault ? [view.fault] : [])])];
  if (failures.length) issues.push(`页面报错：${failures.slice(0, 3).join('；')}`);
  specs.forEach((spec, index) => {
    const m = measured[index]!;
    if (m.blank) { issues.push(`${spec.label} 画面空白：检查渲染错误或空数据时的占位`); return; }
    // Dark mode only matters when it lays out differently from light.
    const light = spec.name === 'compact-dark' ? measured[0] : undefined;
    if (light && light.vertical === m.vertical && light.horizontal === m.horizontal) return;
    const vertical = spec.mode === 'compact' && m.vertical > TOLERANCE ? `垂直 ${m.vertical}px` : '';
    const horizontal = m.horizontal > TOLERANCE ? `水平 ${m.horizontal}px` : '';
    if (vertical || horizontal) issues.push(`${spec.label} 内容超出${[vertical, horizontal].filter(Boolean).join('、')}：${spec.mode === 'compact' ? '精简内容、限制条数，必要时 note.updateLayout 调高' : '让行换行、列改纵向，宽表格放进局部横向滚动区'}`);
  });
  const small = measured.reduce((most, m) => m.smallText > most.smallText ? m : most, measured[0]!);
  if (small.smallText) issues.push(`有 ${small.smallText} 处文字小于 ${SMALL_TEXT}px（最小 ${small.minFont}px）：精简内容而不是缩小字号`);
  const targets = new Map<string, { label: string; width: number; height: number }>();
  measured.forEach((m, index) => { if (specs[index]!.phone) for (const target of m.smallTargets) if (!targets.has(target.label)) targets.set(target.label, target); });
  if (targets.size) issues.push(`手机上 ${targets.size} 个可点元素小于 ${TAP_TARGET}px，手指不易点中：${[...targets.values()].slice(0, 4).map(t => `「${t.label}」${t.width}×${t.height}`).join('、')}`);
  const design = describeDesign(measured.map(m => m.design).filter((signs): signs is DesignSigns => !!signs));
  if (design) issues.push(design);
  return issues;
}

/**
 * One sentence about hand-built UI, or none. Advice, never a rule: a look the
 * user asked for keeps its own controls, borders and colours.
 */
export function describeDesign(views: readonly DesignSigns[]): string | undefined {
  if (!views.length) return undefined;
  const controls = [...new Set(views.flatMap(view => view.controls))];
  const most = (key: 'boxed' | 'gradients' | 'colors') => Math.max(...views.map(view => view[key]));
  const parts = [
    controls.length ? `${controls.length} 个手写控件（${controls.slice(0, 3).map(label => `「${label}」`).join('')}）` : '',
    most('boxed') >= 6 ? `${most('boxed')} 个带整圈边框的容器（容易产生框套框局促感）` : '',
    most('colors') >= 3 ? `${most('colors')} 种主题外的颜色` : '',
  ].filter(Boolean);
  if (!parts.length) return undefined;
  return `设计：${parts.join('、')}。交互控件用共享 shadcn/Radix UI，颜色引用语义 tokens，分组优先靠留白与柔和分割线；用户明确要求这种独特外观时可以保留`;
}

async function capture(browser: CheckBrowser, request: CompactCheckRequest, spec: ViewSpec, timeout: number, errors: Set<string>) {
  const page = await browser.newPage({ viewport: { width: spec.width, height: spec.height }, colorScheme: spec.scheme, ...(spec.phone ? { hasTouch: true } : {}) });
  page.on?.('pageerror', error => errors.add(firstLine(error).slice(0, 200)));
  page.on?.('console', message => {
    const text = message?.type?.() === 'error' ? String(message.text?.() ?? '').split('\n')[0]! : '';
    // Missing favicons and similar fetches are not the view's fault.
    // The check's own read-only refusal is expected when a view writes on mount.
    if (text && !text.startsWith('Failed to load resource') && !text.includes('界面检查只读')) errors.add(text.slice(0, 200));
  });
  if (request.now) {
    if (!page.clock) throw new Error('浏览器不支持固定预览时钟');
    await page.clock.setFixedTime(new Date(request.now));
  }
  const token = randomUUID();
  await page.exposeBinding('__workaCompactCheck', (_source, method, params) => request.bridge(method, params));
  await page.addInitScript({ content: parentScript(token, request.themes[spec.scheme], { ...request.init, mode: spec.mode }) });
  const url = new URL(request.url);
  url.searchParams.set('mode', spec.mode); url.searchParams.set('v', request.version); url.searchParams.set('token', token);
  url.searchParams.set('frontendGeneration', token);
  await page.goto(url.href, { waitUntil: 'load', timeout });
  const measured = await page.evaluate(settleAndMeasure, { quietMs: QUIET_MS, tapTarget: TAP_TARGET, smallText: SMALL_TEXT, touch: spec.phone });
  const measuredDesign = await page.evaluate(measureDesign, {view:spec.name,compact:spec.mode==='compact',preview:request.preview===true,custom:request.customStyle});
  const designCheck:DesignCheck = measuredDesign && Array.isArray(measuredDesign.issues) ? measuredDesign : {
    status:'advice',issues:[{severity:'advice',code:'unchecked',message:'设计测量没有返回完整结果',view:spec.name,selector:'body'}]};
  const path = resolve(request.directory, `${spec.name}.png`);
  const height = spec.mode === 'expanded' && measured.contentHeight ? Math.max(1, Math.min(spec.height, Math.ceil(measured.contentHeight))) : spec.height;
  const bytes = await page.screenshot({ path, clip: { x: 0, y: 0, width: spec.width, height } });
  if (Buffer.isBuffer(bytes)) await writeFile(path, await boundedPreviewPng(bytes));
  return { ...measured, path, designCheck };
}

/** Lossless palette first; bounded downscaling only when a detailed view exceeds the tool budget. */
export async function boundedPreviewPng(bytes: Buffer): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  let width = 1024;
  for (let attempt = 0; attempt < 8; attempt++, width = Math.floor(width * .8)) {
    const result = await sharp(bytes).resize({ width, withoutEnlargement: true }).png({ palette: true, colours: 128, compressionLevel: 9 }).toBuffer();
    if (result.length <= 150 * 1024) return result;
  }
  throw new Error('预览图片无法压缩至 150 KiB');
}

/**
 * The view is the top-level document here, so `parent === window`: this script
 * plays the canvas frame's parent half of the bridge (theme, init, layout and
 * read-only requests) exactly as RuntimeNoteFrame does for an iframe.
 */
function parentScript(token: string, theme: Theme, init: Omit<CompactCheckRequest['init'], 'mode'> & { mode: 'compact' | 'expanded' }): string {
  return `(() => {
  globalThis.__WORKA_READONLY_CHECK__ = true;
  const token = ${JSON.stringify(token)}, version = ${IFRAME_BRIDGE_VERSION}, theme = ${JSON.stringify(theme)}, init = ${JSON.stringify(init)};
  const base = { bridge: 'dsh-workbench-parent', version, token };
  const state = globalThis.__workaCompactCheckState = { pending: 0, last: performance.now(), started: false, ready: false, failed: false, fault: undefined };
  addEventListener('message', async event => {
    const m = event.data;
    if (event.source !== window || !m || m.bridge !== 'dsh-workbench-iframe' || m.version !== version || m.token !== token) return;
    if (m.kind === 'notification' && m.params?.generation === token) {
      if (m.method === 'ui.frontendReady') state.started = true;
      if (m.method === 'ui.frontendModeReady' && m.params.mode === init.mode && m.params.pending !== true) state.ready = true;
      if (m.method === 'ui.frontendFatal' || m.method === 'ui.frontendBranchError' && m.params.mode === init.mode) {
        state.failed = true;
        state.fault = typeof m.params.message === 'string' && m.params.message.trim() ? m.params.message.split('\\n')[0].slice(0, 200) : '便笺界面加载或渲染失败';
      }
      return;
    }
    if (m.kind !== 'request') return;
    state.pending++; state.last = performance.now();
    let reply, events = [];
    try { const answer = await globalThis.__workaCompactCheck(m.method, m.params ?? null); reply = { result: answer.result ?? null }; events = answer.events ?? []; }
    catch (error) { reply = { error: { message: String(error && error.message || error), code: 'bridge-request-failed' } }; }
    postMessage({ ...base, kind: 'response', id: m.id, ...reply }, '*');
    for (const params of events) postMessage({ ...base, kind: 'notification', method: 'resource.event', params }, '*');
    state.pending--; state.last = performance.now();
  });
  addEventListener('load', () => {
    postMessage({ ...base, kind: 'theme', theme }, '*');
    postMessage({ ...base, kind: 'init', ...init }, '*');
    postMessage({ ...base, kind: 'layout', layout: { width: innerWidth, maxHeight: innerHeight } }, '*');
  });
})();`;
}

/** Runs in the page: waits for the bridge to go quiet, then measures what a person would notice. */
export async function settleAndMeasure(arg: { quietMs: number; tapTarget: number; smallText: number; touch: boolean }): Promise<Measured> {
  const state = (globalThis as unknown as { __workaCompactCheckState?: { pending: number; last: number; started: boolean; ready: boolean; failed: boolean; fault?: string } }).__workaCompactCheckState;
  const started = performance.now();
  const frame = () => new Promise(done => requestAnimationFrame(() => done(undefined)));
  await document.fonts?.ready;
  // Managed views may import their first branch after page load and before any
  // bridge request. Wait for actual content readiness; unmarked custom views
  // fall back to a short grace, and a broken managed view remains bounded.
  const managed = !!document.querySelector('meta[name=worka-iframe-presentation]');
  while (state && (state.pending > 0 || performance.now() - state.last < arg.quietMs
    || !state.ready && !state.failed && performance.now() - started < (managed || state.started ? 8000 : 1500)))
    await new Promise(done => setTimeout(done, 50));
  if (managed && state && !state.ready && !state.failed) throw new Error('视图未在期限内就绪');
  await frame(); await frame();
  const root = document.documentElement, body = document.body;
  const shown = (element: Element) => {
    const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && Number(style.opacity) > 0.05
      && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  };
  const blank = !body || (!body.innerText.trim() && ![...body.querySelectorAll('img,svg,canvas,video,iframe')].some(shown));
  let queryFault: string | undefined;
  let smallText = 0, minFont = Infinity;
  if (body) {
    for (const alert of body.querySelectorAll('[data-worka-query-error],[role="alert"][data-query-source]')) {
      if (!shown(alert)) continue;
      const text = ((alert as HTMLElement).innerText || alert.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200);
      queryFault = text ? `查询失败：${text}` : '便笺查询加载失败';
      break;
    }
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!node.textContent?.trim() || !element || !shown(element)) continue;
      let size = parseFloat(getComputedStyle(element).fontSize);
      // SVG font sizes are in the element's user coordinate system, which may
      // be scaled by its viewBox and transforms before reaching the screen.
      if (element.namespaceURI === 'http://www.w3.org/2000/svg') {
        const matrix = (element as unknown as SVGGraphicsElement).getScreenCTM?.();
        if (matrix) size *= Math.hypot(matrix.c, matrix.d);
      }
      if (size < minFont) minFont = size;
      if (size < arg.smallText) smallText++;
    }
  }
  const smallTargets: Measured['smallTargets'] = [];
  if (arg.touch && body) for (const element of body.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=checkbox],[role=switch],[role=tab],[role=menuitem]')) {
    if (!shown(element) || element.closest('[aria-hidden="true"]') || (element as HTMLButtonElement).disabled) continue;
    const hit = element.matches('input[type=checkbox],input[type=radio]') ? element.closest('label') ?? element : element;
    const rect = hit.getBoundingClientRect();
    if (rect.width >= arg.tapTarget && rect.height >= arg.tapTarget) continue;
    const label = (element.getAttribute('aria-label') || (element as HTMLElement).innerText || element.getAttribute('title') || element.getAttribute('placeholder') || element.tagName.toLowerCase()).trim().replace(/\s+/g, ' ').slice(0, 20);
    smallTargets.push({ label, width: Math.round(rect.width), height: Math.round(rect.height) });
  }
  // Shared UI carries data-slot or data-worka-ui markers.
  const drawnByLibrary = (element: Element) => {
    for (let node: Element | null = element, depth = 0; node && depth < 4; node = node.parentElement, depth++)
      if (node.hasAttribute('data-slot') || node.hasAttribute('data-worka-ui')) return true;
    return false;
  };
  const controls: string[] = [];
  let boxed = 0, gradients = 0;
  const allowed = new Set(['rgba(0, 0, 0, 0)', 'transparent']);
  const colors = new Set<string>();
  if (body) {
    const probe = document.createElement('i');
    (document.querySelector('#root > *') ?? body).append(probe);
    for (const key of (root.dataset.workaTokens ?? '').split(' ').filter(Boolean)) {
      probe.style.color = `var(--${key})`;
      allowed.add(getComputedStyle(probe).color);
    }
    probe.remove();
    for (const element of body.querySelectorAll('button,input:not([type=hidden]),select,textarea'))
      if (shown(element) && !drawnByLibrary(element) && !element.closest('[aria-hidden="true"]'))
        controls.push((element.getAttribute('aria-label') || (element as HTMLElement).innerText || element.getAttribute('placeholder') || element.tagName.toLowerCase()).trim().replace(/\s+/g, ' ').slice(0, 12));
    for (const element of body.querySelectorAll('*')) {
      if (!shown(element) || drawnByLibrary(element) || element.matches('svg,svg *,img,canvas,video,iframe,table,thead,tbody,tr,td,th,hr,input,select,textarea,button')) continue;
      const style = getComputedStyle(element), rect = element.getBoundingClientRect();
      if (rect.width >= 40 && rect.height >= 24 && ['Top', 'Right', 'Bottom', 'Left'].every(side => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) >= 1
        && !['none', 'hidden'].includes(style.getPropertyValue(`border-${side.toLowerCase()}-style`)))) boxed++;
      if (style.backgroundImage.includes('gradient(')) gradients++;
      const ownText = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      for (const color of [ownText ? style.color : '', style.backgroundColor])
        if (color && /^rgb\(/.test(color) && !allowed.has(color)) colors.add(color);
    }
  }
  const fault = state?.fault ?? queryFault;
  return {
    contentHeight: body ? Math.max(1, ...[...body.children].map(element => element.getBoundingClientRect().bottom)) : innerHeight,
    design: { controls: [...new Set(controls)], boxed, gradients, colors: colors.size },
    ...(fault ? { fault } : {}),
    vertical: Math.max(0, root.scrollHeight - root.clientHeight, body ? body.scrollHeight - body.clientHeight : 0),
    horizontal: Math.max(0, root.scrollWidth - root.clientWidth, body ? body.scrollWidth - body.clientWidth : 0),
    blank, smallText, minFont: Number.isFinite(minFont) ? Math.round(minFont * 10) / 10 : 0, smallTargets,
  };
}

export interface CompactCheckHost {
  /** Loopback origin serving note views, e.g. http://localhost:4280; undefined when the host is not listening. */
  viewOrigin(): string | undefined;
  themes(): ThemeCatalog | undefined;
  launch?: LaunchBrowser;
  timeoutMs?: number;
}

/** A sample fixture can never prove that the user's live note rendered. */
export function actualCheck(live?: CompactCheckResult): NonNullable<CompactCheckResult['actual']> {
  if (!live || live.status === 'unchecked' || typeof live.screenshots?.compact !== 'string')
    return { status: 'unverified', reason: live?.reason ?? '未取得真实便笺 compact 截图' };
  return live.status === 'issues' || live.design?.status === 'blocking' || live.design?.status === 'advice'
    ? { status: 'issues' }
    : { status: 'verified' };
}

/** Draft candidate checks are not proof that an activated note is visible. */
export function withoutActivationEvidence(check: CompactCheckResult): CompactCheckResult {
  const { actual: _actual, ...candidate } = check;
  return candidate;
}

/** Binds the check to the workbench: real layout, real state, read-only bridge. */
export function compactChecker(app: CompactCheckCapabilities, host: CompactCheckHost): CompactChecker {
  return async (noteId, version, signal) => {
    signal?.throwIfAborted();
    const note = (await app.note(noteId)).value;
    if (!/^[\w.-]+$/.test(version) || ['.', '..'].includes(version)) return unchecked('无效候选版本');
    const origin = host.viewOrigin();
    if (!origin) return unchecked('宿主没有可访问的界面地址');
    const catalog = host.themes();
    if (!catalog?.themes.length) return unchecked('主题尚未加载');
    const layout = (await app.core.getLayout(noteId))?.value;
    const buildRoot = resolve(app.dataRoot, 'checks', noteId);
    let customStyle=false;
    try { customStyle=JSON.parse(await readFile(resolve(app.dataRoot,'builds',noteId,safeSegment(version),'worka-note.json'),'utf8')).style === 'custom'; }
    catch(error) { if((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const request = {
      signal, customStyle,
      url: `${origin}/workbench/notes/${encodeURIComponent(noteId)}/view/__candidate__/${encodeURIComponent(version)}/index.html`,
      version,
      width: positive(layout?.width, DEFAULT_COMPACT_WIDTH),
      height: positive(layout?.height, DEFAULT_COMPACT_HEIGHT),
      expanded: { width: positive(layout?.expandedWidth, DEFAULT_EXPANDED_WIDTH), height: positive(fixedExpandedHeight(layout?.expandedHeight), DEFAULT_EXPANDED_HEIGHT) },
      themes: { light: resolveTheme(catalog.themes, 'system', false), dark: resolveTheme(catalog.themes, 'system', true) },
      init: { noteId, mode: 'compact', metadata: { name: note.name, ...(note.icon ? { icon: note.icon } : {}) }, stateRef: note.stateRef, ...(note.presentationLocale ? { locale: note.presentationLocale } : {}) },
      directory: resolve(buildRoot, safeSegment(version), 'live'),
      bridge: (method: string, params: unknown) => answer(app, noteId, note.stateRef, method, params),
    } satisfies CompactCheckRequest;
    let preview: PreviewSession | undefined;
    let emptyCandidate: PreviewSession | undefined;
    try {
      preview = await app.requireEngine().openPreview?.(noteId, version, 'fixture', signal);
      const emptyLive = await hasNoLiveDocuments(app, noteId);
      if (!note.codeVersion && emptyLive) emptyCandidate = await app.requireEngine().openPreview?.(noteId, version, 'empty', signal);
      const emptySession = emptyCandidate;
      const live = await runCompactCheck({ ...request, emptyLive,
        ...(emptySession ? { bridge: (method: string, params: unknown) => answerPreview(emptySession, noteId, note.stateRef, method, params) } : {}),
      }, host.launch, host.timeoutMs);
      const checked = actualCheck(live);
      const actual = emptySession && checked.status !== 'unverified'
        ? { ...checked, reason: '空状态：尚无用户数据' }
        : checked;
      if (!preview) return {
        ...live,
        status: actual.status === 'unverified' ? 'unchecked' : actual.status === 'issues' ? 'issues' : live.status,
        ...(actual.status === 'unverified' ? { reason: actual.reason } : {}),
        version, actual, scenarios: { live },
      };
      const session = preview;
      const result = await runCompactCheck({ ...request, preview: true, now: session.fixture.now,
        directory: resolve(buildRoot, safeSegment(version), 'preview'),
        bridge: (method, params) => answerPreview(session, noteId, note.stateRef, method, params),
      }, host.launch, host.timeoutMs);
      const checks = [result.design, live.design].filter((check): check is DesignCheck => !!check);
      const design = checks.length ? combineDesignChecks(checks) : undefined;
      const issues = [...new Set([...(result.issues ?? []), ...(live.issues ?? [])])];
      const status = actual.status === 'unverified' || result.status === 'unchecked' ? 'unchecked'
        : actual.status === 'verified' && result.status === 'ok' && (!design || design.status === 'ok') ? 'ok' : 'issues';
      // Top-level screenshots and overflow belong to the real note, not the reading-list fixture.
      return { ...live, design, status, ...(issues.length ? { issues } : {}),
        ...(status === 'unchecked' ? { reason: actual.status === 'unverified' ? actual.reason : result.reason } : {}),
        version, actual, fixture: { source: session.fixture.source, revision: session.fixture.revision },
        scenarios: { preview: result, live } };
    } finally { await Promise.all([preview?.dispose(), emptyCandidate?.dispose()]); await pruneChecks(app.dataRoot, noteId, version); }
  };
}

/** A bounded existence probe, not a read of live record bodies for the preview. */
async function hasNoLiveDocuments(app: CompactCheckCapabilities, noteId: string): Promise<boolean> {
  if (!app.core.statRecords) return false;
  const manifest = await app.core.readRecord<{ generation?: string; dataVersion: string; collections: Record<string, unknown> }>('note_db', `${noteId}/$documents/model`);
  if (!manifest) return true;
  for (const collection of Object.keys(manifest.value.collections)) {
    const prefix = `${noteId}/$documents/${textKey(manifest.value.generation ?? manifest.value.dataVersion)}/${textKey(collection)}/r/`;
    if ((await app.core.statRecords('note_db', { prefix, indexedOnly: true })).rows) return false;
  }
  return true;
}

/** Preview reads only its validation worker and snapshots; it has no live fallback. */
export async function answerPreview(session: PreviewSession, noteId: string, stateRef: string, method: string, params: unknown): Promise<CheckBridgeReply> {
  const record = params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
  if (['ui.setCompactSurface', 'ui.draftClear', 'resources.retain', 'resources.release', 'resources.unsubscribe'].includes(method)) return { result: { accepted: true } };
  if (method === 'activity.get') return { result: {} };
  if (method === 'ui.viewStateGet' || method === 'ui.draftRecover') return { result: null };
  if (method === 'ui.viewStateSet') return { result: { accepted: false } };
  if (method === 'ui.resolvePreviewUrl') return { result: typeof record.url === 'string' ? record.url : '' };
  if (method === 'store.read') return { result: await session.read(record.ref ?? stateRef) as JsonValue };
  if (['resources.read', 'resources.revalidate', 'resources.subscribe'].includes(method)) {
    const resource = widgetResource(noteId, stateRef, record.resource), input = resource.input as Record<string, JsonValue>;
    let data: JsonValue;
    if (resource.name === 'note.readiness') data = { noteId, name: noteId, missingConfig: [], missingCapabilities: [], relations: [], paused: true, desktopPaused: false };
    else if (resource.name === 'note.state') data = await session.read(input.ref) as JsonValue;
    else if (resource.name === 'note.query') data = await session.query(String(input.name), input.input ?? {});
    // An isolated fixture owns no host connections or cross-note bindings.
    // These host resources are empty topology, not invented candidate queries.
    else if (['note.relatedObjects', 'note.recordLinks', 'note.links', 'note.connectedNodes'].includes(resource.name)) data = [];
    else throw new Error('预览只读取自己的样例状态和查询');
    const snapshot = { key: JSON.stringify(resource), epoch: 'preview', version: 1, data, stale: false };
    return method === 'resources.subscribe' ? { result: { accepted: true }, events: [{ subscriptionId: String(record.subscriptionId ?? ''), snapshot }] } : { result: snapshot };
  }
  throw new Error('界面检查只读，不执行写入、动作或界面跳转');
}

/** Read-only parent: a check never writes state, runs actions or opens UI. */
async function answer(app: CompactCheckCapabilities, noteId: string, stateRef: string, method: string, params: unknown): Promise<CheckBridgeReply> {
  const record = params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
  if (method === 'ui.setCompactSurface' || method === 'ui.draftClear') return { result: { accepted: true } };
  if (method === 'activity.get') return { result: {} };
  if (method === 'ui.viewStateGet' || method === 'ui.draftRecover') return { result: null };
  if (method === 'ui.viewStateSet') return { result: { accepted: false } };
  if (method === 'ui.resolvePreviewUrl') return { result: typeof record.url === 'string' ? record.url : '' };
  // Captures use one-shot snapshots; SDK display retention has no lifetime to keep here.
  if (method === 'resources.retain' || method === 'resources.release' || method === 'resources.unsubscribe') return { result: { accepted: true } };
  if (method === 'resources.read' || method === 'resources.revalidate' || method === 'resources.subscribe') {
    const snapshot = await app.resources.read(widgetResource(noteId, stateRef, record.resource), { workspace: app.workspaceRoot, access: 'user' }, undefined, method === 'resources.revalidate');
    if (method !== 'resources.subscribe') return { result: snapshot as unknown as JsonValue };
    return { result: { accepted: true }, events: [{ subscriptionId: String(record.subscriptionId ?? ''), snapshot }] };
  }
  if (method === 'store.read' || method === 'notes.lookup' || method === 'notes.read') return { result: await app.requireEngine().runtime(noteId, method, record, { kind: 'user' }) as JsonValue };
  throw new Error('界面检查只读，不执行写入、动作或界面跳转');
}

/** Screenshots follow build retention: keep checks only for versions whose build still exists. */
async function pruneChecks(dataRoot: string, noteId: string, current: string) {
  const root = resolve(dataRoot, 'checks', noteId);
  const builds = new Set((await readdir(resolve(dataRoot, 'builds', noteId)).catch(() => [] as string[])).map(safeSegment));
  for (const entry of await readdir(root).catch(() => [] as string[]))
    if (entry !== safeSegment(current) && !builds.has(entry)) await rm(resolve(root, entry), { recursive: true, force: true }).catch(() => {});
}

export interface LiveCompactCaptureCapabilities {
  readonly core: Pick<import('../core/store').CoreStore, 'getNote' | 'getLayout'>;
  readonly dataRoot: string;
  readonly resources: import('../resources/registry').ResourceRegistry;
  readonly workspaceRoot: string;
  readonly requireEngine?: () => import('../application/contracts').CodeEngine;
}

export interface CapturedCompactPicture {
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
  readonly capturedAt: number;
}

export const IOS_WIDGET_SMALL = { width: 220, height: 220 } as const;
export const IOS_WIDGET_MEDIUM = { width: 450, height: 210 } as const;

const WIDGET_FULL_BLEED_INIT_SCRIPT = `(() => {
  const apply = () => {
    if (document.getElementById('__worka-ios-widget-surface')) return;
    const style = document.createElement('style');
    style.id = '__worka-ios-widget-surface';
    style.textContent = \`
      html, body, #root {
        margin: 0 !important;
        padding: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        min-height: 100vh !important;
        overflow: hidden !important;
        background: var(--card, transparent) !important;
      }
      #root > * {
        width: 100% !important;
        height: 100% !important;
        min-height: 100% !important;
        max-height: 100% !important;
        margin: 0 !important;
        border-radius: 0 !important;
        border: 0 !important;
        box-shadow: none !important;
        box-sizing: border-box !important;
      }
    \`;
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
})();`;

export interface LiveCompactCaptureResult {
  readonly light?: CapturedCompactPicture;
  readonly dark?: CapturedCompactPicture;
  readonly smallLight?: CapturedCompactPicture;
  readonly smallDark?: CapturedCompactPicture;
}

/** Read-only live compact capture for active views (e.g. iOS widgets when data advances without an open browser). */
export async function captureLiveCompactPictures(
  app: LiveCompactCaptureCapabilities,
  host: CompactCheckHost,
  noteId: string,
  signal?: AbortSignal,
): Promise<LiveCompactCaptureResult | undefined> {
  signal?.throwIfAborted();
  const noteRow = await app.core.getNote(noteId);
  const note = noteRow?.value;
  if (!note || note.archived || !note.codeVersion || !note.viewEntry) return undefined;
  const origin = host.viewOrigin();
  const catalog = host.themes();
  if (!origin || !catalog?.themes.length) return undefined;
  const paletteSource = { id: noteId, paletteId: note.paletteId, color: note.color };
  const lightTheme = noteTheme(resolveTheme(catalog.themes, 'system', false), paletteSource);
  const darkTheme = noteTheme(resolveTheme(catalog.themes, 'system', true), paletteSource);
  const launch = host.launch ?? launchChrome;
  const timeoutMs = host.timeoutMs ?? 12_000;
  const deadline = Date.now() + timeoutMs;

  const bridge = async (method: string, params: unknown): Promise<CheckBridgeReply> => {
    const record = params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
    if (method === 'ui.setCompactSurface' || method === 'ui.draftClear' || method === 'resources.retain' || method === 'resources.release' || method === 'resources.unsubscribe') {
      return { result: { accepted: true } };
    }
    if (method === 'activity.get') return { result: {} };
    if (method === 'ui.viewStateGet' || method === 'ui.draftRecover') return { result: null };
    if (method === 'ui.viewStateSet') return { result: { accepted: false } };
    if (method === 'ui.resolvePreviewUrl') return { result: typeof record.url === 'string' ? record.url : '' };
    if (method === 'resources.read' || method === 'resources.revalidate' || method === 'resources.subscribe') {
      const snapshot = await app.resources.read(widgetResource(noteId, note.stateRef, record.resource), { workspace: app.workspaceRoot, access: 'user' }, signal, method === 'resources.revalidate');
      if (method !== 'resources.subscribe') return { result: snapshot as unknown as JsonValue };
      return { result: { accepted: true }, events: [{ subscriptionId: String(record.subscriptionId ?? ''), snapshot }] };
    }
    if ((method === 'store.read' || method === 'notes.lookup' || method === 'notes.read') && app.requireEngine) {
      return { result: await app.requireEngine().runtime(noteId, method, record, { kind: 'user' }) as JsonValue };
    }
    throw new Error('界面检查只读，不执行写入、动作或界面跳转');
  };

  const tempDir = resolve(app.dataRoot, 'checks', '_widget_tmp', `${safeSegment(noteId)}-${randomUUID()}`);
  let browser: CheckBrowser | undefined;
  let closing: Promise<void> | undefined;
  const close = () => { if (browser) closing ??= browser.close().catch(() => {}); };
  const onAbort = () => close();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    browser = await launch();
    signal?.throwIfAborted();
    await mkdir(tempDir, { recursive: true });
    const viewUrl = `${origin}/workbench/notes/${encodeURIComponent(noteId)}/view/index.html`;
    const init = {
      noteId,
      mode: 'compact' as const,
      metadata: { name: note.name, ...(note.icon ? { icon: note.icon } : {}) },
      stateRef: note.stateRef,
      ...(note.presentationLocale ? { locale: note.presentationLocale } : {}),
    };
    const renderVariant = async (
      key: string,
      scheme: 'light' | 'dark',
      theme: Theme,
      size: { readonly width: number; readonly height: number },
    ): Promise<CapturedCompactPicture | undefined> => {
      const remaining = Math.max(1000, deadline - Date.now());
      const page = await browser!.newPage({ viewport: { width: size.width, height: size.height }, colorScheme: scheme, hasTouch: true, deviceScaleFactor: 2 });
      const token = randomUUID();
      await page.exposeBinding('__workaCompactCheck', (_source, method, params) => bridge(method, params));
      await page.addInitScript({ content: parentScript(token, theme, init) });
      await page.addInitScript({ content: WIDGET_FULL_BLEED_INIT_SCRIPT });
      const url = new URL(viewUrl);
      url.searchParams.set('mode', 'compact');
      url.searchParams.set('v', note.codeVersion!);
      url.searchParams.set('token', token);
      url.searchParams.set('frontendGeneration', token);
      await page.goto(url.href, { waitUntil: 'load', timeout: remaining });
      const measured = await page.evaluate(settleAndMeasure, { quietMs: QUIET_MS, tapTarget: TAP_TARGET, smallText: SMALL_TEXT, touch: true });
      if (measured.blank || measured.fault) return undefined;
      const outPath = resolve(tempDir, `${key}.png`);
      const raw = await page.screenshot({ path: outPath, clip: { x: 0, y: 0, width: size.width, height: size.height } });
      const rawBytes = Buffer.isBuffer(raw) ? raw : await readFile(outPath).catch(() => undefined);
      if (!rawBytes) return undefined;
      const bytes = await boundedPreviewPng(rawBytes);
      return { bytes, width: size.width, height: size.height, capturedAt: Date.now() };
    };
    const [light, dark, smallLight, smallDark] = await Promise.all([
      renderVariant('medium-light', 'light', lightTheme, IOS_WIDGET_MEDIUM).catch(() => undefined),
      renderVariant('medium-dark', 'dark', darkTheme, IOS_WIDGET_MEDIUM).catch(() => undefined),
      renderVariant('small-light', 'light', lightTheme, IOS_WIDGET_SMALL).catch(() => undefined),
      renderVariant('small-dark', 'dark', darkTheme, IOS_WIDGET_SMALL).catch(() => undefined),
    ]);
    if (!light && !dark && !smallLight && !smallDark) return undefined;
    return {
      ...(light ? { light } : {}),
      ...(dark ? { dark } : {}),
      ...(smallLight ? { smallLight } : {}),
      ...(smallDark ? { smallDark } : {}),
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    close();
    await closing;
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function positive(value: unknown, fallback: number) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback; }
function safeSegment(value: string) { return value.replace(/[^\w.-]/g, '_'); }
function firstLine(error: unknown) { return (error instanceof Error ? error.message : String(error)).split('\n').find(line => line.trim())?.trim() ?? '未知错误'; }
function missingChrome(error: unknown) { return /is not found|Executable doesn't exist|not installed|ENOENT/i.test(error instanceof Error ? error.message : String(error)); }
