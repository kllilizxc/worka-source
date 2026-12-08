import { createHash } from 'node:crypto';
import { HttpError } from '../http/status-error';
import { forkMascotPack, installMascotPack, previewMascotPack, listMascotPacks, removeMascotPack } from '../mascot-packs';
import type { DispatchHandlers } from './types';

export const mascotHandlers = {
  'mascot.packs.list': ({ service }) => listMascotPacks(service.dataRoot),
  'mascot.packs.install': ({ service, input }) => installMascotPack(service.dataRoot, { manifest: input.manifest, source: input.source }),
  'mascot.packs.fork': ({ service, input }) => forkMascotPack(service.dataRoot, input),
  'mascot.packs.remove': ({ service, input }) => removeMascotPack(service.dataRoot, input.id),
  'mascot.packs.preview': async ({ service, input, signal }) => {
    const pack = await service.market.fetchMascotPack(input.source, input.path, signal);
    return previewMascotPack(service.dataRoot, { manifest: pack.manifest, source: pack.source, origin: pack.provenance });
  },
  'mascot.packs.installFromMarket': async ({ service, input, signal }) => {
    const pack = await service.market.fetchMascotPack(input.source, input.path, signal);
    const hash = createHash('sha256').update(pack.source).digest('hex').slice(0, 20);
    if ((input.expectedCommit && pack.provenance.commit !== input.expectedCommit.toLowerCase()) || (input.expectedHash && hash !== input.expectedHash)) {
      throw new HttpError(409, '远端形象版本已变化，请重新预览确认后再安装', 'publication-conflict');
    }
    return installMascotPack(service.dataRoot, { manifest: pack.manifest, source: pack.source, origin: pack.provenance });
  },
} satisfies DispatchHandlers;
