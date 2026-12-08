/** Frame metadata survives the DSH token exchange redirect. It contains no credentials. */
const SECTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export function nativeFrameName(connectionId: string, locale: string, modelSettings = false, section = 'models'): string {
  const lang = locale.toLowerCase().startsWith('en') ? 'en' : 'zh';
  if (!modelSettings) return `worka-native:${connectionId}|${lang}|0`;
  return `worka-native:${connectionId}|${lang}|1${section !== 'models' && SECTION_ID.test(section) ? `:${section}` : ''}`;
}
export function isModelSettingsFrame(name: string): boolean {
  return /^worka-native:[A-Za-z0-9._-]{1,128}\|(?:en|zh)\|1(?::[a-z0-9][a-z0-9-]{0,63})?$/.test(name);
}
export function modelSettingsSection(name: string): string {
  const matched = /^worka-native:[A-Za-z0-9._-]{1,128}\|(?:en|zh)\|1:([a-z0-9][a-z0-9-]{0,63})$/.exec(name);
  return matched?.[1] ?? 'models';
}
