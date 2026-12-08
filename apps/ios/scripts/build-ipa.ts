import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { extname, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import theme from '../../../design/themes/light/theme.json';
import { generateWebIcon } from '../../../scripts/build-web-icon';

export interface BuildIpaOptions {
  outDir: string;
  configuration: 'Release' | 'Debug';
  version?: string;
  buildNumber: string;
  bundleId: string;
  baseUrl?: string;
  servePort?: number;
  publishRepo?: string;
  publishTag: string;
}

export interface AltStoreSourceInput {
  baseUrl: string;
  bundleIdentifier: string;
  version: string;
  buildNumber: string;
  isoDate: string;
  ipaFileName: string;
  iconFileName: string;
  size: number;
  minOSVersion: string;
  tintColor?: string;
}

export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid --base-url: ${raw}`);
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('--base-url must be an http(s) URL without credentials, query, or hash');
  }
  return url.href.replace(/\/+$/, '');
}

export function detectLanIpv4(): string {
  const nets = networkInterfaces();
  for (const name of ['en0', 'en1', ...Object.keys(nets)]) {
    for (const entry of nets[name] ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        return entry.address;
      }
    }
  }
  throw new Error('Could not detect a non-loopback LAN IPv4 address; pass --base-url explicitly');
}

export function parseBuildIpaArgs(argv: string[], root: string): BuildIpaOptions {
  let outDir = resolve(root, 'artifacts/ios');
  let configuration: 'Release' | 'Debug' = 'Release';
  let version: string | undefined;
  let buildNumber = process.env.WORKA_IOS_BUILD_NUMBER ?? process.env.GITHUB_RUN_NUMBER ?? '1';
  let bundleId = 'dev.worka.mobile';
  let baseUrl: string | undefined;
  let servePort: number | undefined;
  let publishRepo: string | undefined;
  let publishTag = 'ios-sidestore';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === '--out') outDir = resolve(root, next());
    else if (arg === '--configuration') {
      const value = next();
      if (value !== 'Release' && value !== 'Debug') throw new Error(`Unsupported configuration: ${value}`);
      configuration = value;
    } else if (arg === '--version') version = next();
    else if (arg === '--build-number') buildNumber = next();
    else if (arg === '--bundle-id') bundleId = next();
    else if (arg === '--base-url') baseUrl = normalizeBaseUrl(next());
    else if (arg === '--serve') {
      const maybePort = argv[i + 1];
      if (maybePort && !maybePort.startsWith('--')) {
        i++;
        const parsed = Number(maybePort);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error(`Invalid port: ${maybePort}`);
        servePort = parsed;
      } else {
        servePort = 8765;
      }
    } else if (arg === '--publish-repo') {
      const repo = next();
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`Invalid GitHub owner/repo: ${repo}`);
      publishRepo = repo;
    } else if (arg === '--tag') {
      const tag = next();
      if (!/^[A-Za-z0-9_.-]+$/.test(tag)) throw new Error(`Invalid release tag: ${tag}`);
      if (/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
        throw new Error(`Refusing Desktop release tag ${tag}; use an iOS-scoped tag such as ios-sidestore or ios-v<version>`);
      }
      publishTag = tag;
    } else throw new Error(`Unknown argument: ${arg}`);
  }

  if (version !== undefined && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid marketing version: ${version}`);
  }
  if (!/^\d+(?:\.\d+)*$/.test(buildNumber)) {
    throw new Error(`Invalid build number: ${buildNumber}`);
  }
  if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId)) {
    throw new Error(`Invalid bundle identifier: ${bundleId}`);
  }

  if (!baseUrl && publishRepo) {
    baseUrl = `https://github.com/${publishRepo}/releases/download/${publishTag}`;
  } else if (!baseUrl && servePort !== undefined) {
    baseUrl = `http://${detectLanIpv4()}:${servePort}`;
  }

  return { outDir, configuration, version, buildNumber, bundleId, baseUrl, servePort, publishRepo, publishTag };
}

