import type { AgentSpec } from './agent-runtimes';

const targets: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};

export function codexRuntimeSpec(platform = process.platform, arch = process.arch): AgentSpec {
  const target = targets[`${platform}-${arch}`];
  if (!target) throw new Error(`Codex 不支持当前平台：${platform}/${arch}`);
  return {
    provider: 'relay-codex', name: 'Codex', package: `@openai/codex-${platform}-${arch}`,
    releasePackage: '@openai/codex', version: 'latest', sizeMB: 302,
    binary: `vendor/${target}/bin/codex${platform === 'win32' ? '.exe' : ''}`,
    loginProbe: ['login', 'status'],
  };
}
