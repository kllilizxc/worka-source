import { resolve } from 'node:path';
import { NATIVE_CLIENT_PACKAGE, NATIVE_CLIENT_INJECT, NATIVE_STEERING_PACKAGE, NATIVE_STEERING_INJECT } from '../src/native-client-package';

/** Independent artifacts prevent optional import/apply failures from taking down the bridge. */
export async function buildNativeClient(root: string, output: string) {
  for (const spec of [
    { name: NATIVE_CLIENT_PACKAGE, component: 'bridge', entry: 'entry', inject: NATIVE_CLIENT_INJECT },
    { name: NATIVE_STEERING_PACKAGE, component: 'steering', entry: 'steering-entry', inject: NATIVE_STEERING_INJECT },
  ]) {
    const result = await Bun.build({ entrypoints: [resolve(root, `src/native-client/${spec.entry}.ts`)], target: 'browser',
      format: 'cjs', external: ['react', 'react/jsx-runtime'], minify: true,
      define: { 'process.env.NODE_ENV': '"production"' } });
    if (!result.success) throw new AggregateError(result.logs, `Native ${spec.component} client build failed`);
    const client = `window.__ModuleLoader__.load({id:${JSON.stringify(spec.name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;var __workaNativeRequire=require;\n${await result.outputs[0]!.text()}\nreturn module.exports;}});\n`;
    const destination = resolve(output, `native-${spec.component}`);
    await Bun.write(resolve(destination, 'lib/client.js'), client);
    // The legacy ./client export remains the base bridge, not a combined entry.
    if (spec.component === 'bridge') await Bun.write(resolve(output, 'client.js'), client);
    await Bun.write(resolve(destination, 'lib/index.js'), 'export function apply() {}\n');
    await Bun.write(resolve(destination, 'package.json'), JSON.stringify({
      name: spec.name, private: true, type: 'module',
      exports: { '.': './lib/index.js', './client': './lib/client.js', './package.json': './package.json' },
      dsh: { client: { platform: 'web', inject: spec.inject } },
    }, null, 2) + '\n');
    await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([
      { id: `worka-native-${spec.component}-module`, name: './lib/index.js' },
    ], null, 2) + '\n');
  }
}
