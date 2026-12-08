/** Instance-local configuration. Never used as publication defaults. */
export function noteConfigRef(noteId: string): string { return `${noteId}:config`; }
export function configComplete(value: Record<string, unknown> | undefined, required: readonly string[]): boolean {
  return missingConfigFields(value, required).length === 0;
}

export function missingConfigFields(value: Record<string, unknown> | undefined, required: readonly string[]): string[] {
  return required.filter(key => { const v = value?.[key]; return v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0); });
}
