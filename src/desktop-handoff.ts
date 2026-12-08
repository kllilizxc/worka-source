import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { missingBindingNames, missingConfigFields, noteConfigRef, type BindingContract, type NotePrerequisite, type NoteReadiness } from '@dsh-workbench/runtime/internal';
import type { Caller } from './application/contracts';
import type { CoreStore } from './core/store';
import type { JsonValue, NoteRecord } from './core/types';
import type { DesktopTemplate } from './desktop-template';
import { activeExecutableContract, readableExecutableContract } from './note-capabilities';
import { readHomeSettings } from './home-settings';
import { reserveHomeWorkerReply } from './home-worker-reply';
import { modelConfigReady, requiredConfigFields } from './note-config';
import { deliverInitialization, missingPrerequisites, noteInitializationRef, type InitializationPacePorts, type InitializationWritePorts, type NoteInitializationRecord } from './note-initialization';
import { parseNotePublication } from './note-publication';
import { noteReadiness, type NoteReadinessCapabilities } from './note-readiness';
import { placeHandoffBubble } from './session-bubble-placement';
import { SerialLanes } from './execution/serial-lanes';

export const DESKTOP_HANDOFF_FILE = 'HANDOFF.md';
const handoffLanes = new WeakMap<CoreStore, SerialLanes>();

interface HandoffPathHint {
  field: string;
  sanitized: string;
  kind: 'dir' | 'file' | 'missing';
  landmarks: string[];
  sharedRoot?: string;
}

interface HandoffVenvHint {
  field: string;
  packages: string[];
}

interface ExportedNoteSummary {
  key: string;
  name: string;
  noteId: string;
  sourcePath?: string;
  requiredConfig: readonly string[];
  actionRequiredBindings: ReadonlySet<string>;
  configDefaults: Record<string, JsonValue>;
  liveConfig: Record<string, unknown>;
  bindings?: Readonly<Record<string, BindingContract>>;
  capabilities: string[];
  prerequisites: { name: string; connection?: string; optional?: boolean }[];
  onboarding?: { title?: string; description?: string; steps?: string[] };
  bundledAssets: Record<string, string>;
  venvHints: HandoffVenvHint[];
  pathHints: HandoffPathHint[];
  scalarHints: Record<string, string>;
  unusedRequiredFields: string[];
}

function toPosix(value: string): string {
  return value.split(sep).join('/');
}

function sanitizeDisplayPath(raw: string, home: string, dataRoot: string, projectDir?: string): string {
  const normalized = resolve(raw);
  if (projectDir && (normalized === projectDir || normalized.startsWith(projectDir + sep))) {
    return `<desktop>/${toPosix(relative(projectDir, normalized))}`;
  }
  if (normalized === dataRoot || normalized.startsWith(dataRoot + sep)) {
    return `<worka-data>/${toPosix(relative(dataRoot, normalized))}`;
  }
  if (normalized === home || normalized.startsWith(home + sep)) {
    return `~/${toPosix(relative(home, normalized))}`;
  }
  return `<host-path>/${basename(normalized)}`;
}

function looksLikePath(value: string): boolean {
  if (/^worka:/i.test(value.trim())) return false;
  return value.startsWith('/') || value.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(value);
}

function looksSensitiveField(field: string): boolean {
  return /secret|token|password|passwd|apikey|api_key|credential|cookie|private/i.test(field);
}

async function inspectVenvPackages(pythonBinary: string): Promise<string[] | undefined> {
  const binDir = dirname(pythonBinary);
  if (basename(binDir) !== 'bin') return undefined;
  const venvRoot = dirname(binDir);
  const cfg = await readFile(resolve(venvRoot, 'pyvenv.cfg'), 'utf8').catch(() => undefined);
  if (cfg === undefined) return undefined;
  const libDir = resolve(venvRoot, 'lib');
  const pyDirs = await readdir(libDir).catch(() => [] as string[]);
  const packages = new Set<string>();
  const skip = new Set(['pip', 'setuptools', 'wheel']);
  for (const pyDir of pyDirs) {
    if (!pyDir.startsWith('python')) continue;
    const sitePackages = resolve(libDir, pyDir, 'site-packages');
    const entries = await readdir(sitePackages).catch(() => [] as string[]);
    for (const entry of entries) {
      const match = /^([A-Za-z0-9_.-]+)-\d[^/]*\.dist-info$/.exec(entry);
      if (!match) continue;
      const pkg = match[1]!.replaceAll('_', '-').toLowerCase();
      if (!skip.has(pkg)) packages.add(pkg);
    }
  }
  return [...packages].sort().slice(0, 24);
}

