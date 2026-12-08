/** The direct link runs in the connection edge (worka-tunnel, Pion). The host
 * only admits each offer and names the STUN servers the edge should use. */
export type OwnerPeerConfig = { iceServers: { urls: string }[] };

/** STUN is hosted alongside the existing relay. An operator may replace these
 * public discovery URLs; neither phone nor owner needs a third-party account. */
export function ownerPeerConfiguration(relayOrigin: string): OwnerPeerConfig | undefined {
  const configured = process.env.WORKA_WEBRTC_STUN_URLS;
  try {
    const urls: unknown = configured === undefined ? [`stun:${new URL(relayOrigin).hostname}:3478`] : JSON.parse(configured);
    if (!Array.isArray(urls) || urls.length > 4 || urls.some(url => typeof url !== 'string'
      || !/^stun:[a-zA-Z0-9.\-\[\]:]+$/.test(url) || url.length > 256)) throw new Error('Invalid STUN configuration');
    return { iceServers: urls.map(url => ({ urls: url as string })) };
  } catch {
    // An optional carrier must never prevent the existing relay from starting.
    console.warn('[worka] WebRTC discovery configuration is invalid; continuing with HTTPS');
    return undefined;
  }
}
