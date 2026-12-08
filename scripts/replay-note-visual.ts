import { copyFile, mkdir, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { AuthoringOperation } from '../src/replay-authoring-checks';

export const visualCriteria = ['compact-answer', 'hierarchy', 'light-dark-legibility', 'shared-components', 'no-clipping', 'empty-state'] as const;
export type VisualCriterion = typeof visualCriteria[number];
export interface VisualRubric { criteria: Record<VisualCriterion, string>; scale: { '0': string; '1': string; '2': string } }
export interface VisualOperation {
  method: 'code.save' | 'code.activate';
  version?: string;
  imageAttachments: number;
  designStatus?: string;
  designIssueCodes: string[];
  acknowledge?: string;
  failed: boolean;
}
export interface VisualEvidence {
  scoring: 'manual-pending';
  runtime?: import('./replay-note-facts').ReplayNoteFacts;
  codeSaveCalls: number;
  outputTokens?: number;
  activations: { attempted: number; succeeded: number; acknowledged: number; uncheckedAcknowledged: number };
  notes: { noteId: string; candidateVersion?: string; activeVersion?: string; scenario?: 'preview' | 'live'; screenshots: Record<string, string>; operations: VisualOperation[]; imagesBeforeActivation: boolean; templateImagesAfterInstall: boolean; templateInstallations: { version?: string; checkVersion?: string; imageAttachments: number; designStatus?: string; failed: boolean }[] }[];
  missing: string[];
}
export function validateVisualSample(sample: { runId: string; desk?: string; noteId?: unknown; note?: unknown; desktopId?: unknown; visual?: VisualRubric }) {
  if (sample.desk !== 'blank' || sample.noteId !== undefined || sample.note !== undefined || sample.desktopId !== undefined)
    throw new Error(`Visual sample ${sample.runId} requires an independent blank desktop`);
  const rubric = sample.visual;
  if (!rubric || visualCriteria.some(key => typeof rubric.criteria?.[key] !== 'string' || !rubric.criteria[key].trim())
      || ['0','1','2'].some(key => typeof rubric.scale?.[key as '0'] !== 'string' || !rubric.scale[key as '0'].trim()))
    throw new Error(`Visual sample ${sample.runId} requires all six criteria and the 0–2 manual scale`);
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const segment = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9._-]+$/.test(value) && value !== '.' && value !== '..';
const contained = (root: string, path: string) => path.startsWith(root + sep);

/** Copy only check images belonging to the measured notes from this disposable root.
 * Never use author-controlled result paths, and never follow symlinks outside checks. */
export async function collectVisualEvidence(input: {
  dataRoot: string; out: string; sampleIndex: number; operations: readonly AuthoringOperation[];
  notes: readonly { id: string; codeVersion?: string; candidateVersion?: string }[]; outputTokens?: number;
}): Promise<VisualEvidence> {
  const evidence: VisualEvidence = { scoring: 'manual-pending', codeSaveCalls: input.operations.filter(op => op.method === 'code.save').length,
    ...(Number.isSafeInteger(input.outputTokens) && input.outputTokens! >= 0 ? { outputTokens: input.outputTokens } : {}), activations: { attempted: 0, succeeded: 0, acknowledged: 0, uncheckedAcknowledged: 0 }, notes: [], missing: [] };
  if (evidence.outputTokens === undefined) evidence.missing.push('model output tokens');
  for (const note of input.notes) {
    const saves = input.operations.filter(op => op.method === 'code.save' && op.input.noteId === note.id && !op.error && object(op.result) && op.result.ok !== false);
    const last = saves.at(-1)?.result;
    const candidateVersion = segment(note.candidateVersion) ? note.candidateVersion : object(last) && segment(last.candidateVersion ?? last.version) ? String(last.candidateVersion ?? last.version) : undefined;
    const activeVersion = segment(note.codeVersion) ? note.codeVersion : undefined;
    const operations: VisualOperation[] = input.operations.filter(op => op.input.noteId === note.id && ['code.save','code.activate'].includes(op.method)).map(op => {
      const result=object(op.result)?op.result:{};
      const check=object(result.check)?result.check:result;
      const design=object(check.design)?check.design:{};
      return {method:op.method as VisualOperation['method'],
        ...(segment(result.candidateVersion ?? result.version) ? {version:String(result.candidateVersion ?? result.version)} : {}),
        imageAttachments:Number.isSafeInteger(result.previewImageCount) && Number(result.previewImageCount)>0 ? Number(result.previewImageCount) : 0,
        ...(typeof design.status==='string'?{designStatus:design.status}:{}),
        designIssueCodes: Array.isArray(design.issues) ? [...new Set(design.issues.filter(object).map(issue => issue.code).filter((code): code is string => typeof code === 'string'))] : [],
        ...(typeof result.acknowledge==='string'?{acknowledge:result.acknowledge}:{}),
        failed:op.error!==undefined || result.ok===false || result.accepted===false
          || op.method === 'code.activate' && result.accepted !== true && !segment(result.version)};
    });
    for (const operation of operations) {
      if (operation.method !== 'code.activate') continue;
      evidence.activations.attempted++;
      if (operation.failed) continue;
      evidence.activations.succeeded++;
      if (!operation.acknowledge?.trim()) continue;
      evidence.activations.acknowledged++;
      if (operation.designIssueCodes.includes('unchecked')) evidence.activations.uncheckedAcknowledged++;
    }
    const activation=operations.findLastIndex(op=>op.method==='code.activate' && !op.failed && op.version===activeVersion);
    const imagesBeforeActivation=activation>=0 && operations.slice(0,activation).some(op=>op.method==='code.save' && !op.failed && op.imageAttachments>0);
    // Template installation is atomic and has no separate code.activate call.
    // Record delivered images separately; neither field proves visual review or a final reply.
    const templateInstallations = input.operations.filter(op => op.method === 'skill.instantiate' && object(op.result)
      && object(op.result.note) && op.result.note.id === note.id).map(op => {
      const result = op.result as Record<string, unknown>;
      const activation = object(result.activation) ? result.activation : {};
      const check = object(result.check) ? result.check : {};
      const design = object(check.design) ? check.design : {};
      return {
        ...(segment(activation.version) ? { version: activation.version } : {}),
        ...(segment(check.version) ? { checkVersion: check.version } : {}),
        imageAttachments: Number.isSafeInteger(result.previewImageCount) && Number(result.previewImageCount) > 0 ? Number(result.previewImageCount) : 0,
        ...(typeof design.status === 'string' ? { designStatus: design.status } : {}),
        failed: op.error !== undefined || result.ok === false || activation.ok !== true,
      };
    });
    const templateImagesAfterInstall = templateInstallations.some(op => !op.failed && op.version === activeVersion
      && op.checkVersion === activeVersion && op.imageAttachments > 0);
    const row: VisualEvidence['notes'][number] = { noteId: note.id, candidateVersion, activeVersion, screenshots: {}, operations, imagesBeforeActivation, templateInstallations, templateImagesAfterInstall };
    evidence.notes.push(row);
    const version = candidateVersion ?? activeVersion;
    if (!segment(note.id) || !version) { evidence.missing.push(`candidate/active version: ${note.id}`); continue; }
    const root = resolve(input.dataRoot, 'checks');
    const versionRoot = join(root, note.id, version);
    try {
      const actualRoot = await realpath(root);
      const actualVersion = await realpath(versionRoot);
      if (!contained(actualRoot, actualVersion)) throw new Error('check directory escapes disposable root');
      const dirs = await readdir(versionRoot, { withFileTypes: true });
      const scenario = dirs.some(e => e.name === 'preview' && e.isDirectory()) ? 'preview' : 'live';
      row.scenario = scenario;
      const source = scenario === 'preview' || dirs.some(e => e.name === 'live' && e.isDirectory()) ? join(versionRoot, scenario) : versionRoot;
      const images = (await readdir(source, { withFileTypes: true })).filter(e => e.isFile() && /\.png$/i.test(e.name));
      for (const image of images) {
        const file = await realpath(join(source, image.name));
        if (!contained(actualVersion, file)) throw new Error('screenshot escapes version directory');
        const destination = join(input.out, 'visual', String(input.sampleIndex), note.id, version, scenario, image.name);
        await mkdir(resolve(destination, '..'), { recursive: true });
        await copyFile(file, destination);
        row.screenshots[image.name.replace(/\.png$/i, '')] = relative(input.out, destination).split(sep).join('/');
      }
      if (!images.length) evidence.missing.push(`screenshots: ${note.id}/${version}`);
    } catch (error) {
      evidence.missing.push(`screenshots: ${note.id}/${version}: ${error instanceof Error && 'code' in error ? String(error.code) : 'unavailable or unsafe check directory'}`);
    }
  }
  if (!evidence.notes.length) evidence.missing.push('created note');
  return evidence;
}
