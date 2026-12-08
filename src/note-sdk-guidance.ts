import { NOTE_CAPABILITY_ABI } from '@dsh-workbench/runtime/internal';
import { NOTE_AUTHORING_CONTRACT } from './agent-policy';

type Publication = { codeVersion?: string | null; capabilityContract?: unknown };

/** Version facts come from the loaded host and the exact persisted publication. */
export function noteSdkStatus(note: Publication) {
  const stored = note.capabilityContract;
  const contract = stored && typeof stored === 'object' ? stored as Record<string, unknown> : undefined;
  const publishedAbi = note.codeVersion && contract?.codeVersion === note.codeVersion && Number.isSafeInteger(contract.schemaVersion)
    ? contract.schemaVersion as number : null;
  return {
    currentAbi: NOTE_CAPABILITY_ABI,
    publishedAbi,
    authoringGuide: NOTE_AUTHORING_CONTRACT,
  };
}
