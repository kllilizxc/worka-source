/** Agent-authored display titles are separate from stable schedule identifiers. */
export function requireScheduleTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || Array.from(title).length > 15) {
    throw new Error('计划 name 必须是 1–15 字的人类可读标题，说明要做什么；不要使用 ID、UUID 或技术标识。请重新命名后再创建。');
  }
  return title;
}
