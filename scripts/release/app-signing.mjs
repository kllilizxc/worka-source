/** electron-builder otherwise silently skips notarization when no credentials exist. */
export function assertAppSigning(identity, environment = process.env) {
  if (!identity || identity === '-') throw new Error('App 自动更新发行需要正式 Developer ID 签名；请通过 CSC_NAME 配置身份。');
  const groups = [
    ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
    ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
    ['APPLE_KEYCHAIN_PROFILE'],
  ];
  // Match the pinned builder's precedence, including rejection of incomplete credentials.
  const selected = environment.APPLE_ID || environment.APPLE_APP_SPECIFIC_PASSWORD ? groups[0]
    : groups[1].some(key => environment[key]) ? groups[1] : groups[2];
  if (!selected.every(key => environment[key])) throw new Error(`App 自动更新发行需要 Apple 公证凭据：${selected.join('、')}。`);
  return identity;
}
