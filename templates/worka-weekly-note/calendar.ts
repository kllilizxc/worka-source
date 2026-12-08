export function weekBeginning(day: string): string {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

export function dayLabel(day: string, locale = 'zh-CN'): string {
  return new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(day));
}

export function weekLabel(through: string, locale = 'zh-CN'): string {
  const start = weekBeginning(through);
  if (locale.startsWith('zh')) {
    const end = start.slice(0, 7) === through.slice(0, 7) ? Number(through.slice(-2)) + '日' : dayLabel(through, locale);
    return dayLabel(start, locale) + '至' + end;
  }
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    .formatRange(new Date(start), new Date(through));
}

export function publicationDay(): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
}
