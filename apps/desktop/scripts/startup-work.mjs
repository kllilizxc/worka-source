import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {cacheNativeBuiltins} from './cache-native-builtins.mjs';
import {optimizeResolution} from './optimize-resolution.mjs';

async function manifest(path) {
  try { return JSON.parse(await readFile(path,'utf8')); }
  catch(error) { if(error.code==='ENOENT')return;throw error; }
}

/** Apply backports only to their pinned dependency versions in the copied payload. */
export async function reduceRuntimeStartupWork(runtime) {
  const native=resolve(runtime,'node_modules/node-addon-require-builtin');
  if((await manifest(resolve(native,'package.json')))?.version==='0.1.9') {
    const file=resolve(native,'lib/index.js'),source=await readFile(file,'utf8');
    const changed=cacheNativeBuiltins(source);
    if(changed!==source)await writeFile(file,changed);
  }
  const boot=resolve(runtime,'node_modules/@deepseek-ai/dsh-app-boot');
  if((await manifest(resolve(boot,'package.json')))?.version==='0.2.1-rc.5') {
    for(const name of ['index.js','worker/profile-resolution-bootstrap.js']) {
      const file=resolve(boot,'lib',name),source=await readFile(file,'utf8');
      const changed=optimizeResolution(source);
      if(changed!==source)await writeFile(file,changed);
    }
  }
}
