import { cp, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { realpathSync } from 'node:fs';

/** Worka supplies conversation evidence; DSH owns routing, validation and cancellation. */
export async function buildNativeTitle(root:string,output:string) {
  const hostRequire=createRequire(realpathSync(resolve(root,'node_modules/@deepseek-ai/dsh/package.json')));
  const baseRequire=createRequire(hostRequire.resolve('@deepseek-ai/dsh-base/package.json'));
  const require=createRequire(baseRequire.resolve('@deepseek-ai/dsh-session-title-first-prompt-llm/package.json'));
  const destination=resolve(output,'native-title');
  for (const [name,folder] of [['dsh-session-title-llm','policy'],['dsh-session-title-first-prompt-llm','provider']] as const) {
    const source=dirname(require.resolve(`@deepseek-ai/${name}/package.json`));
    const manifest=JSON.parse(await readFile(resolve(source,'package.json'),'utf8'));
    if(manifest.version!=='0.2.1-rc.5')throw new Error('Worka title adapter requires pinned DSH title packages');
    await mkdir(resolve(destination,folder),{recursive:true});
    await cp(resolve(source,'lib'),resolve(destination,folder,'lib'),{recursive:true});
    if (manifest.exports?.['./locale/*.json']) await cp(resolve(source,'locale'),resolve(destination,folder,'locale'),{recursive:true});
    await cp(resolve(source,'package.json'),resolve(destination,folder,'package.json'));
    await cp(resolve(root,'vendor/dsh-conversation/LICENSE'),resolve(destination,folder,'LICENSE'));
  }
  const providerPath=resolve(destination,'provider/lib/index.js');
  const provider=await readFile(providerPath,'utf8');
  const generate = /async generate\(request\) \{[\s\S]*?\n\t\t\}(?=\n\t\}\);)/g;
  if ([...provider.matchAll(generate)].length !== 1 || !provider.includes('system: systemPrompt(resolved),')
    || !provider.includes('"@deepseek-ai/dsh-session-title-llm"') || !provider.includes('"sessionTitle",')) {
    throw new Error('DSH title provider changed; review the Worka adapter');
  }
  const adapted = provider
    .replace('"@deepseek-ai/dsh-session-title-llm"', '"../../policy/lib/index.js"')
    .replace('"sessionTitle",', '"sessionTitle", "sessionProjections", "worka",')
    .replace(/async generate\(request\) \{[\s\S]*?\n\t\t\}(?=\n\t}\);)/, `async generate(request) {
      const first = request.messages[0];
      if (!first) throw new Error('Title generation requires a human message');
      const plan = await prepareConversationTitle(ctx, request, resolved);
      if (plan && !plan.input) return plan.fallback;
      const messageSeqs = plan?.fallback.messageSeqs ?? [first.seq];
      const response = await executeSessionTitleLlm(ctx, resolved, request, titleProvider, {
        input: plan?.input ?? frameMessages([first]), system: plan?.system ?? systemPrompt(resolved), messageSeqs, selectReasoningEffort
      });
      const title = titleFromResponse(response);
      return { title: plan && title === "[?]" ? plan.fallback.title : title, messageSeqs, model: response.model };
    }`);
  if (!adapted.includes('const plan = await prepareConversationTitle')) throw new Error('DSH title provider adapter installation failed');
  await Bun.write(providerPath, `import { prepareConversationTitle } from '../../language.js';\n` + adapted);
  const language=await Bun.build({entrypoints:[resolve(root,'src/title-generation-input.ts')],external: ['@deepseek-ai/*'],target: 'node', minify: true, sourcemap: 'none',format:'esm'});
  if(!language.success)throw new AggregateError(language.logs,'Title language helper failed');
  await Bun.write(resolve(destination,'language.js'),await language.outputs[0]!.text());
  await Bun.write(resolve(destination,'entries.json'),JSON.stringify([{id:'worka-native-title-provider',name:'./provider/lib/index.js'}],null,2)+'\n');
  const loader=await Bun.build({entrypoints:[resolve(root,'src/native-title-loader.ts')],target: 'node', minify: true, sourcemap: 'none',packages:'external',outdir:output});
  if(!loader.success)throw new AggregateError(loader.logs,'Title loader failed');
}
