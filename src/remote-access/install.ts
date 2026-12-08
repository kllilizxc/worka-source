import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { connectionClientState, type ConnectionClientOptions } from './client-binary';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import type { ThemeCatalog } from '@dsh-workbench/runtime/internal';
import type { CoreStore } from '../core/store';
import { recordCollection } from '../core/record-collection';
import type { Extensions } from '../extensions';
import type { HttpService } from '../http';
import { RemoteAccessError } from '../../sdk/remote-access/src';
import { RemoteAccessAuthority } from './authority';
import { OFFICIAL_RELAY_ORIGIN, RemoteConfiguration } from './configuration';
import { RemoteConnection } from './connection';
import { createOwnerGateway } from './owner-application';
import type { OwnerGateway } from './owner-gateway';
import type { CloudProducer } from '../cloud-quiescence';
import { RelayEnrollment } from './relay-enrollment';
import { RemoteOwnerManagement } from './management';
import { remoteAccessRepository } from './repository';
import { ownerPeerConfiguration } from './owner-peer';
import { CloudAccessClient, keepCloudAccess, type CloudAccessConfig } from './cloud-access';

interface OwnerGroup { owner: RemoteConnection; close(): Promise<void> }
export interface InstallOwnerAccess extends ConnectionClientOptions {
  core: CoreStore;
  authority?: RemoteAccessAuthority;
  nativeMobile?: import('../mobile-access/registry').NativeMobileRegistry;
  onOwner?(owner: RemoteConnection | undefined): void;
  service: HttpService;
  media?: import('../http').WorkbenchHttp['media'];
  previews?:Pick<import('../preview').PreviewManager,'list'|'isLive'|'watch'>;
  extensions: Pick<Extensions, 'register'>;
  dataRoot: string;
  assets: string;
  nativeOrigin(): string;
  authenticatedUrl(): string;
  themes(): ThemeCatalog;
  spawn(spec: SubprocessSpawnSpec): Promise<SubprocessHandle>;
  /** Set only inside a managed cloud workspace. */
  cloud?: CloudAccessConfig;
  cloudFetch?: typeof fetch;
}

/** Compose only owner access. Existing share/mobile adapters can be installed
 * separately; neither a cloud account nor a native phone bridge is required. */
export async function installOwnerAccess(ports: InstallOwnerAccess): Promise<{ close(): Promise<void> }> {
  const { binary, clientAvailable } = await connectionClientState(ports);
  const records = recordCollection(ports.core, { owner: 'worka', collection: 'remote-access', storagePrefix: 'host:remote-access:' });
  const authority = ports.authority ?? new RemoteAccessAuthority(remoteAccessRepository(records, 'authority'));
  let group: OwnerGroup | undefined;
  let currentGateway: OwnerGateway | undefined;
  let cloudPaused = false;
  const cloud = ports.cloud ? new CloudAccessClient(ports.cloud, ports.cloudFetch) : undefined;
  const configuration = new RemoteConfiguration(ports.cloud?.relayOrigin ?? OFFICIAL_RELAY_ORIGIN, clientAvailable, async origin => {
    const instanceId = ports.cloud ? `cloud-${ports.cloud.workspaceId}` : (await authority.status()).workspaceId;
    const key = createHash('sha256').update(origin).digest('hex');
    const enrollment = new RelayEnrollment(origin, remoteAccessRepository(records, `relay:${key}`));
    const owner = new RemoteConnection({ binary: binary!, directory: resolve(ports.dataRoot, 'remote-access', key, 'owner'), relayOrigin: origin, surface: 'owner' }, {
      authority, enrollment, spawn: ports.spawn, ensureBinary: ports.ensureBinary, publicDirectory: resolve(ports.assets, 'owner'),
      // Owner note RPC stays in the authenticated Workbench application. The
      // standalone public operation surface is not an alternate generic RPC.
      operations: { execute: async () => { throw new RemoteAccessError('forbidden', '请从已授权的主人工作台打开'); } },
      gateway: (publicOrigin,upstream) => {
        const created = createOwnerGateway({ origin:publicOrigin, instanceId, authority, nativeMobile: ports.nativeMobile, service: ports.service, core: ports.core,
          // A sandbox has no route a phone could reach directly, so cloud keeps to the relay.
          peer: {upstream,config:cloud?undefined:ownerPeerConfiguration(origin)},
          tunnel: cloud ? undefined : { binary: binary!, directory: resolve(ports.dataRoot, 'remote-access', key, 'previews'), relayOrigin: origin, spawn: ports.spawn, ensureBinary: ports.ensureBinary },
          cloud: cloud && { portalOrigin: ports.cloud!.portalOrigin, workspaceId: ports.cloud!.workspaceId, enter: async (ticket, signal) => {
            const admitted = await cloud.redeem(ticket, signal);
            return (await authority.enrollCloudDevice(admitted.access, admitted.expiresAt)).token;
          } },
          onClose: () => { if (currentGateway === created) currentGateway = undefined; },
          assets: ports.assets, media: ports.media, previews:ports.previews, nativeOrigin: ports.nativeOrigin(), authenticatedUrl: ports.authenticatedUrl, themes: ports.themes });
        created.setCloudPaused(cloudPaused);
        currentGateway = created;
        return created;
      },
    });
    let closing: Promise<void> | undefined;
    return { owner, close: () => closing ??= Promise.all([owner.close(), enrollment.close()]).then(() => undefined) };
  }, next => { group = next; if (!next) currentGateway = undefined; ports.onOwner?.(next?.owner); }, remoteAccessRepository(records,'connection-intent'));
  let remove: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  let keeper: ReturnType<typeof keepCloudAccess> | undefined;
  const closeConnections = async () => {
    // The keeper may be awaiting owner.connect(), which configuration.close() cancels.
    const keeperClosed = keeper?.close();
    try { await configuration.close(); } finally { await keeperClosed; }
  };
  const closeResources = async () => { try { await closeConnections(); } finally { if (!ports.authority) await authority.close(); } };
  try {
    await Promise.all([authority.ready, configuration.ready]);
    const restore=await configuration.shouldRestore();
    const management = new RemoteOwnerManagement({ authority, configuration, owner: () => group?.owner });
    const remoteAccessExtension: Parameters<typeof ports.extensions.register>[1] & { quiescence: CloudProducer } = {
      // Cancel accepted connect before Extensions waits for its pending calls.
      beginClose: closeConnections,
      close: closeResources,
      quiescence: {
        pause: () => {
          cloudPaused = true;
          currentGateway?.setCloudPaused(true);
        },
        inspect: async () => ({
          idle: !currentGateway?.hasActiveTraffic(),
          nextWakeAt: null,
        }),
        resume: () => {
          cloudPaused = false;
          currentGateway?.setCloudPaused(false);
        },
      },
      invoke: async (method, input, caller) => {
        if (caller.kind !== 'user') throw new RemoteAccessError('forbidden', '请由主人在设置中管理电脑连接');
        return management.invoke(method, input);
      },
    };
    remove = ports.extensions.register('remote-access', remoteAccessExtension);
    // Reuse only an already-issued identity. Startup must not enroll or renew
    // credentials, and connection failure must not prevent the local host opening.
    // A cloud workspace is always on the relay and enrolls its own identity.
    if (cloud && group) keeper = keepCloudAccess({ owner: group.owner, authority, client: cloud,
      report: stage => console.warn('[worka-remote]', JSON.stringify({ stage: `cloud-${stage}` })) });
    else if(restore)void group?.owner.connect({allowEnrollment:false}).catch(()=>{});
    return { close: () => closing ??= remove!() };
  } catch (error) { await closeResources(); throw error; }
}
