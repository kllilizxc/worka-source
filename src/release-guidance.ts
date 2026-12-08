import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUIDANCE = {
  'playbooks/authoring.md': '../AUTHORING.md',
  'playbooks/execution.md': '../skills/workbench/execution.md',
  'playbooks/tool-hints.md': '../skills/workbench/tool-hints.md',
  'playbooks/update.md': '../skills/workbench/update.md',
  'playbooks/initialization.md': '../skills/workbench/initialization.md',
} as const;
export type GuidanceName = keyof typeof GUIDANCE;
const guidanceFile = (name: string): string => {
  const path = (GUIDANCE as Record<string, string>)[name];
  if (!path) throw new Error('Invalid platform guidance');
  return path;
};

export function guidancePath(name: string): string {
  return fileURLToPath(new URL(guidanceFile(name), import.meta.url));
}
export async function active(name: string): Promise<string> {
  return readFile(guidancePath(name), 'utf8');
}
export async function selectedGuidance(contextFiles: readonly string[] = [], maxChars = 12000): Promise<string | undefined> {
  const path = guidancePath('playbooks/authoring.md');
  if (!contextFiles.some(file => resolve(file) === path)) return undefined;
  const limit = Math.max(0, Math.min(12000, maxChars));
  return limit ? `${path}\n${await active('playbooks/authoring.md')}`.slice(0, limit) : undefined;
}