export function buildAltStoreSource(input: AltStoreSourceInput) {
  const base = normalizeBaseUrl(input.baseUrl);
  const tint = (input.tintColor ?? theme.tokens.primary).replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(tint)) throw new Error(`Invalid 6-digit hex tintColor: ${tint}`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(input.isoDate)) {
    throw new Error(`isoDate must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ssZ): ${input.isoDate}`);
  }
  const iconURL = `${base}/${input.iconFileName}`;
  const downloadURL = `${base}/${input.ipaFileName}`;
  const versionDescription = `Worka ${input.version} (build ${input.buildNumber})`;

  return {
    name: 'Worka',
    identifier: 'dev.worka.sidestore',
    subtitle: 'Worka iOS 侧载源',
    description: 'Worka iOS 客户端安装与更新源，兼容 SideStore 与 LiveContainer。',
    sourceURL: `${base}/altstore-source.json`,
    iconURL,
    tintColor: `#${tint}`,
    userinfo: {},
    apps: [
      {
        name: 'Worka',
        bundleIdentifier: input.bundleIdentifier,
        appID: input.bundleIdentifier,
        developerName: 'Worka',
        subtitle: '把电脑上的 Worka 桌面带到 iPhone 与 iPad',
        localizedDescription: 'Worka iOS 客户端，支持连接已授权的个人电脑 Worka 实例或云端桌面，并按需协同系统提醒与日历。',
        iconURL,
        tintColor: `#${tint}`,
        version: input.version,
        versionDate: input.isoDate,
        versionDescription,
        downloadURL,
        size: input.size,
        appPermissions: {
          entitlements: [
            'com.apple.security.application-groups',
          ],
          privacy: {
            NSCameraUsageDescription: '用于扫描主人 Worka 的一次性配对二维码。',
            NSRemindersFullAccessUsageDescription: '用于向你选定的列表创建明确请求的提醒，并核对本应用创建的结果。',
            NSCalendarsFullAccessUsageDescription: '读取你选择的日历未来 7 天日程，发送给已连接的 Worka 实例。',
          },
        },
        versions: [
          {
            version: input.version,
            buildVersion: input.buildNumber,
            date: input.isoDate,
            localizedDescription: versionDescription,
            downloadURL,
            size: input.size,
            minOSVersion: input.minOSVersion,
          },
        ],
      },
    ],
  };
}

export function verifyIpaArchive(ipaBytes: Uint8Array): void {
  const entries = unzipSync(ipaBytes);
  const names = Object.keys(entries);
  const required = [
    'Payload/WorkaMobile.app/Info.plist',
    'Payload/WorkaMobile.app/WorkaMobile',
    'Payload/WorkaMobile.app/Assets.car',
    'Payload/WorkaMobile.app/_CodeSignature/CodeResources',
    'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/Info.plist',
    'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/WorkaWidgetExtension',
    'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/_CodeSignature/CodeResources',
  ];
  for (const path of required) {
    const content = entries[path];
    if (!content || content.byteLength === 0) {
      throw new Error(`IPA is missing required payload entry: ${path}`);
    }
  }
  const macosJunk = names.find(name => name.startsWith('__MACOSX/') || name.includes('/._'));
  if (macosJunk) {
    throw new Error(`IPA must not contain AppleDouble/__MACOSX metadata (${macosJunk})`);
  }
  if (names.some(name => name.endsWith('/embedded.mobileprovision'))) {
    throw new Error('SideStore IPA must not embed a personal provisioning profile');
  }
}

