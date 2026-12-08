import { existsSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { mkdir, cp, readFile } from 'node:fs/promises';
import { transform } from 'lightningcss';

const shared = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit'];
const inlineSafe = /^(?:@deepseek-ai\/dsh-(?:file-reference|session|llm|tools|brand|deque|output-retention|typert-protocol|util-crypto|util-values|util-workspace-path)(?:\/|$)|@deepseek-ai\/dsh-token-meter\/client$|@deepseek-ai\/dsh-native-command\/types$|@deepseek-ai\/dsh-host-open-in-app\/shared$|@deepseek-ai\/dsh-plugin-manager\/registry$|@deepseek-ai\/dsh-agent-preset-registry\/display$|@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$|@deepseek-ai\/dsh-spill-policy\/notice$)/;

/** Build the browser module with shared platform identities. */
export async function buildNativeComponentClient(source: string, destination: string, id: string) {
    await mkdir(resolve(destination, 'lib'), { recursive: true });
    const result = await Bun.build({ entrypoints: [resolve(source, 'src/client/index.ts')], target: 'browser', format: 'cjs',
      external: shared, minify: true,
      define: { 'process.env.DSH_CLIENT_TITLE': 'undefined', 'process.env.NODE_ENV': '"production"', 'import.meta.env.MODE': '"production"', 'import.meta.env': '{"MODE":"production"}' },
      plugins: [{ name: 'native-component-contract', setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\// }, args => {
          if (shared.includes(args.path)) return { path: args.path, external: true };
          if (inlineSafe.test(args.path) || /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/.test(args.path)
            || /^@deepseek-ai\/dsh-[a-z0-9-]+\/remote$/.test(args.path)) return;
          throw new Error(`Undeclared native client runtime import: ${args.path}`);
        });
        builder.onLoad({ filter: /\.module\.css$/ }, async args => {
          const result = transform({ filename: relative(source, args.path), code: await readFile(args.path), cssModules: { pattern: '[hash]_[local]' }, minify: true, targets: { safari: 17 << 16, ios_saf: 17 << 16 } });
          const classes = Object.fromEntries(Object.entries(result.exports ?? {}).map(([key, value]) => [key, [value.name, ...value.composes.map(item => item.name)].join(' ')]));
          const tag = `${id}/${relative(source, args.path)}`;
          return { loader: 'js', contents: `const tag=${JSON.stringify(tag)};if(typeof document!=='undefined'&&!Array.from(document.querySelectorAll('style[data-plugin-css]')).some(e=>e.dataset.pluginCss===tag)){const el=document.createElement('style');el.dataset.pluginCss=tag;el.textContent=${JSON.stringify(Buffer.from(result.code).toString())};document.head.append(el);}export default ${JSON.stringify(classes)};` };
        });
      } }],
    });
    if (!result.success) throw new AggregateError(result.logs, `Native component ${id} client build failed`);
    await Bun.write(resolve(destination, 'lib/client.js'), `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${await result.outputs[0]!.text()}\nreturn module.exports;}});\n`);
}

/** Build one canonical native package with its browser module and host entry. */
export async function buildNativeComponent(source: string, destination: string, id: string) {
    await buildNativeComponentClient(source, destination, id);
    const host = await Bun.build({ entrypoints: [resolve(source, 'src/index.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: resolve(destination, 'lib') });
    if (!host.success) throw new AggregateError(host.logs, `Native component ${id} host build failed`);
    for (const file of ['package.json', 'LICENSE', 'upstream-sha256.json', 'upstream-additions.json']) {
      if (file === 'upstream-additions.json' && !existsSync(resolve(source, file))) continue;
      await cp(resolve(source, file), resolve(destination, file));
    }
}
