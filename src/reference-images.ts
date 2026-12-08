import { HttpError } from './http/status-error';
import { CloudControlError } from './cloud-control';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import type { CoreStore } from './core/store';
import type { ConversationReferenceOwner, ConversationReferenceScreenshot } from './conversation-reference-contract';
import { canonicalJson } from './canonical-json';

type RecordValue = { owner: ConversationReferenceOwner; referenceId: string; image: ConversationReferenceScreenshot };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const MAX_BYTES = 4 * 1024 * 1024;

/** Immutable reference-only assets. Legacy comment retirement never traverses this directory. */
export class ReferenceImages {
  private closed = false;
  private paused = false;
  private readonly uploads = new Set<Promise<ConversationReferenceScreenshot>>();
  constructor(private readonly core: Pick<CoreStore, 'getSession' | 'readRecord' | 'updateRecord'>, private readonly directory: string) {}
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  isIdle(): boolean { return this.uploads.size === 0; }
  async close() { this.closed = true; await Promise.allSettled([...this.uploads]); }
  private path(assetId: string) {
    if (!/^reference-image:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(assetId)) throw new HttpError(400, '引用截图 ID 无效');
    return resolve(this.directory, `${assetId.slice('reference-image:'.length)}.png`);
  }
  private async authorize(owner: ConversationReferenceOwner) {
    const session = await this.core.getSession(owner.sessionId);
    if (!session || session.value.desktopId !== owner.desktopId || session.value.scope === 'workspace') throw new HttpError(403, '截图会话归属无效');
  }
  upload(owner: ConversationReferenceOwner, referenceId: string, assetId: string, capturedAt: number, data: Uint8Array): Promise<ConversationReferenceScreenshot> {
    if (this.closed) return Promise.reject(new HttpError(503, '截图存储正在关闭'));
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    const pending = this.uploadImage(owner, referenceId, assetId, capturedAt, data);
    this.uploads.add(pending);
    void pending.finally(() => this.uploads.delete(pending)).catch(() => undefined);
    return pending;
  }
  private async uploadImage(owner: ConversationReferenceOwner, referenceId: string, assetId: string, capturedAt: number, data: Uint8Array): Promise<ConversationReferenceScreenshot> {
    const path = this.path(assetId);
    if (!referenceId.trim() || referenceId.length > 200 || !Number.isFinite(capturedAt) || capturedAt < 0) throw new HttpError(400, '引用截图来源无效');
    if (!data.byteLength || data.byteLength > MAX_BYTES) throw new HttpError(400, '引用截图须在 4 MiB 以内');
    const bytes = Uint8Array.from(data);
    const destination = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    await this.authorize(destination);
    const raster = sharp(bytes, { limitInputPixels: 8 * 1024 * 1024 });
    const invalidImage = () => { throw new HttpError(400, '引用截图必须是有效的单帧 PNG 或 JPEG'); };
    const info = await raster.metadata().catch(invalidImage);
    if (!['png', 'jpeg'].includes(info.format ?? '') || (info.pages ?? 1) !== 1 || !info.width || !info.height || info.width > 4096 || info.height > 4096) return invalidImage();
    await raster.raw().toBuffer().catch(invalidImage);
    const image: ConversationReferenceScreenshot = { assetId, sha256: digest(bytes), mediaType: info.format === 'jpeg' ? 'image/jpeg' : 'image/png', width: info.width, height: info.height, capturedAt };
    const value: RecordValue = { owner: destination, referenceId, image };
    await this.core.updateRecord<RecordValue>('records', assetId, async existing => {
      if (existing && canonicalJson(existing) !== canonicalJson(value)) throw new HttpError(409, '截图 ID 已用于其他引用或图像');
      if (existing) {
        try { if (digest(await readFile(path)) === image.sha256) return existing; } catch {}
      }
      await mkdir(this.directory, { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
      finally { await rm(temporary, { force: true }); }
      return value;
    });
    return image;
  }
  async read(owner: ConversationReferenceOwner, referenceId: string, assetId: string) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    const path = this.path(assetId);
    await this.authorize(owner);
    const value = (await this.core.readRecord<RecordValue>('records', assetId))?.value;
    if (!value || value.referenceId !== referenceId || value.owner.desktopId !== owner.desktopId || value.owner.sessionId !== owner.sessionId) throw new HttpError(404, '引用截图不存在或不属于本次引用');
    const bytes = await readFile(path);
    if (bytes.byteLength > MAX_BYTES || digest(bytes) !== value.image.sha256) throw new Error('引用截图内容已改变');
    return { image: value.image, bytes };
  }
  async metadata(owner: ConversationReferenceOwner, referenceId: string, assetId: string) {
    return (await this.read(owner, referenceId, assetId)).image;
  }
}