function buildInstallIndexHtml(baseUrl: string, version: string): string {
  const sourceUrl = `${baseUrl}/altstore-source.json`;
  const ipaUrl = `${baseUrl}/WorkaMobile.ipa`;
  const lcSideStoreScheme = `sidestore-com.kdt.livecontainer://source?url=${encodeURIComponent(sourceUrl)}`;
  const standaloneScheme = `sidestore://source?url=${encodeURIComponent(sourceUrl)}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>安装 Worka iOS (${version})</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 480px; margin: 40px auto; padding: 0 20px; color: #111827; line-height: 1.5; }
  .card { border-radius: 18px; padding: 24px; background: #f8fafc; display: flex; flex-direction: column; gap: 14px; }
  img { width: 72px; height: 72px; border-radius: 16px; }
  a.btn { display: block; text-align: center; padding: 14px 16px; border-radius: 12px; text-decoration: none; font-weight: 600; background: #2563eb; color: #fff; }
  a.secondary { background: #e2e8f0; color: #0f172a; }
  code { display: block; padding: 10px; border-radius: 8px; background: #e2e8f0; word-break: break-all; font-size: 13px; }
</style>
</head>
<body>
  <div class="card">
    <img src="./icon.png" alt="Worka">
    <h2 style="margin:0">Worka iOS ${version}</h2>
    <a class="btn" href="${lcSideStoreScheme}">一键添加源到 LiveContainer 内置 SideStore</a>
    <a class="btn secondary" href="${standaloneScheme}">一键添加源到独立版 SideStore</a>
    <a class="btn secondary" href="${ipaUrl}">直接下载 WorkaMobile.ipa</a>
    <div style="font-size:13px;color:#475569">手动添加源地址：<code>${sourceUrl}</code></div>
  </div>
</body>
</html>
`;
}

async function runCommand(cmd: string[], cwd: string, env?: Record<string, string | undefined>) {
  const child = Bun.spawn(cmd, { cwd, env: env ? { ...process.env, ...env } : process.env, stdout: 'inherit', stderr: 'inherit' });
  const code = await child.exited;
  if (code !== 0) throw new Error(`Command failed (${code}): ${cmd.join(' ')}`);
}

async function readPlistJson(plistPath: string): Promise<Record<string, unknown>> {
  const child = Bun.spawn(['/usr/bin/plutil', '-convert', 'json', '-o', '-', plistPath], { stdout: 'pipe', stderr: 'inherit' });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`Failed to read Info.plist: ${plistPath}`);
  return JSON.parse(text) as Record<string, unknown>;
}

export function buildReleasePublishCommands(
  exists: boolean,
  repo: string,
  tag: string,
  version: string,
  sourceCommit: string | undefined,
  files: string[],
): string[][] {
  const notesLines = [
    `SideStore source: https://github.com/${repo}/releases/download/${tag}/altstore-source.json`,
    ...(sourceCommit ? [`Worka source: ${sourceCommit}`] : []),
  ];
  const notes = notesLines.join('\n');
  // Never mark an iOS release as Latest in the shared public release repository:
  // Desktop updaters read /releases/latest and require a vX.Y.Z desktop release.
  if (exists) {
    return [
      ['gh', 'release', 'upload', tag, '--repo', repo, '--clobber', ...files],
      ['gh', 'release', 'edit', tag, '--repo', repo, '--latest=false', '--title', `Worka iOS (${version})`, '--notes', notes],
    ];
  }
  return [
    ['gh', 'release', 'create', tag, '--repo', repo, '--latest=false', '--title', `Worka iOS (${version})`, '--notes', notes, ...files],
  ];
}

export async function publishToGitHubRelease(outDir: string, repo: string, tag: string, version: string, root: string, sourceCommit?: string) {
  const candidates = [
    'WorkaMobile.ipa',
    'WorkaMobile.ipa.sha256',
    'icon.png',
    'altstore-source.json',
    'index.html',
    'build-manifest.json',
  ];
  const files: string[] = [];
  for (const name of candidates) {
    const candidate = resolve(outDir, name);
    if (await Bun.file(candidate).exists()) files.push(candidate);
  }
  const env = { GH_HOST: 'github.com' };
  const check = Bun.spawn(['gh', 'release', 'view', tag, '--repo', repo], { cwd: root, env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'ignore' });
  const exists = (await check.exited) === 0;
  for (const cmd of buildReleasePublishCommands(exists, repo, tag, version, sourceCommit, files)) {
    await runCommand(cmd, root, env);
  }
}

