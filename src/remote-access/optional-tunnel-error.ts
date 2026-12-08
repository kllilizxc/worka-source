import { RemoteAccessError } from '../../sdk/remote-access/src';

const messages = new Set([
  '离线或网络不可用，无法下载连接客户端，请连接网络后重试。',
  '请先设置 GitHub 私有更新源的读取授权，再下载连接客户端',
  '连接客户端完整性校验失败',
  '连接客户端下载源未配置',
  '连接客户端下载源无效',
]);

/** Only the downloader's fixed messages may cross the user-facing RPC boundary. */
export function optionalTunnelError(cause: unknown): RemoteAccessError {
  const message = cause instanceof Error && messages.has(cause.message)
    ? cause.message : '离线或网络不可用，无法下载连接客户端，请连接网络后重试。';
  return new RemoteAccessError('unavailable', message);
}
