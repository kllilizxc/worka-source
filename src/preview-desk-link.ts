import type { CoreStore } from './core/store';

export interface DesktopPreviewCandidate {
  previewNoteId: string;
  key: string;
  title: string;
  featureId?: string;
  originNoteId?: string;
  delegationId?: string;
  running: boolean;
  phase: string;
  rawUrls: string[];
  deepLink: string;
}

export function previewDeskHref(previewNoteId: string, candidateKey: string, surface?: string): string {
  const base = `/notes/${encodeURIComponent(previewNoteId)}/candidates/${encodeURIComponent(candidateKey)}`;
  return surface ? `${base}?surface=${encodeURIComponent(surface)}` : base;
}

type Row = Record<string, unknown>;
const asRow = (v: unknown): Row | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : undefined);
const asString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function isPreviewDeskNote(note: Record<string, unknown>): boolean {
  const skills = Array.isArray(note.skills) ? note.skills : [];
  if (skills.some(s => s === 'preview-desk' || s === 'worka-candidate-preview' || s === 'candidate-preview')) {
    return true;
  }
  const officialKey = asString(asRow(note.officialTemplate)?.key);
  if (officialKey === 'candidates') return true;
  const dataVersion = asString(asRow(asRow(note.capabilityContract)?.update)?.dataVersion);
  if (dataVersion?.startsWith('candidate-preview@') || dataVersion?.startsWith('preview-desk@')) return true;
  const pubSourcePath = asString(asRow(asRow(note.publicationDefinition)?.source)?.path);
  return pubSourcePath === 'candidate-preview';
}

export async function resolveDesktopPreviewCandidates(
  core: Pick<CoreStore, 'listNotes' | 'scanRecords'>,
  desktopId?: string,
): Promise<{ previewNoteId?: string; candidates: DesktopPreviewCandidate[] }> {
  const notes = (await core.listNotes(desktopId ? { desktopId } : undefined)).filter(n => !n.value.archived);
  const previewNote = notes.find(n => isPreviewDeskNote(n.value as unknown as Record<string, unknown>));
  if (!previewNote) return { candidates: [] };
  const previewNoteId = previewNote.key;
  const candidates: DesktopPreviewCandidate[] = [];
  const seenKeys = new Set<string>();
  const addCandidateRow = (rawEntry: Row | undefined) => {
    const val = asRow(rawEntry?.value) ?? asRow(rawEntry);
    const key = asString(val?.key) ?? asString(rawEntry?.id);
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    const title = asString(val?.title) ?? key;
    const featureId = asString(val?.featureId);
    const originNoteId = asString(val?.originNoteId);
    const delegationId = asString(val?.delegationId);
    const statusMap = asRow(val?.status) ?? {};
    const surfaces = Array.isArray(val?.surfaces) ? val.surfaces : [];
    const rawUrls = new Set<string>();
    for (const s of surfaces) {
      const u = asString(asRow(s)?.url);
      if (u) rawUrls.add(u.endsWith('/') ? u.slice(0, -1) : u);
    }
    let running = false;
    let phase = 'stopped';
    for (const st of Object.values(statusMap)) {
      const stRow = asRow(st);
      const p = asString(stRow?.phase);
      const u = asString(stRow?.url);
      if (u) rawUrls.add(u.endsWith('/') ? u.slice(0, -1) : u);
      if (p === 'ready') {
        running = true;
        phase = 'ready';
      } else if (!running && p) {
        phase = p;
      }
    }
    candidates.push({
      previewNoteId,
      key,
      title,
      ...(featureId ? { featureId } : {}),
      ...(originNoteId ? { originNoteId } : {}),
      ...(delegationId ? { delegationId } : {}),
      running,
      phase,
      rawUrls: [...rawUrls],
      deepLink: previewDeskHref(previewNoteId, key),
    });
  };
  const prefix = `${previewNoteId}/$documents/candidates/r/`;
  for await (const entry of core.scanRecords<Row>('note_db', { prefix })) {
    addCandidateRow(entry.value);
  }
  const recordPrefix = `home:preview:candidate:${previewNoteId}:`;
  for await (const entry of core.scanRecords<Row>('records', { prefix: recordPrefix })) {
    addCandidateRow(entry.value);
  }
  return { previewNoteId, candidates };
}