export function serveIpaDirectory(outDir: string, port: number) {
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.ipa': 'application/octet-stream',
  };
  return Bun.serve({
    hostname: '0.0.0.0',
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
      if (!/^\/[A-Za-z0-9_.-]+$/.test(pathname)) return new Response('Not Found', { status: 404 });
      const file = Bun.file(resolve(outDir, pathname.slice(1)));
      if (!(await file.exists())) return new Response('Not Found', { status: 404 });
      console.log(`[ios-serve] ${req.method} ${url.pathname} (${file.size} bytes)`);
      return new Response(req.method === 'HEAD' ? null : file, {
        headers: {
          'content-type': mime[extname(pathname)] ?? 'application/octet-stream',
          'content-length': String(file.size),
          'cache-control': 'no-store',
        },
      });
    },
  });
}

export async function buildWorkaIpa(root: string, options: BuildIpaOptions) {
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { version: string };
  const marketingVersion = options.version ?? pkg.version;
  const appIconPath = resolve(root, 'apps/ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png');
  await generateWebIcon(root, appIconPath, 1024);

  const workDir = await mkdtemp(resolve(tmpdir(), 'worka-ios-ipa-'));
  const derivedData = resolve(workDir, 'DerivedData');
  const stageDir = resolve(workDir, 'stage');
  const outStage = `${options.outDir}.staging-${crypto.randomUUID()}`;
  try {
    await runCommand(
      [
        'xcodebuild',
        '-project', 'apps/ios/WorkaMobile.xcodeproj',
        '-scheme', 'WorkaMobile',
        '-configuration', options.configuration,
        '-sdk', 'iphoneos',
        '-destination', 'generic/platform=iOS',
        '-derivedDataPath', derivedData,
        `WORKA_APP_BUNDLE_IDENTIFIER=${options.bundleId}`,
        `MARKETING_VERSION=${marketingVersion}`,
        `CURRENT_PROJECT_VERSION=${options.buildNumber}`,
        'CODE_SIGNING_ALLOWED=NO',
        'CODE_SIGNING_REQUIRED=NO',
        'CODE_SIGN_IDENTITY=',
        'build',
      ],
      root,
    );

    const builtApp = resolve(derivedData, `Build/Products/${options.configuration}-iphoneos/WorkaMobile.app`);
    const payloadApp = resolve(stageDir, 'Payload/WorkaMobile.app');
    const widgetAppex = resolve(payloadApp, 'PlugIns/WorkaWidgetExtension.appex');
    await mkdir(resolve(stageDir, 'Payload'), { recursive: true });
    await runCommand(['/usr/bin/ditto', '--norsrc', builtApp, payloadApp], root);
    await rm(resolve(payloadApp, 'embedded.mobileprovision'), { force: true });
    await rm(resolve(widgetAppex, 'embedded.mobileprovision'), { force: true });

    // Embed concrete App Group entitlements inside-out so SideStore / AltSign
    // discovers `com.apple.security.application-groups` on both targets and rewrites `ALTAppGroups`.
    const appGroupId = `group.${options.bundleId}`;
    const entitlementsPath = resolve(workDir, 'shared-entitlements.plist');
    await writeFile(
      entitlementsPath,
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>com.apple.security.application-groups</key>\n  <array>\n    <string>${appGroupId}</string>\n  </array>\n</dict></plist>\n`,
    );
    await runCommand(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', '--entitlements', entitlementsPath, widgetAppex], root);
    await runCommand(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none', '--entitlements', entitlementsPath, payloadApp], root);

    const plist = await readPlistJson(resolve(payloadApp, 'Info.plist'));
    const widgetPlist = await readPlistJson(resolve(widgetAppex, 'Info.plist'));
    const bundleIdentifier = String(plist.CFBundleIdentifier ?? '');
    const widgetBundleIdentifier = String(widgetPlist.CFBundleIdentifier ?? '');
    const shortVersion = String(plist.CFBundleShortVersionString ?? '');
    const bundleVersion = String(plist.CFBundleVersion ?? '');
    const minOSVersion = String(plist.MinimumOSVersion ?? '17.0');
    if (bundleIdentifier !== options.bundleId || shortVersion !== marketingVersion || bundleVersion !== options.buildNumber) {
      throw new Error(`Built Info.plist mismatch: id=${bundleIdentifier} version=${shortVersion} (${bundleVersion})`);
    }
    if (widgetBundleIdentifier !== `${options.bundleId}.widget`) {
      throw new Error(`Widget Info.plist bundle identifier mismatch: ${widgetBundleIdentifier}`);
    }
    if (plist.UIRequiresFullScreen === true) {
      throw new Error('UIRequiresFullScreen must not be enabled (breaks iPhone Duo Split View and continuous resize)');
    }
    if (options.configuration === 'Release') {
      const ats = plist.NSAppTransportSecurity as Record<string, unknown> | undefined;
      if (ats?.NSAllowsLocalNetworking === true || ats?.NSAllowsArbitraryLoads === true) {
        throw new Error('Release IPA must not allow insecure ATS networking');
      }
    }

    await mkdir(outStage, { recursive: true });
    const ipaName = 'WorkaMobile.ipa';
    const iconName = 'icon.png';
    const stagedIpa = resolve(outStage, ipaName);
    await runCommand(['/usr/bin/ditto', '-c', '-k', '--norsrc', '--keepParent', resolve(stageDir, 'Payload'), stagedIpa], root);

    const ipaBytes = await readFile(stagedIpa);
    verifyIpaArchive(ipaBytes);
    const sha256 = createHash('sha256').update(ipaBytes).digest('hex');
    await writeFile(`${stagedIpa}.sha256`, `${sha256}  ${ipaName}\n`);
    const { size } = await stat(stagedIpa);
    await cp(appIconPath, resolve(outStage, iconName));

    const isoDate = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    let sidestoreAddSourceUrl: string | undefined;
    let liveContainerAddSourceUrl: string | undefined;
    if (options.baseUrl) {
      const source = buildAltStoreSource({
        baseUrl: options.baseUrl,
        bundleIdentifier,
        version: shortVersion,
        buildNumber: bundleVersion,
        isoDate,
        ipaFileName: ipaName,
        iconFileName: iconName,
        size,
        minOSVersion,
      });
      await writeFile(resolve(outStage, 'altstore-source.json'), `${JSON.stringify(source, null, 2)}\n`);
      await writeFile(resolve(outStage, 'index.html'), buildInstallIndexHtml(options.baseUrl, shortVersion));
      sidestoreAddSourceUrl = `sidestore://source?url=${encodeURIComponent(source.sourceURL)}`;
      liveContainerAddSourceUrl = `sidestore-com.kdt.livecontainer://source?url=${encodeURIComponent(source.sourceURL)}`;
    }

    let sourceCommit: string | undefined;
    try {
      const rev = Bun.spawn(['git', 'rev-parse', 'HEAD'], { cwd: root, stdout: 'pipe', stderr: 'ignore' });
      const out = (await new Response(rev.stdout).text()).trim();
      if ((await rev.exited) === 0 && /^[a-f0-9]{40}$/.test(out)) sourceCommit = out;
    } catch { /* Non-git export omits commit provenance. */ }

    const manifest = {
      bundleIdentifier,
      version: shortVersion,
      buildNumber: bundleVersion,
      configuration: options.configuration,
      minOSVersion,
      ipa: resolve(options.outDir, ipaName),
      size,
      sha256,
      ...(sourceCommit ? { commit: sourceCommit } : {}),
      ...(options.baseUrl
        ? {
            baseUrl: options.baseUrl,
            sourceUrl: `${options.baseUrl}/altstore-source.json`,
            sidestoreAddSourceUrl,
            liveContainerAddSourceUrl,
          }
        : {}),
    };
    await writeFile(resolve(outStage, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    await mkdir(resolve(options.outDir, '..'), { recursive: true });
    await rm(options.outDir, { recursive: true, force: true });
    await rename(outStage, options.outDir);

    if (options.publishRepo) {
      await publishToGitHubRelease(options.outDir, options.publishRepo, options.publishTag, shortVersion, root, sourceCommit);
    }

    console.log(JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await rm(outStage, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../../..');
  const options = parseBuildIpaArgs(process.argv.slice(2), root);
  await buildWorkaIpa(root, options);
  if (options.servePort !== undefined) {
    const server = serveIpaDirectory(options.outDir, options.servePort);
    console.log(`Serving SideStore source & IPA on ${options.baseUrl}/ (Ctrl+C to stop)`);
    await new Promise(() => void server);
  }
}
