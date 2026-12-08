import {mkdir,readFile,writeFile,readdir,copyFile,chmod,rename,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';

/** Build the ordinary client, never the test-only TLS adapter or relay server. */
export async function prepareTunnel(root:string,runtime:string,go=process.env.WORKA_BUILD_GO??'go'){
 const cwd=resolve(root,'services/connection');
 const env={...process.env,GOOS:'darwin',GOARCH:'arm64',CGO_ENABLED:'0',GOFLAGS:'',GOWORK:'off',GOENV:'off',GOTOOLCHAIN:'local'};
 async function run(args:string[]){
  const child=Bun.spawn([go,...args],{cwd,env,stdout:'pipe',stderr:'pipe'});
  const [exit,stdout,stderr]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  if(exit!==0)throw Error(`Tunnel build failed: ${stderr}`);return stdout.trim();
 }
 const compiler=await run(['version']);
 if(!/^go version go1\.27\.1 /.test(compiler))throw Error('Desktop tunnel requires the pinned Go 1.27.1 compiler');
 const bin=resolve(runtime,'bin');await mkdir(bin,{recursive:true});
 const destination=join(bin,'worka-tunnel'),temporary=destination+'.partial';
 try{
  const child=Bun.spawn([process.env.WORKA_PYTHON_BINARY??'python3',resolve(cwd,'build-client.py'),'--go',go,'--output',temporary],{cwd,env,stdout:'pipe',stderr:'pipe'});
  const [exit,stdout,stderr]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  if(exit!==0)throw Error('Framed tunnel build failed: '+(stderr||stdout));
  await rename(temporary+'.provenance.json',destination+'.provenance.json');
  await chmod(temporary,0o755);await rename(temporary,destination);
 }finally{await rm(temporary,{force:true})}
 const licenses=resolve(runtime,'tunnel-licenses');await rm(licenses,{recursive:true,force:true});await mkdir(licenses,{recursive:true});
 await copyFile(resolve(await run(['env','GOROOT']),'LICENSE'),join(licenses,'GO-LICENSE'));
 for(const line of (await run(['list','-m','-f','{{.Path}}\t{{.Dir}}','all'])).split('\n')){
  const [name,directory]=line.split('\t');if(!directory)continue;
  const files=(await readdir(directory)).filter(file=>/^(LICENSE|COPYING|NOTICE)([.-]|$)/i.test(file));
  if(!files.length)continue;
  const target=join(licenses,name!.replaceAll('/','_'));await mkdir(target,{recursive:true});
  for(const file of files)await copyFile(join(directory,file),join(target,file));
 }
 await copyFile(resolve(root,'LICENSE'),join(licenses,'WORKA-LICENSE'));
 const sha256=createHash('sha256').update(await readFile(destination)).digest('hex');
 const goModSha256=createHash('sha256').update(await readFile(join(cwd,'go.mod'))).digest('hex');
 const goSumSha256=createHash('sha256').update(await readFile(join(cwd,'go.sum'))).digest('hex');
 const carrier=JSON.parse(await readFile(destination+'.provenance.json','utf8'));
 if(carrier.binarySha256!==sha256||carrier.production!==true||!carrier.carrier?.features?.includes('framed-https-v1'))throw Error('Framed tunnel provenance mismatch');
 const record={carrier:carrier.carrier,compiler:'go1.27.1',platform:'darwin',arch:'arm64',sha256,goModSha256,goSumSha256};
 await writeFile(resolve(runtime,'tunnel-release.json'),JSON.stringify(record,null,2)+'\n');return record;
}
