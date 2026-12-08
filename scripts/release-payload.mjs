/** One release boundary for plugin archives, desktop resources and Worka updates. */
import { chmod, cp, lstat, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { auditReleasePayload, stripReleaseMaps } from './release-audit.mjs';
import { verifyBundledRuntime } from '../providers/wechat/runtime/verify-release.mjs';

export const AUTHORING_DOCS = Object.freeze([
  'note-first-use', 'note-background', 'note-sharing', 'providers', 'file-memory', 'updates',
].map(name => `docs/${name}.md`));
export const NOTE_TEMPLATES = Object.freeze([
  'reference-note', 'todo-note', 'starter-note', 'weather-note', 'execution-list-note',
  'official-desktop', 'candidate-preview', 'feature-progress',
  'skill-connections', 'preview-project', 'mascot-studio', 'worka-weekly-note', 'file-cabinet', 'pinned-card',
]);
export const AUTHORING_TOOLS = Object.freeze([
  'merge-update.mjs', 'plugin-manifest.mjs', 'prepare-note.mjs',
]);
const AUTHORING_TOOL_PATHS = AUTHORING_TOOLS.map(name => `skills/workbench/scripts/${name}`);
export const AUTHORING_EXAMPLES = Object.freeze([
  'skills/workbench/references/component-examples.tsx',
]);
const WORKBENCH_SKILL_FILES = Object.freeze([
  'skills/workbench/SKILL.md', 'skills/workbench/repository-install.md', 'skills/workbench/update.md', 'skills/workbench/initialization.md',
  'skills/workbench/execution.md', 'skills/workbench/tool-hints.md',
  'skills/workbench/references/localization.md', 'skills/workbench/references/note-ui.md', 'skills/workbench/references/workflows.md',
  'skills/workbench/references/components.md', ...AUTHORING_EXAMPLES,
  'skills/workbench/scripts/merge-update.d.mts', 'skills/workbench/scripts/plugin-manifest.d.mts',
  'skills/workbench/scripts/prepare-note.d.mts', ...AUTHORING_TOOL_PATHS,
]);
export const RELEASE_FILES = Object.freeze([
  'dist', 'cordis.patch.yml', ...WORKBENCH_SKILL_FILES,
  ...NOTE_TEMPLATES.map(name => `templates/${name}`), 'templates/README.md',
  'sdk/runtime', 'sdk/react', 'sdk/ui', 'AUTHORING.md', ...AUTHORING_DOCS,
  'design/index.md', 'design/foundations.md', 'design/language.md',
  'design/components.md', 'design/responsive.md', 'design/themes',
  'docs/design/workbench-components.md',
  'plugins/feature-tracker/runtime/SKILL.md',
  'plugins/feature-tracker/runtime/references', 'plugins/feature-tracker/runtime/assets',
  'vendor/qrcode/LICENSE', 'vendor/qrcode/dijkstrajs-LICENSE.md',
  'LICENSE',
]);
// Development SDK manifests still point at editable source. Direct root packing is
// blocked, but its file list remains narrow as an additional --ignore-scripts guard.
export const ROOT_RELEASE_FILES = Object.freeze(RELEASE_FILES.filter(path => !path.startsWith('sdk/') && path !== 'plugins/feature-tracker/runtime/assets' && !AUTHORING_TOOL_PATHS.includes(path)));
const ignored = /(?:^|\/)(?:node_modules|\.sdk|\.build|\.cache|\.git|\.DS_Store|\.dsh-tailwind[^/]*\.css|\.env(?:\.[^/]*)?)(?:\/|$)|\.map$/i;
export function isReleasePath(path) {
  if (ignored.test(path)) return false;
  return path === 'package.json' || /^README(?:\.[^/]*)?$/i.test(path)
    || RELEASE_FILES.some(prefix => path === prefix || path.startsWith(prefix + '/'));
}
export function productionManifest(manifest) {
  const { devDependencies, scripts, workspaces, trustedDependencies, ...production } = manifest;
  return { ...production, files: [...RELEASE_FILES] };
}
/** Generated software is shared by App users; never carry a builder's private umask or stale upstream timestamps into the release. */
export async function normalizeReleasePermissions(path, now = new Date()) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  await chmod(path, info.isDirectory() || info.mode & 0o111 ? 0o755 : 0o644);
  if (info.isDirectory()) for (const entry of await readdir(path)) await normalizeReleasePermissions(resolve(path, entry), now);
  await utimes(path, now, now);
}
async function currentWebChunks(root) {
  try {
    const metadata = JSON.parse(await readFile(resolve(root, 'dist/web/pwa-assets.json'), 'utf8'));
    const allowed = new Set();
    for (const item of metadata.assets ?? []) {
      if (typeof item?.url === 'string' && item.url.startsWith('/workbench/')) {
        const name = item.url.slice('/workbench/'.length);
        allowed.add(`dist/web/${name}`);
        allowed.add(`dist/web/${name}.br`);
      }
    }
    return allowed.size ? allowed : undefined;
  } catch { return undefined; }
}
async function copyResource(root, stage, name) {
  const source = resolve(root, name);
  const activeChunks = name === 'dist' ? await currentWebChunks(root) : undefined;
  await cp(source, resolve(stage, name), { recursive: true, errorOnExist: true,
    filter: async path => {
      const rel = relative(root, path).replaceAll('\\', '/');
      if (/\.map$/i.test(rel) && /^(?:templates\/[^/]+\/|dist\/official\/[^/]+\/source\/)/.test(rel)) throw new Error(`Editable note source contains a source map: ${rel}`);
      if (ignored.test(rel) || rel === 'dist/sdk' || rel.startsWith('dist/sdk/') || rel === 'dist/authoring-tools' || rel.startsWith('dist/authoring-tools/')) return false;
      if (activeChunks && /^dist\/web\/chunk-[A-Za-z0-9_-]{8,64}\.(?:js|css)(?:\.br)?$/.test(rel) && !activeChunks.has(rel)) return false;
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Release input cannot be a symlink: ${rel}`);
      return true;
    },
  });
}
async function validateAuthoringTools(root) {
  async function inspect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name), local = relative(root, path).replaceAll('\\', '/');
      if (entry.isSymbolicLink()) throw new Error(`Authoring source cannot contain symlinks: ${local}`);
      if (entry.isDirectory()) await inspect(path);
      else if (/\.(?:[cm]?js|jsx|[mc]?ts|tsx)$/i.test(local) && !/\.d\.(?:[mc]?ts)$/i.test(local) && !AUTHORING_TOOL_PATHS.includes(local) && !AUTHORING_EXAMPLES.includes(local)) {
        throw new Error(`Unexpected executable authoring source: ${local}`);
      }
    }
  }
  await inspect(resolve(root, 'skills/workbench'));
  const output = await readdir(resolve(root, 'dist/authoring-tools'), { withFileTypes: true });
  if (output.some(entry => !entry.isFile()) || JSON.stringify(output.map(entry => entry.name).sort()) !== JSON.stringify([...AUTHORING_TOOLS].sort())) {
    throw new Error('Compiled authoring tool inventory must exactly match the release allowlist');
  }
}

function contains(parent, path) {
  const child = relative(parent, path).replaceAll('\\', '/');
  return child === '' || child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}
/** Refuse a Worka release unless its WeChat provider carries its exact pinned runtime. */
export const verifyBundledWechatRuntime = verifyBundledRuntime;
/** Only our known generated desktop directory is eligible for destructive reset. */
async function validateStageDestination(root, stage) {
  const desktopStage = resolve(root, 'apps/desktop/.runtime/worka');
  const reset = stage === desktopStage;
  if (contains(stage, root) || contains(root, stage) && !reset) throw new Error('Release stage cannot replace the checkout or source directories');
  const systemTemp = resolve(tmpdir());
  if (stage === systemTemp) throw new Error('Release stage cannot replace the system temporary directory');
  // macOS may expose its system temp root through /var -> /private/var. Trust the
  // OS-provided temp base, but never follow a caller-created link beneath it.
  const boundary = contains(systemTemp, stage) ? systemTemp : undefined;
  let cursor = stage;
  while (cursor !== boundary) {
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) throw new Error(`Release stage path cannot contain symlinks: ${cursor}`);
      if (!info.isDirectory()) throw new Error(`Release stage path must be a directory: ${cursor}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!reset) {
    try { if ((await readdir(stage)).length) throw new Error('Release stage must be a new or empty directory outside the checkout'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return reset;
}

/** Build first. Stage only generated SDK packages, never their source manifests. */
export async function stageReleasePayload(root, stage) {
  root = resolve(root); stage = resolve(stage);
  const reset = await validateStageDestination(root, stage);
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  if (JSON.stringify(manifest.files) !== JSON.stringify(ROOT_RELEASE_FILES)) throw new Error('package.json files drifted from the shared release policy');
  const wechatRuntime = manifest.name === '@realiz3r/worka'
    ? await verifyBundledWechatRuntime(resolve(root, 'dist/providers/wechat/runtime')) : undefined;
  await validateAuthoringTools(root);
  if (reset) await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  for (const entry of ROOT_RELEASE_FILES) await copyResource(root, stage, entry);
  for (const name of AUTHORING_TOOLS) {
    await cp(resolve(root, 'dist/authoring-tools', name), resolve(stage, 'skills/workbench/scripts', name));
  }
  await mkdir(resolve(stage, 'plugins/feature-tracker/runtime/assets'), { recursive: true });
  await cp(resolve(root, 'dist/feature-tracker/assets'), resolve(stage, 'plugins/feature-tracker/runtime/assets'), { recursive: true });
  for (const sdk of ['runtime', 'react', 'ui']) {
    const source = resolve(root, 'dist/sdk', sdk);
    const pkg = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'));
    if (JSON.stringify(pkg).includes('./src/')) throw new Error(`SDK ${sdk} still exports implementation source`);
    await cp(source, resolve(stage, 'sdk', sdk), { recursive: true });
  }
  await writeFile(resolve(stage, 'package.json'), JSON.stringify(productionManifest(manifest), null, 2) + '\n');
  const declaration = resolve(stage, 'skills/workbench/scripts/plugin-manifest.d.mts');
  await writeFile(declaration, (await readFile(declaration, 'utf8')).replaceAll('sdk/runtime/src/note-metadata', 'sdk/runtime/types/note-metadata'));
  await writeFile(resolve(stage, 'README.md'), `# Worka\n\nWorka provides notes, tools and ongoing agent work for DeepSeek Harness.\n\nThis production package includes compiled Worka and SDK code, editable official note templates, and local authoring guides. Start with [AUTHORING.md](AUTHORING.md), [templates](templates/README.md), and the [Worka skill](skills/workbench/SKILL.md). Use the [update guide](docs/updates.md) when upgrading existing installations.\n\nImplementation source and source maps are intentionally excluded. JavaScript still runs on the user's computer and is not a secrecy boundary. Build a release from a checkout with bun run pack.\n\n[License](LICENSE). Third-party licenses and provenance are retained in dist/third-party and vendor.\n`);
  // Keep local authoring references useful without importing engineering reports.
  // Executable editable note source stays byte-for-byte.
  for (const name of ['AUTHORING.md', ...AUTHORING_DOCS, 'docs/design/workbench-components.md', 'design/components.md']) {
    const path = resolve(stage, name), source = await readFile(path, 'utf8');
    const installed = source
      .replaceAll('sdk/runtime/src/preview-runner.mjs', 'sdk/runtime/dist/preview-runner.mjs')
      .replaceAll('sdk/runtime/src/preview-project.mjs', 'sdk/runtime/dist/preview-project.mjs')
      .replaceAll('sdk/runtime/src/preview-spec.ts', 'sdk/runtime/types/preview-spec.d.ts')
      .replaceAll('sdk/runtime/src/scrollbars.css', 'sdk/runtime/dist/scrollbars.css')
      .replaceAll('sdk/runtime/src/control-selection.css', 'sdk/runtime/dist/control-selection.css')
      .replaceAll('sdk/runtime/src/design-tokens.css', 'sdk/runtime/dist/design-tokens.css')
      .replaceAll('sdk/runtime/src/design-kit.css', 'sdk/runtime/dist/design-kit.css')
      .replaceAll('SDK 源码在 `sdk/runtime/src/components.ts`', 'SDK 类型契约在 `sdk/runtime/types/components.d.ts`')
      .replaceAll('`sdk/react/src/note-icon.tsx`', '`@dsh-workbench/react`（类型见 `sdk/react/types/note-icon.d.ts`）');
    const text = installed.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
      if (/^(?:[a-z]+:|#|\/)/i.test(href)) return match;
      const [target] = href.split('#');
      const local = relative(stage, resolve(dirname(path), target)).replaceAll('\\', '/');
      if (isReleasePath(local)) return match;
      return `${label} (source checkout only; not included in this package)`;
    });
    if (text !== source) await writeFile(path, text);
  }
  await stripReleaseMaps(stage);
  await normalizeReleasePermissions(stage);
  await auditReleasePayload(stage, { workaRoot: true, trustedWechatRuntimeSha256: wechatRuntime?.release.sha256 });
  return stage;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--reject-root-pack')) {
    // Bun also runs prepack as the pre-hook of `bun run pack`. Its command is
    // run-script there, while `bun pm pack` and `npm pack` both report pack.
    if (process.env.npm_command !== 'run-script') throw new Error('Direct root packing is disabled: use bun run pack to build and audit the shared production payload.');
  } else {
    const [root, stage] = process.argv.slice(2);
    if (!root || !stage) throw new Error('Usage: node scripts/release-payload.mjs <checkout> <empty-stage>');
    await stageReleasePayload(root, stage);
  }
}
