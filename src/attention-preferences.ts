import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Enforced token caps for always-loaded memory files (`topics/preferences.md` <= 1,200; `core.md` <= 1,500). */
export const BYTES_PER_ESTIMATED_TOKEN = 3.6;
export const PREFERENCE_TOKEN_CAP = 1_200;
export const CORE_TOKEN_CAP = 1_500;
export const MEMORY_WARN_HEADROOM = 150;
export const PREFERENCE_WARN_TOKENS = PREFERENCE_TOKEN_CAP - MEMORY_WARN_HEADROOM;
export const CORE_WARN_TOKENS = CORE_TOKEN_CAP - MEMORY_WARN_HEADROOM;
const FILES = ['core.md', 'topics/preferences.md'] as const;

export function estimatePreferenceTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed ? Math.ceil(Buffer.byteLength(trimmed, 'utf8') / BYTES_PER_ESTIMATED_TOKEN) : 0;
}

export type NightMemoryBudget = {
  preferenceTokens: number;
  coreTokens: number;
  preferencesOver: boolean;
  coreOver: boolean;
  needsCompaction: boolean;
  instruction: string;
};

/** Evaluate `topics/preferences.md` and `core.md` independently from tonight's loaded `userPlan.files`. */
export function evaluateNightMemoryBudget(files: Readonly<Record<string, string>> | undefined): NightMemoryBudget {
  const preferenceTokens = estimatePreferenceTokens(files?.['topics/preferences.md'] ?? '');
  const coreTokens = estimatePreferenceTokens(files?.['core.md'] ?? '');
  const preferencesOver = preferenceTokens > PREFERENCE_WARN_TOKENS;
  const coreOver = coreTokens > CORE_WARN_TOKENS;
  const needsCompaction = preferencesOver || coreOver;
  let instruction: string;
  if (preferencesOver && coreOver) {
    instruction =
      `COMPACTION REQUIRED: "topics/preferences.md" (~${preferenceTokens}/${PREFERENCE_TOKEN_CAP} tokens) and ` +
      `"core.md" (~${coreTokens}/${CORE_TOKEN_CAP} tokens) exceed warning thresholds; merge duplicates, move detailed prose from ` +
      `"core.md" into "topics/<readable-name>.md", and bring both well under budget without losing still-valid meaning.`;
  } else if (preferencesOver) {
    instruction =
      `COMPACTION REQUIRED: "topics/preferences.md" (~${preferenceTokens}/${PREFERENCE_TOKEN_CAP} tokens) exceeds its ${PREFERENCE_WARN_TOKENS}-token warning threshold; ` +
      `merge duplicates and tighten wording to bring it well under ${PREFERENCE_TOKEN_CAP} tokens without losing still-valid meaning.`;
  } else if (coreOver) {
    instruction =
      `COMPACTION REQUIRED: "core.md" (~${coreTokens}/${CORE_TOKEN_CAP} tokens) exceeds its ${CORE_WARN_TOKENS}-token warning threshold; ` +
      `merge duplicates and move detailed prose into "topics/<readable-name>.md" to bring it well under ${CORE_TOKEN_CAP} tokens without losing still-valid meaning.`;
  } else {
    instruction = `Keep "topics/preferences.md" <= ${PREFERENCE_TOKEN_CAP} tokens and "core.md" <= ${CORE_TOKEN_CAP} tokens.`;
  }
  return { preferenceTokens, coreTokens, preferencesOver, coreOver, needsCompaction, instruction };
}

export function hasMemoryBody(text: string): boolean {
  return text.split(/\r?\n/u).some(line => {
    const trimmed = line.trim();
    return Boolean(trimmed) && !/^#{1,6}\s/u.test(trimmed);
  });
}

const TOPIC_POINTER_BULLET = /^\s*[-*+]\s+.*(?:\]\(topics\/[^)#?\s]+\.md\)|[（(]topics\/[^)）\s]+\.md[)）])\s*[。.；;]*\s*$/u;

export function stripWorkerTopicIndex(markdown: string): string {
  const lines = markdown.split(/\r?\n/u);
  const out: string[] = [];
  let skipping = false;
  let removed = false;
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/u.exec(line.trim());
    if (heading) {
      const title = heading[2]!;
      if (/^(?:按需主题|主题|相关主题|便笺专题指针|On-demand topics|Topics)$/iu.test(title)) {
        skipping = true;
        removed = true;
        continue;
      }
      skipping = false;
    }
    if (skipping || TOPIC_POINTER_BULLET.test(line)) {
      removed = true;
      continue;
    }
    out.push(line);
  }
  if (!removed) return markdown;
  const cleaned = out.join('\n').trim();
  return cleaned ? `${cleaned}\n` : '';
}

/** Read compact preference context for the daytime attention filter (stripping topic link indexes from core.md), skipping skeleton files. */
export function readAttentionPreferences(memoryRoot: string): {
  formatted: string;
  estimatedTokens: number;
} {
  const text: string[] = [];
  for (const file of FILES) {
    try {
      const raw = readFileSync(resolve(memoryRoot, file), 'utf8');
      const content = file === 'core.md' ? stripWorkerTopicIndex(raw) : raw;
      if (hasMemoryBody(content)) text.push(content);
    } catch {
      continue;
    }
  }
  const formatted = text.join('\n\n');
  return { formatted, estimatedTokens: estimatePreferenceTokens(formatted) };
}
