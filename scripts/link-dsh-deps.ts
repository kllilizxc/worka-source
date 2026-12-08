/**
 * Point this checkout's DSH runtime imports at the active Web profile.
 *
 * `dist/plugin.js` keeps its runtime imports external, so the plugin resolves
 * them from this checkout's `node_modules` while the host uses its own install.
 * The profile can override packages from the CLI installation. Both sides
 * must use that selected copy: identical versions in different directories
 * still have different class identities, including SessionQueryError.
 *
 * `scripts/start.ts` runs this automatically before every boot, so a
 * `bun install` (which restores the duplicate entries) needs no manual
 * follow-up. This CLI remains for inspection and rollback:
 *
 * Usage: bun scripts/link-dsh-deps.ts [--dsh <entry>] [--dry-run | --restore]
 *   --dsh <entry>  runtime entry to align with; otherwise the same candidates
 *                  `scripts/start.ts` uses (--dsh > $WORKBENCH_DSH > Web
 *                  profile installation > checkout installation)
 *   --dry-run      report the plan without touching the filesystem
 *   --restore      put the original symlink targets back
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveDevelopmentNode } from './development-runtime';
import { nativeDshEntry } from './native-runtime-identity';

const root = resolve(import.meta.dir, '..');
const pluginScope = join(root, 'node_modules', '@deepseek-ai');
const backupDir = join(root, '.workbench', 'dep-links-backup');
const backupFile = join(backupDir, 'dsh-runtime-links.json');

export interface AlignPlan {
  entry: string;
  profileDir: string;
  repoint: Array<{ name: string; target: string }>;
  already: string[];
  skipped: Array<{ name: string; reason: string }>;
}

interface AlignOptions { checkoutRoot?: string; profileDir?: string }

/** Mirrors scripts/start.ts: an explicit entry wins over discovered installs. */
function resolveHostEntry(): string {
  const flagIndex = process.argv.indexOf('--dsh');
  const explicit = flagIndex === -1 ? undefined : process.argv[flagIndex + 1];
  const candidates = [
    explicit,
    process.env.WORKBENCH_DSH,
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    // A `.bin/dsh` shim is a symlink whose target is the real JS entry.
    try {
      if (!candidate.endsWith('.js')) {
        const target = resolve(dirname(candidate), readlinkSync(candidate));
        if (existsSync(target)) return target;
      }
    } catch {
      // Real executable rather than a symlink: use it as-is.
    }
    return candidate;
  }
  return webDshEntry();
}

function versionOf(dir: string): string {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? '?';
  } catch {
    return '?';
  }
}

/** Resolve in Node, matching the host rather than Bun's automatic cache fallback. */
function hostTargets(entry: string, names: string[], profileDir?: string): { profileDir: string; targets: Record<string, string> } {
  const probe = `
    const { createRequire } = require('node:module');
    const { dirname, join } = require('node:path');
    const [entry, configuredProfile, names] = JSON.parse(process.argv[1]);
    const runtimeRequire = createRequire(entry);
    const profileDir = configuredProfile ?? runtimeRequire('@deepseek-ai/dsh-app-boot').resolveProfileDir('web');
    const profileRequire = createRequire(join(profileDir, 'package.json'));
    const targets = {};
    for (const name of names) {
      for (const resolver of [profileRequire, runtimeRequire]) {
        try {
          targets[name] = dirname(resolver.resolve('@deepseek-ai/' + name + '/package.json'));
          break;
        } catch (error) {
          if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
        }
      }
    }
    process.stdout.write(JSON.stringify({ profileDir, targets }));
  `;
  return JSON.parse(execFileSync(resolveDevelopmentNode(), ['-e', probe, JSON.stringify([entry, profileDir, names])], { encoding: 'utf8' }));
}

/** Select the profile's DSH before auditing identities or changing checkout links. */
export function webDshEntry(checkoutRoot = root, profileDir?: string): string {
  const fallback = nativeDshEntry(checkoutRoot);
  const { targets } = hostTargets(fallback, ['dsh'], profileDir);
  if (!targets.dsh) throw new Error('所选 Web profile 无法解析 DSH 安装');
  const entry = join(targets.dsh, 'lib', 'bin.js');
  if (!existsSync(entry)) throw new Error(`所选运行时没有 DSH 入口：${entry}`);
  return realpathSync(entry);
}

