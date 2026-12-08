import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const packageId = '@deepseek-ai/dsh-api-session-controller';
const sharedClient = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-api-gateway/client', '@deepseek-ai/dsh-client-store'];
const inlineClient = /^@deepseek-ai\/dsh-(?:file-reference|session|llm|tools|brand|deque|typert-protocol|util-crypto|util-values|util-workspace-path)(?:\/|$)/;
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** Extend only the existing prompt acknowledgement; request codecs stay exact. */
export function routedPromptReceiptCodec(source: string): string {
  const marker = "const _deepseek_ai_dsh_api_session_controller_session_prompt_result$schema = () => (_deepseek_ai_dsh_api_session_controller_session_prompt_result$schema$value ??= z.object({\n  'accepted': z.literal(true).readonly(),\n}))";
  if (source.split(marker).length !== 2) throw new Error('Pinned prompt receipt codec changed');
  const file = "z.object({ attachmentId: z.string(), name: z.string(), bytes: z.number() })";
  const image = "z.object({ attachmentId: z.string(), mediaType: z.enum(['image/png','image/jpeg','image/webp','image/gif']), bytes: z.number(), width: z.number(), height: z.number(), name: z.string().optional(), originalDimensions: z.object({width:z.number(),height:z.number()}).optional() })";
  const updated = source.replace(marker, marker.replace("  'accepted': z.literal(true).readonly(),", `  'accepted': z.literal(true).readonly(),\n  'routedSessionId': z.string().readonly().optional(),\n  'routedAttachments': z.array(z.union([${image}, ${file}])).readonly().optional(),`));
  const descriptor = /(typeSymbol: '@deepseek-ai\/dsh-api-session-controller\/types#SessionPromptValue',[\s\S]*?jsonSchema: )(\{[^\n]+\})/;
  if (!descriptor.test(updated)) throw new Error('Pinned prompt receipt descriptor changed');
  return updated.replace(descriptor, (_all, prefix: string, json: string) => {
    const schema = JSON.parse(json);
    schema.properties.routedSessionId = { type: 'string' };
    schema.properties.routedAttachments = { type: 'array', items: { type: 'object', properties: {
      attachmentId: { type: 'string' }, name: { type: 'string' }, bytes: { type: 'number' },
      mediaType: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' },
      originalDimensions: { type: 'object', properties: {width:{type:'number'},height:{type:'number'}}, required:['width','height'] },
    }, required: ['attachmentId', 'bytes'], additionalProperties: true } };
    return prefix + JSON.stringify(schema);
  });
}

export async function sessionControllerInventory(directory: string, prefix = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(resolve(directory, prefix), { withFileTypes: true })) {
    // npm may nest dependencies here; they are not part of the published archive.
    if (entry.name === 'node_modules') continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(files, await sessionControllerInventory(directory, path));
    else if (entry.isFile()) files[path] = sha256(await readFile(resolve(directory, path)));
    else throw new Error(`Unexpected non-regular controller distribution file: ${path}`);
  }
  return files;
}

