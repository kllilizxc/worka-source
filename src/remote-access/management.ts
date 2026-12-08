import type { RemoteAccessAuthority } from './authority';
import type { ConnectionState, RemoteConnection } from './connection';
import type { RemoteConfigurationState } from './configuration';
import * as s from '../rpc/schema';

/** Metadata only. Neither the relay identity nor device bearers enter settings. */
export interface RemoteOwnerSettings {
  configuration: RemoteConfigurationState;
  owner: ConnectionState;
  devices: { id: string; label: string; createdAt: number; approved: boolean }[];
}
export interface RemoteOwnerManagementPorts {
  authority: Pick<RemoteAccessAuthority, 'status' | 'beginPairing' | 'approveDevice' | 'revokeDevice'>;
  configuration: { status(): Promise<RemoteConfigurationState>;
    rememberConnection(connected:boolean,expectedOrigin:string|null,isCurrent:()=>boolean):Promise<void> };
  owner(): Pick<RemoteConnection, 'status' | 'connect' | 'disconnect'> | undefined;
}

const empty = s.object({});
const device = s.object({ id: s.refine(s.text, value => value.length <= 512, '设备标识过长') });

/** Trusted local-owner operations, not a public API. The composition root must
 * admit these only through the local settings transport. An owner gateway must
 * not forward them: disconnecting the request's own gateway would await itself.
 * Connection lifetime remains in RemoteConnection; a pending connect must never
 * block a later cancel/disconnect behind a management-wide serial queue. */
export class RemoteOwnerManagement {
  constructor(private readonly ports: RemoteOwnerManagementPorts) {}

  async status(): Promise<RemoteOwnerSettings> {
    const configuration = await this.ports.configuration.status();
    const { devices } = await this.ports.authority.status();
    return { configuration, owner: this.ports.owner()?.status() ?? { phase: 'disconnected' }, devices };
  }

  async invoke(method: string, input: unknown): Promise<RemoteOwnerSettings | { url: string; expiresAt: number }> {
    switch (method) {
      case 'status': empty.parse(input); return this.status();
      case 'connect': {
        empty.parse(input);
        const configuration=await this.ports.configuration.status();
        const owner = this.ports.owner();
        if (!owner) throw new Error('当前安装缺少连接客户端，请更新 Worka 应用');
        await this.ports.configuration.rememberConnection(true,configuration.relayOrigin,()=>this.ports.owner()===owner);
        await owner.connect();
        return this.status();
      }
      case 'disconnect': {
        empty.parse(input);
        const configuration=await this.ports.configuration.status();
        const owner=this.ports.owner();
        await this.ports.configuration.rememberConnection(false,configuration.relayOrigin,()=>this.ports.owner()===owner);
        await owner?.disconnect();
        return this.status();
      }
      case 'pair': {
        empty.parse(input);
        const owner = this.ports.owner();
        const state = owner?.status();
        if (!owner || state?.phase !== 'connected' || state.health === 'checking') throw new Error('电脑连接成功后才能配对手机');
        const pairing = await this.ports.authority.beginPairing();
        const current = owner.status();
        if (this.ports.owner() !== owner || current.phase !== 'connected' || current.health === 'checking' || current.origin !== state.origin)
          throw new Error('电脑连接已变化，请重新生成配对链接');
        // A fragment never reaches relay/proxy access logs or the HTTP request.
        return { url: `${state.origin}/pair#${encodeURIComponent(pairing.token)}`, expiresAt: pairing.expiresAt };
      }
      case 'approve':
        await this.ports.authority.approveDevice(device.parse(input).id);
        return this.status();
      case 'revoke':
        await this.ports.authority.revokeDevice(device.parse(input).id);
        return this.status();
      default: throw new Error('未知的电脑连接操作');
    }
  }
}