export function planAlign(entry: string, options: AlignOptions = {}): AlignPlan {
  // A checkout/.bin alias must use the actual CLI directory and its boot dependencies.
  entry = realpathSync(entry);
  const scope = realpathSync(join(options.checkoutRoot ?? root, 'node_modules', '@deepseek-ai'));
  const names = readdirSync(scope).sort();
  const { profileDir, targets } = hostTargets(entry, names, options.profileDir);
  const repoint: Array<{ name: string; target: string }> = [];
  const already: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];

  for (const name of names) {
    const path = join(scope, name);
    const target = targets[name];
    if (!target) {
      skipped.push({ name, reason: '宿主无法解析该包' });
      continue;
    }
    if (existsSync(path) && realpathSync(path) === realpathSync(target)) {
      already.push(name);
      continue;
    }
    if (!lstatSync(path).isSymbolicLink()) {
      skipped.push({ name, reason: '插件侧不是符号链接，不动真实目录' });
      continue;
    }
    const pluginVersion = versionOf(path);
    const targetVersion = versionOf(target);
    if (pluginVersion !== targetVersion) {
      skipped.push({ name, reason: `版本不一致（插件 ${pluginVersion} vs 宿主 ${targetVersion}）` });
      continue;
    }
    repoint.push({ name, target: relative(scope, target) });
  }
  return { entry, profileDir, repoint, already, skipped };
}

function saveBackup(checkoutRoot: string): void {
  const scope = join(checkoutRoot, 'node_modules', '@deepseek-ai');
  const file = join(checkoutRoot, '.workbench', 'dep-links-backup', 'dsh-runtime-links.json');
  mkdirSync(dirname(file), { recursive: true });
  const prior = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>)
    : {};
  const entries: Record<string, string> = { ...prior };
  for (const name of readdirSync(scope)) {
    const path = join(scope, name);
    if (!lstatSync(path).isSymbolicLink()) continue;
    // Keep the first recorded target so --restore returns to the install default.
    entries[name] ??= readlinkSync(path);
  }
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
}

/**
 * Align shared packages with the profile, falling back to the CLI installation
 * only for packages the profile does not provide. Reject unresolved identity
 * conflicts before changing links or stopping an existing host.
 */
export function alignDshDeps(entry = resolveHostEntry(), options: AlignOptions = {}): AlignPlan {
  const checkoutRoot = options.checkoutRoot ?? root;
  const plan = planAlign(entry, options);
  const conflicts = plan.skipped.filter(item => item.reason !== '宿主无法解析该包');
  if (conflicts.length) throw new Error(`开发依赖无法与 Web profile 对齐：${conflicts.map(item => `${item.name}：${item.reason}`).join('；')}。现有宿主未停止。`);
  if (plan.repoint.length === 0) return plan;
  saveBackup(checkoutRoot);
  for (const item of plan.repoint) {
    const path = join(checkoutRoot, 'node_modules', '@deepseek-ai', item.name);
    rmSync(path, { recursive: true, force: true });
    symlinkSync(item.target, path);
  }
  return plan;
}

function printPlan(plan: AlignPlan, dryRun: boolean): void {
  console.log(`宿主运行时：${plan.entry}`);
  console.log(`Web profile：${plan.profileDir}`);
  console.log(`已指向宿主：${plan.already.length}    需要改指：${plan.repoint.length}${dryRun ? '（dry-run，未修改）' : ''}`);
  for (const item of plan.repoint) console.log(`  ${item.name} -> ${item.target}`);
  if (plan.skipped.length) {
    console.log('跳过：');
    for (const item of plan.skipped) console.log(`  ${item.name}：${item.reason}`);
  }
}

function restore(): void {
  if (!existsSync(backupFile)) throw new Error(`找不到备份：${backupFile}`);
  const entries = JSON.parse(readFileSync(backupFile, 'utf8')) as Record<string, string>;
  let count = 0;
  for (const [name, target] of Object.entries(entries)) {
    const path = join(pluginScope, name);
    if (!existsSync(dirname(path))) continue;
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);
    count += 1;
  }
  console.log(`已还原 ${count} 个原始符号链接`);
}

if (import.meta.main) {
  const mode = process.argv.includes('--dry-run') ? 'dry' : process.argv.includes('--restore') ? 'restore' : 'apply';
  if (mode === 'restore') {
    restore();
  } else if (mode === 'dry') {
    printPlan(planAlign(resolveHostEntry()), true);
  } else {
    const plan = alignDshDeps();
    printPlan(plan, false);
    if (plan.repoint.length) console.log(`\n已改指 ${plan.repoint.length} 个包；原链接记录在 ${relative(root, backupFile)}`);
  }
}
