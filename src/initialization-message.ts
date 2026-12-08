/** A host-authored notice is carried in the native source, not inferred from message text. */
export function initializationSummary(name: string): string {
  const label = name.replace(/[\r\n\u0000-\u001f]/gu, ' ').slice(0, 100);
  return `正在准备「${label}」…`;
}