async function inspectLandmarks(targetPath: string, kind: 'dir' | 'file'): Promise<string[]> {
  if (kind === 'file') return [basename(targetPath)];
  const entries = await readdir(targetPath).catch(() => [] as string[]);
  const notable = entries.filter(name =>
    ['README.md', 'index.md', 'SKILL.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'skills', 'docs', 'src', 'script', 'scripts'].includes(name),
  );
  return notable.slice(0, 6);
}

function candidateSharedRoot(absPath: string, home: string, resolvedDataRoot: string, resolvedProjDir?: string): string | undefined {
  if (absPath === resolvedDataRoot || absPath.startsWith(resolvedDataRoot + sep)) return undefined;
  if (resolvedProjDir && (absPath === resolvedProjDir || absPath.startsWith(resolvedProjDir + sep))) return undefined;
  if (!absPath.startsWith(home + sep)) return undefined;
  const rel = toPosix(relative(home, absPath));
  const parts = rel.split('/').filter(Boolean);
  if (parts.length >= 2 && ['Code', 'Projects', 'Documents', 'Work', 'Developer', 'workspace', 'repos'].includes(parts[0]!)) {
    return `~/${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 1 && !parts[0]!.startsWith('.')) {
    return `~/${parts[0]}`;
  }
  return undefined;
}

export interface BuildDesktopHandoffInput {
  desktopId: string;
  desktopName: string;
  projectDirectory?: string;
  dataRoot: string;
  template: DesktopTemplate;
  noteIds: Readonly<Record<string, string>>;
  core: Pick<CoreStore, 'getNote' | 'readRecord'>;
  readArchiveBytes?: (path: string) => Buffer | undefined;
  includeData?: boolean;
  hasExtensionContentExport?: (name: string) => boolean;
}

/**
 * Inspect live note configurations, schemas, bundled scripts, venvs, and shared
 * directory roots on the exporting host to produce a sanitized `HANDOFF.md` for
 * the recipient's single-session import coordinator.
 */
export async function buildDesktopHandoffMarkdown(input: BuildDesktopHandoffInput): Promise<string> {
  const home = homedir();
  const resolvedDataRoot = resolve(input.dataRoot);
  const resolvedProjDir = input.projectDirectory ? resolve(input.projectDirectory) : undefined;
  const summaries: ExportedNoteSummary[] = [];
  const rootConsumers = new Map<string, Set<string>>();

  for (const templateNote of input.template.notes) {
    const noteId = input.noteIds[templateNote.key];
    if (!noteId) continue;
    const noteRow = await input.core.getNote(noteId);
    if (!noteRow) continue;
    const note = noteRow.value;
    const contract = activeExecutableContract(note) ?? readableExecutableContract(note);
    const requiredConfig = requiredConfigFields(note);
    const actionRequiredBindings = new Set((contract?.actions ?? []).flatMap(a => a.requiresBindings ?? []));
    const declaredBindings = contract?.model?.bindings;
    const configDefaults = (contract?.model?.config?.defaults ?? {}) as Record<string, JsonValue>;
    const liveConfig = (await input.core.readRecord<Record<string, unknown>>('states', noteConfigRef(noteId)))?.value ?? {};
    const exportedInitialConfig = (templateNote.initialConfig ?? {}) as Record<string, unknown>;

    let capabilities: string[] = [];
    let prerequisites: ExportedNoteSummary['prerequisites'] = [];
    let onboarding: ExportedNoteSummary['onboarding'];
    const prefix = templateNote.source && !templateNote.source.repository
      ? (templateNote.source.path === '.' ? '' : `${templateNote.source.path}/`)
      : undefined;
    const readNoteFile = async (fileName: string): Promise<string | undefined> => {
      if (prefix !== undefined && input.readArchiveBytes) {
        const bytes = input.readArchiveBytes(prefix + fileName);
        if (bytes) return bytes.toString('utf8');
      }
      const dir = typeof note.activeDirectory === 'string' ? note.activeDirectory : note.codePath;
      if (!dir) return undefined;
      return readFile(resolve(dir, fileName), 'utf8').catch(() => undefined);
    };

    const rawSourceJson = await readNoteFile('worka-source.json');
    if (rawSourceJson) {
      try { capabilities = (JSON.parse(rawSourceJson) as { capabilities?: string[] }).capabilities ?? []; } catch {}
    }
    if (contract?.resources) {
      const capSet = new Set(capabilities);
      for (const req of contract.resources) {
        const provider = /^extension\.([^.]+)\./.exec(req.name)?.[1];
        if (provider) capSet.add(provider);
      }
      capabilities = [...capSet];
    }
    const rawNoteJson = await readNoteFile('worka-note.json');
    let authoredFiles: string[] = [];
    if (rawNoteJson) {
      try {
        const parsedNoteJson = JSON.parse(rawNoteJson) as { files?: string[] };
        if (Array.isArray(parsedNoteJson.files)) authoredFiles = parsedNoteJson.files;
        const pub = parseNotePublication(parsedNoteJson);
        prerequisites = (pub.prerequisites ?? []).map(p => ({
          name: p.name,
          ...(p.connection ? { connection: p.connection } : {}),
          ...(p.optional ? { optional: true } : {}),
        }));
        onboarding = pub.onboarding;
      } catch {}
    }

    const unusedRequiredFields: string[] = [];
    if (requiredConfig.length > 0 && authoredFiles.length > 0) {
      const runtimeSourceFiles = authoredFiles.filter(f =>
        /\.(?:[cm]?[jt]sx?)$/.test(f) &&
        f !== 'model.ts' &&
        !f.endsWith('.d.ts') &&
        !f.startsWith('worka-prebuilt/'),
      );
      if (runtimeSourceFiles.length > 0) {
        const combinedRuntimeSource = (await Promise.all(runtimeSourceFiles.map(f => readNoteFile(f)))).filter(Boolean).join('\n');
        if (combinedRuntimeSource) {
          for (const reqField of requiredConfig) {
            if (!new RegExp(`\\b${reqField.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(combinedRuntimeSource)) {
              unusedRequiredFields.push(reqField);
            }
          }
        }
      }
    }

    const noteDirs = [note.codePath, typeof note.activeDirectory === 'string' ? note.activeDirectory : undefined]
      .filter((d): d is string => Boolean(d))
      .map(d => resolve(d));

    const bundledAssets: Record<string, string> = {};
    const venvHints: HandoffVenvHint[] = [];
    const seenVenvs = new Set<string>();
    const pathHints: HandoffPathHint[] = [];
    const seenPaths = new Set<string>();
    const scalarHints: Record<string, string> = {};

    const recordPathHint = (hint: HandoffPathHint) => {
      const dedupeKey = `${hint.field}::${hint.sanitized}`;
      if (seenPaths.has(dedupeKey)) return;
      seenPaths.add(dedupeKey);
      pathHints.push(hint);
    };

    const inspectValue = async (field: string, val: unknown, depth = 0): Promise<boolean> => {
      if (depth > 5 || val === null || val === undefined) return false;
      if (looksSensitiveField(field)) {
        scalarHints[field] = '敏感凭据/账号标识（需在目标机通过 Keychain 或受控输入配置）';
        return true;
      }
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        if (!looksLikePath(trimmed)) {
          if (depth === 0) {
            if (/keychain/i.test(field)) {
              scalarHints[field] = `Keychain 项名称参考：\`${trimmed.slice(0, 80)}\``;
            } else if (!/@/.test(trimmed) && trimmed.length <= 64) {
              scalarHints[field] = `示例格式/类型：字符串`;
            } else {
              scalarHints[field] = `账号或实例专属标识（需在目标机确认）`;
            }
          }
          return false;
        }
        const abs = trimmed.startsWith('~/') ? resolve(home, trimmed.slice(2)) : resolve(trimmed);
        const insideNote = noteDirs.find(dir => abs.startsWith(dir + sep));
        if (insideNote) {
          if (depth === 0) bundledAssets[field] = toPosix(relative(insideNote, abs));
          return true;
        }
        if (resolvedProjDir && abs.startsWith(resolvedProjDir + sep)) {
          const relFromDesktop = toPosix(relative(resolvedProjDir, abs));
          const memberPrefix = templateNote.source && !templateNote.source.repository ? `${templateNote.source.path}/` : `notes/${templateNote.key}/`;
          if (relFromDesktop.startsWith(memberPrefix)) {
            if (depth === 0) bundledAssets[field] = relFromDesktop.slice(memberPrefix.length);
            return true;
          }
        }
        const venvPkgs = await inspectVenvPackages(abs);
        if (venvPkgs !== undefined) {
          const venvKey = `${field}::${venvPkgs.join(',')}`;
          if (!seenVenvs.has(venvKey)) {
            seenVenvs.add(venvKey);
            venvHints.push({ field, packages: venvPkgs });
          }
          return true;
        }
        const st = await lstat(abs).catch(() => undefined);
        const kind: 'dir' | 'file' | 'missing' = st?.isDirectory() ? 'dir' : st?.isFile() ? 'file' : 'missing';
        const landmarks = kind === 'missing' ? [] : await inspectLandmarks(abs, kind);
        const sharedRoot = candidateSharedRoot(abs, home, resolvedDataRoot, resolvedProjDir);
        if (sharedRoot) {
          let set = rootConsumers.get(sharedRoot);
          if (!set) rootConsumers.set(sharedRoot, set = new Set());
          set.add(`${templateNote.name}.${field}`);
        }
        recordPathHint({
          field,
          sanitized: sanitizeDisplayPath(abs, home, resolvedDataRoot, resolvedProjDir),
          kind,
          landmarks,
          ...(sharedRoot ? { sharedRoot } : {}),
        });
        return true;
      }
      if (Array.isArray(val) && val.length > 0) {
        let foundPath = false;
        for (const elem of val.slice(0, 24)) {
          if (await inspectValue(field, elem, depth + 1)) foundPath = true;
        }
        if (!foundPath && depth === 0) {
          scalarHints[field] = `列表配置（共 ${val.length} 项，需在目标机添加）`;
        } else if (foundPath) {
          delete scalarHints[field];
        }
        return foundPath;
      }
      if (typeof val === 'object') {
        let foundPath = false;
        for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>).slice(0, 24)) {
          if (looksSensitiveField(subKey)) continue;
          if (await inspectValue(field, subVal, depth + 1)) foundPath = true;
        }
        return foundPath;
      }
      return false;
    };

    if (declaredBindings) {
      const capSet = new Set(capabilities);
      for (const [bKey, bDef] of Object.entries(declaredBindings)) {
        if (bDef.kind === 'service') {
          capSet.add(bDef.service);
          if (bDef.statusResource && !prerequisites.some(p => p.name === bDef.statusResource)) {
            prerequisites.push({
              name: bDef.statusResource,
              ...(bDef.connection ? { connection: bDef.connection } : {}),
              ...(bDef.optional ? { optional: true } : {}),
            });
          }
        } else if (bDef.kind === 'secret') {
          if (!bDef.optional || actionRequiredBindings.has(bKey) || Object.hasOwn(liveConfig, bKey)) {
            scalarHints[bKey] = `安全凭据引用 \`${bDef.credentialRef}\`${bDef.description ? `（${bDef.description}）` : ''}（需在目标机通过 Keychain 或受控输入配置）`;
          }
        } else if (bDef.kind === 'path' && !Object.hasOwn(liveConfig, bKey) && (!bDef.optional || actionRequiredBindings.has(bKey))) {
          recordPathHint({
            field: bKey,
            sanitized: '<待绑定本机路径>',
            kind: bDef.targetKind,
            landmarks: [...(bDef.landmarks ?? [])],
          });
        }
      }
      capabilities = [...capSet];
    }

    const requiredSet = new Set(requiredConfig);
    const configKeys = new Set([
      ...requiredConfig,
      ...Object.keys(declaredBindings ?? {}),
      ...Object.keys(liveConfig).filter(k => k !== 'connections'),
    ]);
    for (const field of configKeys) {
      if (declaredBindings?.[field]?.kind === 'note') continue; // Deterministically rewritten across desktops
      const isExportedPortable = Object.hasOwn(exportedInitialConfig, field) && !declaredBindings?.[field];
      // Portable scalars already preserved in `initialConfig` need no handoff entry unless required setup still blocks.
      if (isExportedPortable && !requiredSet.has(field)) continue;
      if (Object.hasOwn(liveConfig, field)) await inspectValue(field, liveConfig[field]);
      const declaredPath = declaredBindings?.[field];
      if (declaredPath?.kind === 'path' && declaredPath.landmarks?.length) {
        for (let i = 0; i < pathHints.length; i++) {
          if (pathHints[i]!.field === field) {
            pathHints[i] = {
              ...pathHints[i]!,
              landmarks: [...new Set([...declaredPath.landmarks, ...pathHints[i]!.landmarks])].slice(0, 10),
            };
          }
        }
      }
    }

    summaries.push({
      key: templateNote.key,
      name: templateNote.name,
      noteId,
      sourcePath: templateNote.source?.path,
      requiredConfig,
      actionRequiredBindings,
      configDefaults,
      liveConfig,
      ...(declaredBindings ? { bindings: declaredBindings } : {}),
      capabilities,
      prerequisites,
      onboarding,
      bundledAssets,
      venvHints,
      pathHints,
      scalarHints,
      unusedRequiredFields,
    });
  }

  const hasRequiredExternalBinding = (s: ExportedNoteSummary) =>
    Object.entries(s.bindings ?? {}).some(([k, b]) =>
      (b.kind === 'path' || b.kind === 'secret') && (!b.optional || s.actionRequiredBindings.has(k)),
    );
  // Zero-silent-drop invariant: any note with required setup OR stripped local paths/venvs/assets MUST enter `setupNotes`.
  const needsSetup = (s: ExportedNoteSummary) =>
    s.requiredConfig.length > 0
    || s.prerequisites.some(p => !p.optional)
    || hasRequiredExternalBinding(s)
    || Object.keys(s.bundledAssets).length > 0
    || s.venvHints.length > 0
    || s.pathHints.length > 0;
  const readyNotes = summaries.filter(s => !needsSetup(s));
  const setupNotes = summaries.filter(needsSetup);
  const sharedRoots = [...rootConsumers.entries()].filter(([, consumers]) => consumers.size >= 2);

  const lines: string[] = [
    `# 桌面迁移与环境交接单（${input.desktopName}）`,
    '',
    '> 本文件由导出端根据桌面配置契约与脱敏目录特征生成，供导入端单个桌面协调会话一次性完成环境发现、依赖准备与合并询问。',
    '',
    '## 一、总体概览',
    '',
    `- 便笺总数：${summaries.length}（即开即用 ${readyNotes.length} 张，需环境适配/连接授权 ${setupNotes.length} 张）`,
    readyNotes.length ? `- 即开即用便笺：${readyNotes.map(n => `「${n.name}」(\`${n.key}\`)`).join('、')}` : '- 即开即用便笺：无',
    '',
  ];

  if (sharedRoots.length > 0) {
    lines.push('## 二、跨便笺共享的本地根目录（找到一处即可同时绑定多张便笺）', '');
    for (const [root, consumers] of sharedRoots) {
      lines.push(`- **\`${root}\`**（目录名特征：\`${posix.basename(root)}\`）→ 关联字段：${[...consumers].join('、')}`);
    }
    lines.push('');
  }

  if (setupNotes.length > 0) {
    lines.push('## 三、待适配便笺与补齐方式', '');
    for (const item of setupNotes) {
      lines.push(`### ${item.name}（templateKey: \`${item.key}\`）`);
      if (item.capabilities.length) {
        lines.push(`- 依赖宿主后台能力：${item.capabilities.map(c => `\`${c}\``).join('、')}`);
      }
      for (const pre of item.prerequisites) {
        lines.push(`- 外部连接状态资源：\`${pre.name}\`${pre.optional ? '（可选）' : '（必需）'}${pre.connection ? `，连接别名 \`${pre.connection}\`` : ''}`);
      }
      if (item.requiredConfig.length) {
        lines.push(`- 必填配置项：${item.requiredConfig.map(c => `\`${c}\``).join('、')}`);
      }
      if (item.bindings) {
        const externalKeys = Object.entries(item.bindings)
          .filter(([, b]) => b.kind === 'path' || b.kind === 'secret')
          .map(([k, b]) => {
            const actionReq = item.actionRequiredBindings.has(k);
            const tag = actionReq ? '，动作执行必需' : b.optional ? '，可选' : '';
            return `\`${k}\`（${b.kind}${tag}${b.description ? `：${b.description}` : ''}）`;
          });
        if (externalKeys.length) {
          lines.push(`- 声明式环境绑定（不阻塞界面预览，按需写入 config）：${externalKeys.join('、')}`);
        }
      }
      for (const unusedField of item.unusedRequiredFields) {
        lines.push(`- [未实际读取的旧字段] \`${unusedField}\` → 便笺运行与视图代码均未读取该字段；若目标机不存在原路径，导入端可直接将该便笺 \`model.ts\` 中的 \`${unusedField}\` 改为 \`.optional()\` 并激活以解除冷启动阻塞，无需询问用户索要原机文件`);
      }
      for (const [field, relAsset] of Object.entries(item.bundledAssets)) {
        lines.push(`- [包内自带脚本] \`${field}\` → \`${relAsset}\`（可直接绑定至当前便笺源码目录下的 \`${relAsset}\`，无需询问用户）`);
      }
      for (const venv of item.venvHints) {
        const pkgDesc = venv.packages.length ? `需安装包：${venv.packages.map(p => `\`${p}\``).join('、')}` : '标准 Python 3 虚拟环境';
        lines.push(`- [可自动创建虚拟环境] \`${venv.field}\` → Python 解释器路径（${pkgDesc}；目标机可直接用 \`uv venv\` 或 \`python3 -m venv\` 在工作台依赖目录静默创建并安装，无需打扰用户）`);
      }
      for (const hint of item.pathHints) {
        const kindLabel = hint.kind === 'dir' ? '本地文件夹' : hint.kind === 'file' ? '本地文件' : '本机路径或命令行工具';
        const landmarkText = hint.landmarks.length ? `，内部特征文件/子目录：${hint.landmarks.map(l => `\`${l}\``).join('、')}` : '';
        lines.push(`- [外部路径] \`${hint.field}\`（${kindLabel}）→ 原机位置形态 \`${hint.sanitized}\`${landmarkText}`);
      }
      for (const [field, desc] of Object.entries(item.scalarHints)) {
        lines.push(`- [参数说明] \`${field}\` → ${desc}`);
      }
      if (item.onboarding && (item.onboarding.description || item.onboarding.steps?.length)) {
        const steps = [item.onboarding.description, ...(item.onboarding.steps ?? [])].filter(Boolean).join('；');
        lines.push(`- 作者引导说明：${steps}`);
      }
      lines.push('');
    }
  }

  if (input.includeData) {
    const unexportedPluginDirs: Array<{ capability: string; sanitizedDir: string; notes: string[] }> = [];
    const consumersByCap = new Map<string, string[]>();
    for (const s of summaries) {
      for (const cap of s.capabilities) {
        if (!/^[a-z][a-z0-9-]*$/.test(cap)) continue;
        if (Object.hasOwn(input.template.extensionContent ?? {}, cap)) continue;
        if (input.hasExtensionContentExport?.(cap)) continue;
        const list = consumersByCap.get(cap) ?? [];
        list.push(`「${s.name}」(\`${s.key}\`)`);
        consumersByCap.set(cap, list);
      }
    }
    for (const [cap, consumers] of [...consumersByCap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const candidateDir = resolve(input.dataRoot, 'plugins', cap);
      const entries = await readdir(candidateDir).catch(() => [] as string[]);
      const businessEntries = entries.filter(name => !['snapshot.json', 'service.json', 'service.log', '.DS_Store'].includes(name));
      if (businessEntries.length > 0) {
        unexportedPluginDirs.push({
          capability: cap,
          sanitizedDir: sanitizeDisplayPath(candidateDir, home, input.dataRoot, input.projectDirectory ? resolve(input.projectDirectory) : undefined),
          notes: consumers,
        });
      }
    }
    if (unexportedPluginDirs.length > 0) {
      lines.push('## 附：未随包导出的外部插件本地目录', '');
      for (const item of unexportedPluginDirs) {
        lines.push(`- **\`${item.capability}\`**（关联便笺：${item.notes.join('、')}）→ 当前安装的插件版本尚未实现 \`exportContent\` 接口，原机存在本地插件数据目录 \`${item.sanitizedDir}\`；升级该插件后可随包导出，或手动将该目录中的业务文件同步至目标机对应目录（排除运行缓存快照）。`);
      }
      lines.push('');
    }
  }

  lines.push(
    '## 四、导入端执行约定',
    '',
    '1. 先在后台静默完成所有可确定性处理的项（包内自带脚本路径绑定、本机 `$PATH` 工具探测、Python 虚拟环境自动创建、按目录名与特征文件在常用目录如 `~/Code` / `~/Documents` 定位唯一匹配路径）。',
    '2. 将所有确实缺失的本地文件夹选择、个人偏好（如城市）或外部账号授权（如 Slack / 微信登录）**合并为单次提问**一次性向用户确认；用户暂不绑定的便笺保持安静待命，不要反复打扰。',
    '3. 每配好一张便笺，执行一次真实查询/读取核验；无连接前置项的便笺核验通过后调用 `note.initialization.complete({ noteId, verification })`。',
    '',
  );

  return lines.join('\n');
}

