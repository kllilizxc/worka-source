import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';

const METHODS = new Set(['code.save', 'code.activate', 'note.preview', 'skill.instantiate']);
const VIEWS = ['compact', 'compact-dark', 'expanded', 'expanded-phone'] as const;
const MAX_BYTES = 150 * 1024;
type Scenario = 'preview' | 'live';
type Actual = { status: 'verified' | 'issues' | 'unverified'; reason?: string };
type Image = { data: Uint8Array; mediaType: 'image/png'; name: string };
type ImageBatch = { scenario: Scenario; images: Image[]; revision: string };
export type CanReadNote = (noteId: string) => Promise<boolean>;
function record(value: unknown): value is Record<string, any> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function inside(root: string, path: string) { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep); }
function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  // File-system errors can include the absolute path of a private live screenshot.
  return /\b(?:ENOENT|EACCES|EPERM|ENOTDIR)\b/.test(message) ? 'Screenshot file unavailable' : message;
}
function unverified(reason: string): Actual { return { status: 'unverified', reason }; }

/** The tool result is not an authenticated filesystem browser. Image refs carry pixels; check paths do not leave the host. */
function safeCheck(check: Record<string, any>, activation: boolean, actual?: Actual): Record<string, any> {
  const output = { ...check };
  delete output.screenshots; // These are always live at the top level.
  if (record(check.scenarios)) {
    output.scenarios = { ...check.scenarios };
    if (record(check.scenarios.live)) {
      const { screenshots: _private, ...live } = check.scenarios.live;
      output.scenarios.live = live;
    }
  }
  if (activation && actual) {
    output.actual = actual;
    if (actual.status === 'unverified') {
      output.status = 'unchecked';
      output.reason = actual.reason;
      // A failed read authorization must not disclose live-derived diagnostics either.
      if (actual.reason === '便笺不属于当前桌面') {
        output.scenarios = record(check.scenarios)
          ? { ...output.scenarios, live: { status: 'unchecked', reason: actual.reason } } : undefined;
        if (record(check.scenarios?.preview)) {
          output.design = check.scenarios.preview.design;
          output.issues = check.scenarios.preview.issues;
        } else { delete output.design; delete output.issues; }
        delete output.overflow;
      }
    }
  } else delete output.actual; // Draft previews are not post-activation verification.
  return output;
}

/**
 * Native images are saved only after checking their version and canonical path.
 * Synthetic fixture images can always be reviewed; live images additionally
 * require the native caller's existing note.query read-control decision.
 */
export class ToolPreviewImages {
  private readonly sent = new Map<string, string>();
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(private readonly dataRoot: string, private readonly attachments: Pick<AttachmentStore, 'saveImages'>) {}

