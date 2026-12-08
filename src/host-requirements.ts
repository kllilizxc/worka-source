import {readFile, readdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parse} from 'acorn';

/** A compiled delivery requirement, not an author-maintained dependency graph. */
export interface HostRequirements {
  protocol: 1;
  minimumWorka: '0.3.18';
  capabilities: string[];
  resources: string[];
}
export interface InstalledHostCapabilities {
  has(name: string): boolean;
  describe(name: string): {resources: string[]} | undefined;
}
/** Every unmet requirement belongs to a provider that has not registered yet. */
export class MissingHostCapabilitiesError extends Error {
  constructor(readonly capabilities: readonly string[], message: string) { super(message); this.name = 'MissingHostCapabilitiesError'; }
}
const capabilityName = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value);
const resourcePattern = /^extension\.([a-z][a-z0-9-]*)\.([A-Za-z][A-Za-z0-9_.-]*)$/;
function staticString(node: any): string | undefined {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}
function memberName(node: any): string | undefined {
  return node?.type === 'MemberExpression' ? node.computed ? staticString(node.property) : node.property?.name : undefined;
}

/** Only existing authored requirements gate activation; ordinary extension calls may handle absence. */
export function declaredHostRequirements(declared: readonly string[] = [], requiredResources: readonly string[] = []): HostRequirements | undefined {
  if (declared.some(name => !capabilityName(name))) throw new Error('无效 Provider 能力名称');
  const capabilities = new Set(declared), resources = new Set<string>();
  for (const name of requiredResources) {
    const match = name.match(resourcePattern);
    if (match) { capabilities.add(match[1]!); resources.add(name); }
  }
  return capabilities.size ? {protocol:1,minimumWorka:'0.3.18',capabilities:[...capabilities].sort(),resources:[...resources].sort()} : undefined;
}

/** Read immutable executable literals; never execute a note while discovering its host needs. */
export async function deriveHostRequirements(output: string, declared: readonly string[] = [], requiredResources: readonly string[] = []): Promise<HostRequirements | undefined> {
  const required = declaredHostRequirements(declared, requiredResources);
  const capabilities = new Set(required?.capabilities), resources = new Set(required?.resources);
  async function visit(directory: string) {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      if (entry.name === 'node_modules') continue;
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {await visit(path); continue;}
      if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
      const source = await readFile(path, 'utf8');
      if (!/\bextensions?\b/.test(source)) continue;
      const ast = parse(source, {ecmaVersion: 'latest', sourceType: 'module'});
      const pending: unknown[] = [ast];
      while (pending.length) {
        const node = pending.pop() as Record<string, any>;
        if (!node || typeof node !== 'object') continue;
        const literal = staticString(node);
        if (literal !== undefined) {
          const match = literal.match(resourcePattern);
          if (match) {capabilities.add(match[1]!); resources.add(literal);}
        }
        if (node.type === 'CallExpression' && ['request','invoke'].includes(memberName(node.callee) ?? '')
          && (memberName(node.callee.object) === 'extensions' || node.callee.object?.type === 'Identifier' && node.callee.object.name === 'extensions')
          && capabilityName(staticString(node.arguments?.[0]))) capabilities.add(staticString(node.arguments[0])!);
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) pending.push(...value.filter(item => item && typeof item === 'object'));
          else if (value && typeof value === 'object') pending.push(value);
        }
      }
    }
  }
  await visit(output);
  return capabilities.size ? {protocol:1,minimumWorka:'0.3.18',capabilities:[...capabilities].sort(),resources:[...resources].sort()} : undefined;
}
export function parseHostRequirements(value: unknown): HostRequirements {
  const input = value as HostRequirements | undefined;
  if (!input || input.protocol !== 1 || input.minimumWorka !== '0.3.18'
    || !Array.isArray(input.capabilities) || !input.capabilities.length || input.capabilities.some(name => !capabilityName(name))
    || new Set(input.capabilities).size !== input.capabilities.length || !Array.isArray(input.resources)
    || input.resources.some(name => typeof name !== 'string' || !resourcePattern.test(name) || !input.capabilities.includes(name.split('.')[1]!))
    || new Set(input.resources).size !== input.resources.length)
    throw new Error('便笺所需 Worka 能力协议不兼容，请更新 Worka 后重试');
  return {protocol:1,minimumWorka:'0.3.18',capabilities:[...input.capabilities],resources:[...input.resources]};
}
export function assertInstalledHost(requirements: HostRequirements | undefined, host: InstalledHostCapabilities) {
  if (!requirements) return;
  const missing = requirements.capabilities.filter(name => !host.has(name));
  const resources = requirements.resources.filter(name => {
    const [,provider,...path] = name.split('.');
    return !host.describe(provider!)?.resources.includes(path.join('.'));
  });
  if (missing.length || resources.length) {
    const message = `便笺所需 Provider 能力尚未就绪：${[...missing,...resources].join('、')}。请检查依赖是否已安装并加载。`;
    if (missing.length && resources.every(resource => missing.includes(resource.split('.')[1]!))) throw new MissingHostCapabilitiesError(missing, message);
    throw new Error(message);
  }
}