/** Parse `[包内自带脚本] \`field\` → \`relPath\`` entries from a desktop's `HANDOFF.md`. */
export function parseHandoffBundledAssets(markdown: string): Map<string, Record<string, string>> {
  const byTemplateKey = new Map<string, Record<string, string>>();
  let currentKey: string | undefined;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const header = /^###\s+.+templateKey:\s*`([\w-]+)`/.exec(rawLine.trim());
    if (header) {
      currentKey = header[1]!;
      continue;
    }
    if (!currentKey) continue;
    const match = /^-\s*\[包内自带脚本\]\s*`([^`]+)`\s*(?:→|->)\s*`([^`]+)`/.exec(rawLine.trim());
    if (match) {
      const field = match[1]!.trim();
      const rel = match[2]!.trim();
      if (field && rel && !isAbsolute(rel) && !rel.split('/').some(p => !p || p === '.' || p === '..')) {
        const map = byTemplateKey.get(currentKey) ?? {};
        map[field] = rel;
        byTemplateKey.set(currentKey, map);
      }
    }
  }
  return byTemplateKey;
}

/** Parse `[外部路径] \`field\`` and `[可自动创建虚拟环境] \`field\`` entries from `HANDOFF.md`. */
export function parseHandoffExternalFields(markdown: string): Map<string, string[]> {
  const byTemplateKey = new Map<string, Set<string>>();
  let currentKey: string | undefined;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const header = /^###\s+.+templateKey:\s*`([\w-]+)`/.exec(rawLine.trim());
    if (header) {
      currentKey = header[1]!;
      continue;
    }
    if (!currentKey) continue;
    const match = /^-\s*\[(?:外部路径|可自动创建虚拟环境)\]\s*`([^`]+)`/.exec(rawLine.trim());
    if (match) {
      const field = match[1]!.trim();
      if (field) {
        let set = byTemplateKey.get(currentKey);
        if (!set) byTemplateKey.set(currentKey, set = new Set());
        set.add(field);
      }
    }
  }
  return new Map([...byTemplateKey.entries()].map(([k, s]) => [k, [...s]]));
}

export interface DesktopImportHandoffPorts extends NoteReadinessCapabilities, InitializationWritePorts {
  core: CoreStore;
  desktops: import('./desktops').Desktops;
  engine?: import('./application/contracts').CodeEngine;
  native?: Partial<Pick<import('./harness').HarnessAdapter, 'modelCatalog' | 'interactions'>>;
  ensureHome?: import('./application/sessions').SessionApplication['ensureHome'];
  work: Map<string, Promise<unknown>>;
  initializationGuidance?(): string | undefined;
}

async function pathExists(candidate: string): Promise<boolean> {
  const expanded = candidate.startsWith('~/') ? resolve(homedir(), candidate.slice(2)) : candidate;
  if (!isAbsolute(expanded)) return false;
  return lstat(expanded).then(() => true, () => false);
}

function isPopulatedConfigValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

async function rewriteAndValidateSiblingValue(
  raw: JsonValue,
  siblingCodePath: string | undefined,
  targetCodePath: string | undefined,
  siblingId: string,
  depth = 0,
): Promise<{ ok: boolean; value: JsonValue }> {
  if (depth > 5 || raw === null || raw === undefined) return { ok: true, value: raw };
  if (typeof raw === 'string') {
    if (!looksLikePath(raw)) return { ok: true, value: raw };
    let candidate = raw;
    if (siblingCodePath && targetCodePath && raw.startsWith(siblingCodePath + sep)) {
      candidate = resolve(targetCodePath, relative(siblingCodePath, raw));
    } else if (raw.includes(`/notes/${siblingId}/`)) {
      // Never point a new note instance at another note's private build/node_modules directory.
      return { ok: false, value: raw };
    }
    return (await pathExists(candidate)) ? { ok: true, value: candidate } : { ok: false, value: raw };
  }
  if (Array.isArray(raw)) {
    const next: JsonValue[] = [];
    for (const item of raw) {
      const res = await rewriteAndValidateSiblingValue(item, siblingCodePath, targetCodePath, siblingId, depth + 1);
      if (!res.ok) return { ok: false, value: raw };
      next.push(res.value);
    }
    return { ok: true, value: next };
  }
  if (typeof raw === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(raw as Record<string, JsonValue>)) {
      const res = await rewriteAndValidateSiblingValue(v, siblingCodePath, targetCodePath, siblingId, depth + 1);
      if (!res.ok) return { ok: false, value: raw };
      out[k] = res.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value: raw };
}

/**
 * Deterministic 0-token config prefill from `HANDOFF.md` bundled assets and
 * validated same-machine sibling desktops before deciding whether an Agent is needed.
 */
async function prefillDeterministicNoteConfigs(
  app: DesktopImportHandoffPorts,
  desktopId: string,
  notes: readonly { key: string; value: NoteRecord }[],
  handoffMarkdown: string,
): Promise<void> {
  const bundledByKey = parseHandoffBundledAssets(handoffMarkdown);
  const externalByKey = parseHandoffExternalFields(handoffMarkdown);
  const allNotes = await app.core.listNotes();
  const siblingCandidates = allNotes.filter(row => row.value.desktopId && row.value.desktopId !== desktopId);

  for (const row of notes) {
    const note = row.value;
    const contract = activeExecutableContract(note) ?? readableExecutableContract(note);
    const declaredBindings = contract?.model?.bindings;
    const required = requiredConfigFields(note);
    const configRef = noteConfigRef(note.id);
    const existingSnap = await app.core.readRecord<Record<string, JsonValue>>('states', configRef);
    const current: Record<string, JsonValue> = { ...(existingSnap?.value ?? {}) };
    const templateKey = (note.publicationTemplate as { key?: string } | null | undefined)?.key
      ?? (typeof note.desktopSourceKey === 'string' ? note.desktopSourceKey : undefined);

    const optionalPathBindings = Object.entries(declaredBindings ?? {})
      .filter(([k, b]) => b.kind === 'path' && !isPopulatedConfigValue(current[k]))
      .map(([k]) => k);
    const unsetLocalFields = (contract?.model?.config?.localFields ?? [])
      .filter(k => !isPopulatedConfigValue(current[k]));
    const unsetHandoffFields = (templateKey ? externalByKey.get(templateKey) ?? [] : [])
      .filter(k => !isPopulatedConfigValue(current[k]));
    const bundled = templateKey ? bundledByKey.get(templateKey) : undefined;
    const unsetBundledFields = Object.keys(bundled ?? {}).filter(k => !isPopulatedConfigValue(current[k]));

    const candidateFields = [
      ...new Set([
        ...missingConfigFields(current, required),
        ...missingBindingNames(declaredBindings, current),
        ...optionalPathBindings,
        ...unsetLocalFields,
        ...unsetHandoffFields,
        ...unsetBundledFields,
      ]),
    ];
    if (!candidateFields.length) continue;

    let changed = false;
    if (bundled && note.codePath) {
      for (const [field, relPath] of Object.entries(bundled)) {
        if (isPopulatedConfigValue(current[field])) continue;
        const candidate = resolve(note.codePath, relPath);
        if (await pathExists(candidate)) {
          current[field] = candidate;
          changed = true;
        }
      }
    }

    // Reuse verified local config from an existing same-name note on this host when paths exist on disk.
    const remainingFields = candidateFields.filter(k => !isPopulatedConfigValue(current[k]));
    if (remainingFields.length) {
      for (const sibling of siblingCandidates) {
        if (sibling.value.name !== note.name) continue;
        const siblingCfg = (await app.core.readRecord<Record<string, JsonValue>>('states', noteConfigRef(sibling.key)))?.value;
        if (!siblingCfg) continue;
        const patch: Record<string, JsonValue> = {};
        for (const field of remainingFields) {
          if (field === 'connections' || !Object.hasOwn(siblingCfg, field)) continue;
          if (declaredBindings?.[field]?.kind === 'note') continue;
          const rawVal = siblingCfg[field];
          if (!isPopulatedConfigValue(rawVal)) continue;
          const validated = await rewriteAndValidateSiblingValue(rawVal!, sibling.value.codePath, note.codePath, sibling.key);
          if (validated.ok) patch[field] = validated.value;
        }
        if (Object.keys(patch).length > 0) {
          const merged = { ...current, ...patch };
          const prevMissingReq = new Set([
            ...missingConfigFields(current, required),
            ...missingBindingNames(declaredBindings, current),
          ]).size;
          const nextMissingReq = new Set([
            ...missingConfigFields(merged, required),
            ...missingBindingNames(declaredBindings, merged),
          ]).size;
          if (!contract?.model?.config || modelConfigReady(contract, merged) || nextMissingReq <= prevMissingReq) {
            Object.assign(current, patch);
            changed = true;
            break;
          }
        }
      }
    }

    if (changed) {
      await app.core.writeRecord('states', configRef, current, { expectedRevision: existingSnap?.revision ?? null });
    }
  }
}

async function resumeImportedNoteIfPaused(app: DesktopImportHandoffPorts, noteId: string) {
  const before = await app.core.getNote(noteId);
  // Only the initial import pause belongs to the handoff. Respect later lifecycle changes on retry.
  if (!before || before.value.archived || !before.value.followingPaused || before.value.followingRevision) return;
  if (Boolean(before.value.codePath) && !before.value.codeVersion && !before.value.activeDirectory) return;
  try {
    await app.core.resumeFollowing(noteId, { expectedRevision: before.revision, skipMissed: true });
  } catch (error) {
    if ((await app.core.getNote(noteId))?.value.followingPaused) throw error;
  }
  await app.engine?.resume(noteId);
}

function summarizePendingFacts(facts: NoteReadiness, extraExternalFields?: readonly string[]): string[] {
  const items: string[] = [];
  if (facts.missingConfig.length) items.push(`缺少配置：${facts.missingConfig.join('、')}`);
  const bindingsToReport = [...new Set([...(facts.missingBindings ?? []), ...(extraExternalFields ?? [])])];
  if (bindingsToReport.length) items.push(`待绑定本机资源：${bindingsToReport.join('、')}`);
  if (facts.missingCapabilities.length) items.push(`缺少宿主后台：${facts.missingCapabilities.join('、')}`);
  for (const pre of (facts.prerequisites ?? []) as readonly NotePrerequisite[]) {
    if (!pre.optional && pre.status !== 'verified') {
      items.push(`${pre.request?.name ?? pre.label}：${pre.status === 'required' ? '未接入' : '未核验'}${pre.message ? `（${pre.message}）` : ''}`);
    }
  }
  return items;
}

/**
 * Handoff-driven desktop import:
 * 1. Deterministically resolves bundled script paths & reuses verified local configs (0 LLM calls).
 * 2. Enables all ready notes immediately without starting per-note sessions.
 * 3. Consolidates all remaining setup across the desktop into ONE coordinator conversation.
 */
export function runDesktopImportHandoff(
  app: DesktopImportHandoffPorts,
  desktopId: string,
  importRequestId: string,
  handoffPath: string,
  handoffMarkdown: string,
  caller: Caller,
) {
  let lanes = handoffLanes.get(app.core);
  if (!lanes) handoffLanes.set(app.core, lanes = new SerialLanes());
  // Duplicate import calls share installation and can reach config prefill together.
  return lanes.coalesce(desktopId, () => performDesktopImportHandoff(app, desktopId, importRequestId, handoffPath, handoffMarkdown, caller));
}

async function performDesktopImportHandoff(
  app: DesktopImportHandoffPorts,
  desktopId: string,
  importRequestId: string,
  handoffPath: string,
  handoffMarkdown: string,
  caller: Caller,
): Promise<{ setupSessionIds: string[]; warnings: { noteId?: string; name: string; message: string }[] }> {
  const warnings: { noteId?: string; name: string; message: string }[] = [];
  const notes = (await app.core.listNotes({ desktopId })).filter(row => !row.value.archived);
  if (!notes.length) return { setupSessionIds: [], warnings };

  await prefillDeterministicNoteConfigs(app, desktopId, notes, handoffMarkdown);
  const handoffExternalByKey = parseHandoffExternalFields(handoffMarkdown);

  const pending: Array<{ note: NoteRecord; facts: NoteReadiness; templateKey?: string; unmetExternalFields: string[] }> = [];
  for (const row of notes) {
    try {
      const facts = await noteReadiness(app, row.key, undefined, true);
      if (!missingPrerequisites(facts)) {
        await resumeImportedNoteIfPaused(app, row.key);
      }
      const templateKey = (row.value.publicationTemplate as { key?: string } | null | undefined)?.key
        ?? (typeof row.value.desktopSourceKey === 'string' ? row.value.desktopSourceKey : undefined);
      const currentCfg = (await app.core.readRecord<Record<string, unknown>>('states', noteConfigRef(row.key)))?.value ?? {};
      const contract = activeExecutableContract(row.value) ?? readableExecutableContract(row.value);
      const actionReqKeys = (contract?.actions ?? []).flatMap(a => a.requiresBindings ?? []);
      const missingActionReq = missingBindingNames(contract?.model?.bindings, currentCfg, actionReqKeys);
      const handoffKeys = templateKey ? handoffExternalByKey.get(templateKey) ?? [] : [];
      const unmetHandoff = handoffKeys.filter(k => !isPopulatedConfigValue(currentCfg[k]));
      const unmetExternalFields = [...new Set([...missingActionReq, ...unmetHandoff])];

      if (missingPrerequisites(facts) || (facts.missingBindings?.length ?? 0) > 0 || unmetExternalFields.length > 0) {
        pending.push({ note: row.value, facts, templateKey, unmetExternalFields });
      }
    } catch (error) {
      warnings.push({
        noteId: row.key,
        name: row.value.name,
        message: `检查便笺设置失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  if (!pending.length) return { setupSessionIds: [], warnings };

  // Pure missingCapabilities-only notes without config/binding/provider setup stay dormant without wasting model turns.
  const actionable = pending.filter(item =>
    item.facts.missingConfig.length > 0
    || (item.facts.missingBindings?.length ?? 0) > 0
    || item.unmetExternalFields.length > 0
    || (item.facts.prerequisites ?? []).some(p => !p.optional && p.status !== 'verified'),
  );
  if (!actionable.length) return { setupSessionIds: [], warnings };

  if (typeof app.native?.modelCatalog === 'function') {
    const catalog = await app.native.modelCatalog();
    if (!catalog.groups.some(group => group.models.length > 0)) {
      return { setupSessionIds: [], warnings };
    }
  }

  const coordinatorRequestId = `handoff:${importRequestId}`;
  const receiptKey = `__worka:desktop-handoff:${desktopId}`;
  const homeEnabled = (await readHomeSettings(app.core)).enabled && typeof app.ensureHome === 'function';
  const homeSessionId = homeEnabled ? (await app.ensureHome!(desktopId)).sessionId : undefined;
  const existing = (await app.core.readRecord<{ sessionId: string; requestId: string; sentAt?: number }>('records', receiptKey))?.value;
  if (existing && !existing.sentAt && app.work.has(existing.requestId)) {
    return { setupSessionIds: [homeSessionId ?? existing.sessionId], warnings };
  }
  const sessionId = existing?.sessionId
    ?? (await app.prepare({ desktopId, newSession: true, creationRequestId: receiptKey }, caller)).sessionId;
  await app.core.updateRecord('sessions', sessionId, current =>
    current ? { ...current, title: '桌面环境适配', handoffDesktopId: desktopId, ...(homeSessionId ? { homeOwned: true } : {}) } : current!,
  );
  if (!homeSessionId) {
    await placeHandoffBubble(app.core, app.desktops, desktopId, sessionId);
  }

  const startedAt = Date.now();
  const blockingActionable = actionable.filter(item => missingPrerequisites(item.facts));
  const primaryAnchor = (blockingActionable[0] ?? actionable[0])!;
  const recordedItems = blockingActionable.length ? blockingActionable : [primaryAnchor];
  for (const [index, item] of recordedItems.entries()) {
    await app.core.updateRecord<NoteInitializationRecord>('states', noteInitializationRef(item.note.id), prev =>
      index === 0 && !existing?.sentAt
        ? { sessionId, startedAt: prev?.startedAt ?? startedAt }
        : {
            ...prev,
            sessionId,
            requestId: coordinatorRequestId,
            summary: '正在统一适配桌面环境…',
            startedAt: prev?.startedAt ?? startedAt,
            sentAt: existing?.sentAt,
          },
    );
  }

  if (!existing?.sentAt) {
    const guidance = app.initializationGuidance?.();
    const noteLines = actionable.map(item => {
      const keyInfo = item.templateKey ? `, templateKey: ${item.templateKey}` : '';
      return `- 「${item.note.name}」（noteId: ${item.note.id}${keyInfo}）：${summarizePendingFacts(item.facts, item.unmetExternalFields).join('；')}`;
    }).join('\n');
    const goal = [
      `刚导入桌面（desktopId: ${desktopId}），目前有 ${actionable.length} 张便笺处于待配置/待核验状态：`,
      noteLines,
      `请先阅读桌面交接单 ${handoffPath}${guidance ? ` 以及初始化规范 ${guidance}` : ''}，在本会话内完成统一环境准备：`,
      '1. 静默完成所有可确定性处理的项（包括上述待配置便笺，以及交接单中提及可选路径、本地代理或关联便笺 ID 映射的同桌面便笺——可通过 note.find({ desktopId }) 查出新 noteId：创建或复用虚拟环境、定位 PATH / ~/.local/bin / /opt/homebrew/bin / 桌面后台 vendor 下的可执行程序如 agent-id-proxy 与 uvx、复用共享根目录绑定多张便笺、更新周报等便笺的关联 noteId），不要逐张刷屏汇报。',
      '2. 对跨桌面单例连接（如微信提示「微信便笺不在当前桌面」）或需交互登录/钥匙串凭据的服务（如 Slack、企业单点登录、告警服务、邮件密码），在用户明确确认切换或完成登录前不要擅自调用 bindProvider 或触发必败同步，保持运行故障列表干净。',
      '3. 遇到默认路径不存在时，先自己用工具在本机常用目录（如 ~/Code、~/Documents、~/Projects 或按文件名搜索）查找候选路径；同时核对该字段在便笺运行/视图源码中是否真的被读取（或交接单是否标为 [未实际读取的旧字段]）——若该必填字段实际未被代码读取，直接将其在便笺 model.ts 中改为 .optional() 并激活解除假阻塞，不要向用户索要原机遗留文件。',
      homeSessionId
        ? '4. 当前桌面已开启 Super Agent（Home）：本工作会话请勿直接调用 ask_user_question 或挂起等待表单；完成全部后台静默配置与真实读取核验（无连接前置声明的便笺核验通过后调用 note.initialization.complete({ noteId, verification })）后，直接结束本轮并输出简明结论与唯一一份待用户确认清单（含探测到的候选路径/推荐默认值，并注明可回复「暂不绑定」），由 Super Agent 向用户统一提问一次解决。'
        : '4. 将所有确实需要人决定的事项（列出找到的候选路径供确认、确认城市偏好或外部账号授权，支持回复「暂不绑定」）合并为单次简洁文字提问；已配好且无连接前置声明的便笺经一次真实读取核验后调用 note.initialization.complete({ noteId, verification })。',
    ].join('\n\n');

    const pace: InitializationPacePorts = {
      work: app.work,
      needsInput: (sid: string) => !!app.native?.interactions?.().some(item => item.sessionId === sid),
    };
    await app.core.writeRecord('records', receiptKey, { sessionId, requestId: coordinatorRequestId });
    if (homeSessionId) {
      await reserveHomeWorkerReply(app.core, coordinatorRequestId, sessionId, homeSessionId);
    }
    const deliveryCaller: Caller = homeSessionId
      ? { ...caller, sessionMessage: { sourceSessionId: homeSessionId, homeReplyExpected: true } }
      : caller;
    // Paced initialization can return while the goal is still queued. Only the
    // send acknowledgement can mark the desktop and its other notes as sent.
    const sendCoordinatorGoal: InitializationWritePorts['send'] = async (...args) => {
      const delivered = await app.send(...args);
      const sentAt = Date.now();
      await app.core.writeRecord('records', receiptKey, { sessionId, requestId: coordinatorRequestId, sentAt });
      for (const item of recordedItems.slice(1)) {
        await app.core.updateRecord<NoteInitializationRecord>('states', noteInitializationRef(item.note.id), prev => ({
          ...prev, sessionId, requestId: coordinatorRequestId, sentAt,
        }));
      }
      return delivered;
    };
    await deliverInitialization(
      { core: app.core, prepare: app.prepare.bind(app), send: sendCoordinatorGoal },
      primaryAnchor.note.id,
      coordinatorRequestId,
      goal,
      deliveryCaller,
      false,
      undefined,
      '桌面环境适配',
      pace,
    );
  }

  return { setupSessionIds: [homeSessionId ?? sessionId], warnings };
}
