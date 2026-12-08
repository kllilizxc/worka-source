interface DeviceNavigator {
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
  userAgentData?: { getHighEntropyValues?(hints: string[]): Promise<{ model?: string }> };
}

function modelName(value?: string): string | undefined {
  const model = value?.replace(/\s+Build\/.*$/, '').trim();
  // Reduced Android user agents use K as a placeholder, not a device model.
  return model && !/^(K|wv)$/i.test(model) ? model.slice(0, 80) : undefined;
}

/** Browsers expose device families/models, never the owner's custom OS name. */
export function deviceName(source: DeviceNavigator = navigator): string {
  const ua = source.userAgent;
  if (/iPad/.test(ua) || source.platform === 'MacIntel' && source.maxTouchPoints > 1) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPod/.test(ua)) return 'iPod';
  if (/Android/.test(ua)) {
    const parts = /\(([^)]+)\)/.exec(ua)?.[1]?.split(';').map(value => value.trim()) ?? [];
    const android = parts.findIndex(value => /^Android\b/.test(value));
    const model = android >= 0 ? parts.slice(android + 1).filter(value => !/^([a-z]{2}[-_][a-z]{2}|wv|U)$/i.test(value)).at(-1) : undefined;
    return modelName(model) ?? 'Android 设备';
  }
  if (/Windows/.test(ua)) return 'Windows 电脑';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux 电脑';
  return '这台设备';
}

export async function deviceModel(source: DeviceNavigator = navigator): Promise<string | undefined> {
  try { return modelName((await source.userAgentData?.getHighEntropyValues?.(['model']))?.model); }
  catch { return undefined; } // Unsupported or denied hints keep the family name.
}
