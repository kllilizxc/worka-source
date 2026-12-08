import { cp, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

/** The pinned locale client supports process-local registries when no Host form is supplied. */
export async function buildNativeLocale(root: string, output: string) {
  const require = createRequire(resolve(root, 'package.json'));
  const source = dirname(require.resolve('@deepseek-ai/dsh-client-locale/package.json'));
  const destination = resolve(output, 'native-locale');
  const manifest = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'));
  if (manifest.version !== '0.2.1-rc.5') throw new Error('Embedded locale adapter requires the pinned DSH locale client');
  const client = await readFile(resolve(source, 'lib/client.js'), 'utf8');
  const constructor = 'const locale = new LocaleRuntime(ctx, ctx.configForms.get(LOCALE_SETTINGS_NAMESPACE), bootstrap);';
  if (client.split(constructor).length !== 2) throw new Error('DSH locale construction changed; review the embedded locale adapter');
  await mkdir(destination, { recursive: true });
  await cp(resolve(source, 'lib'), resolve(destination, 'lib'), { recursive: true });
  await cp(resolve(source, 'locale'), resolve(destination, 'locale'), { recursive: true });
  await cp(resolve(source, 'package.json'), resolve(destination, 'package.json'));
  await cp(resolve(root, 'vendor/dsh-conversation/LICENSE'), resolve(destination, 'LICENSE'));
  // Ordinary DSH retains its Host preference. Only the explicitly marked Worka
  // iframe uses the public standalone registry, so setLocale never writes Host settings.
  const replacement = `const workaFrame = /^worka-native:[A-Za-z0-9._-]{1,128}\\|(en|zh)\\|(?:0|1(?::[a-z0-9][a-z0-9-]{0,63})?)$/.exec(window.name);
            const workaEmbedded = window.parent !== window && !!workaFrame;
            const workaLanguage = workaFrame?.[1] === 'en' ? 'en' : 'zh';
            const locale = new LocaleRuntime(ctx, workaEmbedded ? undefined : ctx.configForms.get(LOCALE_SETTINGS_NAMESPACE),
              workaEmbedded ? { languages: [workaLanguage], preference: workaLanguage } : bootstrap);`;
  await Bun.write(resolve(destination, 'lib/client.js'), client.replace(constructor, replacement));
  await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([
    { id: 'worka-native-locale-module', name: './lib/index.js' },
  ], null, 2) + '\n');
}