  async attach(method: string, input: Record<string, unknown>, value: unknown, sessionId?: string, canRead?: CanReadNote): Promise<unknown> {
    if (!METHODS.has(method) || !sessionId || !record(value) || value.ok === false) return value;
    const data = record(value.data) ? value.data : value;
    let noteId: unknown = input.noteId;
    const activation = method === 'code.activate' || method === 'skill.instantiate';
    let activatedVersion: unknown = method === 'code.activate' ? (data.version ?? data.candidateVersion) : undefined;
    if (method === 'skill.instantiate') {
      if (!record(data.note) || !record(data.activation) || data.activation.ok !== true) return value;
      noteId = data.note.id;
      activatedVersion = data.activation.version;
    }
    if (typeof noteId !== 'string' || !noteId) return value;
    const targetNoteId = noteId;
    const key = sessionId + '\0' + targetNoteId;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => this.collect(method, targetNoteId, value, key, activation, activatedVersion, canRead));
    this.pending.set(key, job);
    try { return await job; } finally { if (this.pending.get(key) === job) this.pending.delete(key); }
  }

  private async readScenario(noteId: string, version: string, scenario: Scenario, screenshots: Record<string, any>): Promise<ImageBatch> {
    const buildRoot = resolve(this.dataRoot, 'builds');
    if (!/^[\w.-]+$/.test(noteId) || noteId === '.' || noteId === '..'
      || !/^[\w.-]+$/.test(version) || version === '.' || version === '..'
      || !inside(buildRoot, resolve(buildRoot, noteId, version))) throw Error('Invalid preview build path');
    const canonicalRoot = await realpath(this.dataRoot);
    const expected = resolve(canonicalRoot, 'checks', noteId, version, scenario);
    const directory = await realpath(expected);
    // A symlink within checks may lead into another version, note, or private state.
    if (directory !== expected) throw Error('Preview check directory does not match its expected path');
    const images: Image[] = [];
    const hash = createHash('sha256');
    for (const view of VIEWS) {
      const path = screenshots[view];
      if (typeof path !== 'string') continue;
      const canonical = await realpath(path);
      if (!inside(directory, canonical)) throw Error('Preview screenshot is outside its check directory');
      const bytes = await readFile(canonical);
      if (bytes.byteLength > MAX_BYTES) throw Error('Preview image exceeds 150 KiB');
      hash.update(view + '\0' + bytes.byteLength + '\0').update(bytes);
      images.push({ data: bytes, mediaType: 'image/png', name: (scenario === 'preview' ? 'sample-' : 'actual-') + view + '.png' });
    }
    return { scenario, images, revision: hash.digest('hex') };
  }

  private async collect(method: string, noteId: string, value: Record<string, any>, key: string,
    activation: boolean, activatedVersion: unknown, canRead?: CanReadNote): Promise<unknown> {
    const data = record(value.data) ? value.data : value;
    const check = record(data.check) ? data.check : data;
    const preview = record(check.scenarios?.preview) ? check.scenarios.preview : undefined;
    const live = record(check.scenarios?.live) ? check.scenarios.live : undefined;
    const batches: ImageBatch[] = [];
    let previewImageError: string | undefined;
    let actualImageError: string | undefined;
    let actual: Actual | undefined;
    // One selected version for sample and actual images. Never mix two builds in a single result.
    const checkVersion = typeof check.version === 'string' && check.version ? check.version : undefined;
    const returnedVersion = activation ? activatedVersion
      : typeof data.candidateVersion === 'string' ? data.candidateVersion : data.version;
    const version = activation ? (typeof returnedVersion === 'string' && returnedVersion ? returnedVersion : undefined)
      : checkVersion ?? (typeof returnedVersion === 'string' ? returnedVersion : undefined);
    const mismatch = !!(checkVersion && typeof returnedVersion === 'string' && checkVersion !== returnedVersion);
    if (preview && record(preview.screenshots) && version) {
      if (mismatch) previewImageError = '界面检查版本与候选版本不一致';
      else if (!activation || checkVersion === version) {
        try { batches.push(await this.readScenario(noteId, version, 'preview', preview.screenshots)); }
        catch (error) { previewImageError = errorText(error); }
      }
    }

    if (activation) {
      if (!record(data.check) || !checkVersion || !live) {
        actual = unverified('未执行真实便笺界面检查');
      } else if (!version) {
        actual = unverified('激活结果缺少版本标识');
      } else if (mismatch) {
        actual = unverified('激活版本与界面检查版本不一致');
      } else if (live.status === 'unchecked' || check.actual?.status === 'unverified'
        || !record(live.screenshots) || typeof live.screenshots.compact !== 'string') {
        actual = unverified(check.actual?.reason ?? live.reason ?? '没有真实便笺的 compact 截图');
      } else {
        try {
          if (!canRead || !await canRead(noteId)) actual = unverified('便笺不属于当前桌面');
          else {
            const batch = await this.readScenario(noteId, version, 'live', live.screenshots);
            if (!batch.images.some(image => image.name === 'actual-compact.png')) actual = unverified('没有真实便笺的 compact 截图');
            else {
              batches.push(batch);
              actual = {
                status: live.status === 'issues' || check.actual?.status === 'issues' ? 'issues' : 'verified',
                ...(typeof check.actual?.reason === 'string' ? { reason: check.actual.reason } : {}),
              };
            }
          }
        } catch (error) {
          actualImageError = errorText(error);
          actual = unverified('真实便笺截图无法安全读取或附加：' + actualImageError);
        }
      }
    }

    const changed = batches.filter(batch => batch.images.length && this.sent.get(key + '\0' + batch.scenario) !== batch.revision);
    let refs: readonly ImageAttachmentRef[] | undefined;
    if (changed.length) {
      try {
        refs = await this.attachments.saveImages(changed.flatMap(batch => batch.images));
        for (const batch of changed) {
          const name = key + '\0' + batch.scenario;
          this.sent.delete(name);
          this.sent.set(name, batch.revision);
        }
        // Bound session metadata, without retaining image bytes or note contents.
        while (this.sent.size > 2048) this.sent.delete(this.sent.keys().next().value!);
      } catch (error) {
        const message = errorText(error);
        if (changed.some(batch => batch.scenario === 'preview')) previewImageError = message;
        if (changed.some(batch => batch.scenario === 'live')) {
          actualImageError = message;
          actual = unverified('真实便笺截图保存失败：' + message);
        }
      }
    }
    const redaction = Object.hasOwn(check, 'screenshots') || Object.hasOwn(check, 'actual')
      || (live && Object.hasOwn(live, 'screenshots'));
    if (!redaction && !actual && !previewImageError && !actualImageError && !refs?.length) return value;
    const resultData = { ...data };
    const sanitized = safeCheck(check, activation, actual);
    if (record(data.check)) resultData.check = sanitized;
    else {
      Object.assign(resultData, sanitized);
      delete resultData.screenshots;
    }
    if (actual?.reason === '便笺不属于当前桌面' && Object.hasOwn(resultData, 'design')) {
      if (record(check.scenarios?.preview)) resultData.design = check.scenarios.preview.design;
      else delete resultData.design;
    }
    if (!activation) delete resultData.actual;
    const output: Record<string, any> = record(value.data)
      ? { ...value, data: resultData } : { ...resultData };
    if (!activation) delete output.actual;
    if (activation && actual) {
      output.actual = actual;
      // Actual verification has no preliminary hint: this is the only stage
      // that reports it, after authorization and image attachment complete.
      const hints = Array.isArray(output.hints)
        ? output.hints.filter((item: unknown): item is string => typeof item === 'string') : [];
      output.hints = [...hints, actual.status === 'unverified'
        ? `视觉核验：真实便笺未完成视觉检查：${actual.reason ?? '缺少真实截图'}。不能使用样例截图代替真实截图。`
        : actual.status === 'issues'
          ? '视觉核验：已检查真实便笺，但发现界面问题；请先检查结果。'
          : actual.reason
            ? `视觉核验：已检查激活便笺（${actual.reason}），未渲染真实业务记录。`
            : '视觉核验：已检查激活便笺真实画面。'];
    }
    if (refs?.length) output.previewImages = refs;
    if (previewImageError) output.previewImageError = previewImageError;
    if (actualImageError) output.actualImageError = actualImageError;
    return output;
  }
}
