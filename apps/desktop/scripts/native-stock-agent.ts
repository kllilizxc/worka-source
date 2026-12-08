import semver from 'semver';
import mac from '../runtime/agents.json' with { type: 'json' };
import windows from '../runtime/agents-win32-x64.json' with { type: 'json' };
import type { AgentSpec } from '../src/agent-runtimes';
import type { DesktopPlatform } from './desktop-target';

const stock: Record<DesktopPlatform, AgentSpec[]> = { darwin: mac.agents as AgentSpec[], win32: windows.agents as AgentSpec[] };

/** Private manifests can select stock agents; Worka's target manifest owns their binary pins. */
export function nativeStockAgent(agent: AgentSpec, platform: DesktopPlatform): AgentSpec {
  if (agent.kind === 'plugin') return agent;
  const source = [...stock.darwin, ...stock.win32].find(item => item.provider === agent.provider && item.package === agent.package);
  if (!source) return agent;
  const target = stock[platform].find(item => item.provider === agent.provider);
  if (!target) throw new Error(`No stock ${agent.provider} binary for ${platform}`);
  if (agent.version !== 'latest' && !semver.valid(agent.version)) throw new Error(`Invalid stock agent version for ${agent.provider}`);
  if (agent.binary !== source.binary || agent.releasePackage !== undefined && agent.releasePackage !== source.releasePackage) {
    if (source.package !== target.package) throw new Error(`Custom ${agent.provider} binary layout requires a ${platform} package`);
    return agent;
  }
  return {
    ...agent, package: target.package, binary: target.binary, version: target.version, sizeMB: target.sizeMB,
    ...(target.releasePackage && { releasePackage: target.releasePackage }),
  };
}
