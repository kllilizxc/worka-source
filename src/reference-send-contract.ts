import type { ConversationReferenceOwner, ReferenceDelivery } from './conversation-reference-contract';

export type PendingReference = { referenceId: string; revision: number; body: string; locked: boolean; noteIds: string[] };
export type ReferenceSendRequest = ConversationReferenceOwner & {
  locale?: string; requestId: string; text: string; references: { referenceId: string; revision: number }[];
  delivery: ReferenceDelivery; noteIds: string[];
  nextStep?: import('./next-step-contract').ComposerNextStep;
  replyPreview?: string;
};
export type ReferenceSendResult = { state: 'accepted' | 'failed' | 'unknown'; message?: string };

/** What the composer shows for one pending reference; the bodies stay with the Workbench. */
export type ReferenceChipView = { referenceId: string; revision: number; title: string; icon?: import('@dsh-workbench/runtime/internal').NoteIcon; commented: boolean; locked: boolean };
export function parseReferenceChips(value: unknown): ReferenceChipView[] | undefined {
  if (!Array.isArray(value) || value.length > 128) return undefined;
  const chips: ReferenceChipView[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const row = item as Record<string, unknown>;
    if (typeof row.referenceId !== 'string' || !Number.isInteger(row.revision) || typeof row.title !== 'string' || row.title.length > 200
      || typeof row.commented !== 'boolean' || typeof row.locked !== 'boolean') return undefined;
    if (row.icon !== undefined && (!row.icon || typeof row.icon !== 'object' || typeof (row.icon as { type?: unknown }).type !== 'string')) return undefined;
    chips.push({ referenceId: row.referenceId, revision: row.revision as number, title: row.title, ...(row.icon ? { icon: row.icon as ReferenceChipView['icon'] } : {}), commented: row.commented, locked: row.locked });
  }
  return chips;
}
