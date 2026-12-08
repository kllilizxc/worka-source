import type { DispatchHandlers } from './types';

/** Owner management only. Pair claims and guest operations use a separate ingress;
 * a share bearer must never be turned into the generic RPC user identity. */
export const remoteAccessHandlers = {
  'mobileAccess.status':({service})=>service.mobileAccess.status(),
  'mobileAccess.binding.approve':({service,input})=>service.mobileAccess.approve(input.bindingId,input.noteId,input.restoreDeviceId),
  'mobileAccess.binding.disable':({service,input})=>service.mobileAccess.disable(input.bindingId),
  'mobileAccess.cleanup.revoke':({service,input})=>service.mobileAccess.revokeCleanup(input.requestId),
  'remoteAccess.configuration.get':({service})=>service.remoteConfiguration.status(),
  'remoteAccess.configuration.set':({service,input})=>service.remoteConfiguration.set(input.relayOrigin),
  'remoteAccess.owner.connection.status':({service})=>service.remoteOwnerConnection.status(),
  'remoteAccess.owner.connection.connect':({service})=>service.remoteOwnerConnection.connect(),
  'remoteAccess.owner.connection.disconnect':({service})=>service.remoteOwnerConnection.disconnect(),
  'remoteAccess.connection.status':({service})=>service.remoteConnection.status(),
  'remoteAccess.connection.connect':({service})=>service.remoteConnection.connect(),
  'remoteAccess.connection.disconnect':({service})=>service.remoteConnection.disconnect(),
  'remoteAccess.share.inspect':({service,input})=>service.noteSharing.inspect(input.noteId),
  'remoteAccess.share.create':({service,input})=>service.noteSharing.create(input),
  'remoteAccess.share.update':({service,input})=>service.noteSharing.update(input.shareId,input),
  'remoteAccess.share.disable':({service,input})=>service.noteSharing.disable(input.shareId),
  'remoteAccess.share.rotate':({service,input})=>service.noteSharing.rotate(input.shareId,input.replacement),
  'remoteAccess.status': ({ service }) => service.remoteAccess.status(),
  'remoteAccess.pairing.begin': ({ service }) => service.remoteAccess.beginPairing(),
  'remoteAccess.device.approve': async ({ service, input }) => {
    await service.remoteAccess.approveDevice(input.deviceId);
    return { accepted: true } as const;
  },
  'remoteAccess.device.revoke': async ({ service, input }) => {
    await service.remoteAccess.revokeDevice(input.deviceId);
    return { accepted: true } as const;
  },
} satisfies DispatchHandlers;