/** Build the source-maintained host without bundling any host service or Cordis identity. */
export async function buildSessionControllerExtension(root: string, output: string) {
  const source = resolve(root, 'vendor/dsh-session-controller');
  const destination = resolve(output, 'native-session-controller');
  const require = createRequire(resolve(root, 'package.json'));
  const official = dirname(require.resolve(`${packageId}/package.json`));
  const receipt = JSON.parse(await readFile(resolve(source, 'upstream-receipt.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(resolve(official, 'package.json'), 'utf8'));
  if (manifest.name !== packageId || manifest.version !== (receipt.distribution.packageVersion ?? receipt.package.version)) {
    throw new Error('Session controller build requires the pinned official package version');
  }
  const publishedFiles = await sessionControllerInventory(official);
  const fingerprint = sha256(Object.keys(publishedFiles).sort().map(path => `${publishedFiles[path]}  ${path}\n`).join(''));
  if (fingerprint !== receipt.distribution.inventorySha256) {
    throw new Error('Installed session-controller distribution differs from the verified upstream receipt');
  }
  // The catalog owner, prepared-session acquisition capability and live stream
  // settlement handling are maintained locally. Wire schemas stay pinned.
  const baseline: Record<string, string> = JSON.parse(await readFile(resolve(source, 'upstream-sha256.json'), 'utf8'));
  for (const [path, expected] of Object.entries(baseline)) {
    if (!path.startsWith('src/client/') && path !== 'src/types.ts' && path !== 'src/remote-events.ts') continue;
    if (path === 'src/client/sessions/manager.ts' || path === 'src/client/sessions/service.ts'
      || path === 'src/client/sessions/assistant-stream.ts' || path === 'src/client/sessions/session.ts'
      || path === 'src/types.ts') continue;
    if (sha256(await readFile(resolve(source, path))) !== expected) {
      throw new Error(`Unreviewed controller client/protocol source change: ${path}`);
    }
  }

  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  // Preserve pinned modules, then extend only the prompt result codecs below.
  await cp(resolve(official, 'lib'), resolve(destination, 'lib'), { recursive: true });
  for (const file of ['typert.host.js', 'typert.remote-client.js']) {
    await Bun.write(resolve(destination, 'lib', file), routedPromptReceiptCodec(await readFile(resolve(official, 'lib', file), 'utf8')));
  }
  await cp(resolve(source, 'locale'), resolve(destination, 'locale'), { recursive: true });
  const client = await Bun.build({
    entrypoints: [resolve(source, 'src/client/index.ts')], target: 'browser', format: 'cjs',
    external: sharedClient, minify: true, define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'session-controller-client-contract', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\// }, args => {
        if (sharedClient.includes(args.path)) return { path: args.path, external: true };
        if (inlineClient.test(args.path) || /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/.test(args.path)) return;
        throw new Error(`Undeclared session-controller client runtime import: ${args.path}`);
      });
    } }],
  });
  if (!client.success) throw new AggregateError(client.logs, 'Session controller client build failed');
  await Bun.write(resolve(destination, 'lib/client.js'), `window.__ModuleLoader__.load({id:${JSON.stringify(packageId)},factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${await client.outputs[0]!.text()}\nreturn module.exports;}});\n`);
  const declarations = Bun.spawn([process.execPath, resolve(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.session-controller-extension.json',
    '--outDir', resolve(destination, 'lib/types')], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if (await declarations.exited !== 0) throw new Error('Session controller host declarations failed');
  const host = await Bun.build({ entrypoints: [resolve(source, 'src/index.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: resolve(destination, 'lib') });
  if (!host.success) throw new AggregateError(host.logs, 'Session controller host build failed');
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-session-controller-loader.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: output });
  if (!loader.success) throw new AggregateError(loader.logs, 'Session controller loader build failed');
  for (const file of ['package.json', 'LICENSE', 'upstream-sha256.json', 'upstream-receipt.json']) {
    await cp(resolve(source, file), resolve(destination, file));
  }
  await cp(resolve(source, 'upstream'), resolve(destination, 'upstream'), { recursive: true });
  await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([
    { id: 'worka-native-session-controller-module', name: './lib/index.js' },
  ], null, 2) + '\n');
  await Bun.write(resolve(destination, 'build-receipt.json'), JSON.stringify({
    package: packageId,
    upstreamVersion: manifest.version,
    upstreamCommit: receipt.source.commit,
    officialDistributionInventorySha256: fingerprint,
    host: 'Built from maintained vendor source; all package imports remain external',
    client: 'Built from maintained source; original shared module identities remain external',
    sharedClient,
    remoteAndClientDeclarations: 'Pinned official request codecs; prompt receipt adds optional host-routed acceptance fields',
    sourceSha256: await sessionControllerInventory(resolve(source, 'src')),
  }, null, 2) + '\n');
}

if (import.meta.main) await buildSessionControllerExtension(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));
