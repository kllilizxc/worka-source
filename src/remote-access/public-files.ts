import {readFile,realpath,stat} from 'node:fs/promises';
import {resolve,relative,extname} from 'node:path';
import {acceptsGzip, encodeResponse, encodingQuality} from '../http-compression';
import { NOTE_RUNTIME_ROOT } from '../note-runtime-contract';
import { resolveNoteRuntimeAsset, resolveNoteRuntimePack } from '../note-runtime-assets';

/** Public shell assets contain no workspace configuration or credentials. */
export async function remotePublicFile(directory:string,request:Request,surface:'share'|'owner'='share'):Promise<Response|undefined> {
  const url=new URL(request.url);
  if (url.pathname.startsWith(NOTE_RUNTIME_ROOT)) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const common = { 'access-control-allow-origin': '*', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
    const header = request.headers.get('accept-encoding') ?? undefined;
    const asset = await resolveNoteRuntimeAsset(resolve(directory, '..'), url.pathname);
    if (!asset) {
      const pack = await resolveNoteRuntimePack(resolve(directory, '..'), url.pathname);
      if (!pack) return new Response(null, { status: 404, headers: { ...common, 'cache-control': 'no-store' } });
      if (encodingQuality(header, 'br') > 0 && encodingQuality(header, 'br') >= encodingQuality(header, 'gzip')) {
        return new Response(request.method === 'HEAD' ? null : pack.br as BodyInit, {
          headers: { ...common, 'content-length': String(pack.br.length), 'content-encoding': 'br', 'etag': pack.etag,
            'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable', 'vary': 'Accept-Encoding' },
        });
      }
      const encoded = await encodeResponse(pack.raw, 'text/javascript; charset=utf-8', header, 'asset');
      request.signal.throwIfAborted();
      const { 'Content-Encoding': contentEncoding, 'Content-Length': contentLength } = encoded.headers;
      return new Response(request.method === 'HEAD' ? null : encoded.body as BodyInit, {
        headers: { ...common, 'content-length': contentLength!, ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}), 'etag': pack.etag,
          'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable', 'vary': 'Accept-Encoding' },
      });
    }
    const variants = ['br', 'gzip'].filter(name => encodingQuality(header, name) > 0)
      .sort((a, b) => encodingQuality(header, b) - encodingQuality(header, a));
    let file = asset.file, encoding: string | undefined;
    for (const candidate of variants) {
      const compressed = asset.file + (candidate === 'br' ? '.br' : '.gz');
      try {
        if (await realpath(compressed) !== compressed) continue;
        file = compressed; encoding = candidate; break;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const type = asset.file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    if (!encoding && acceptsGzip(header)) {
      const raw = await readFile(asset.file, { signal: request.signal });
      const encoded = await encodeResponse(raw, type, header, 'asset');
      request.signal.throwIfAborted();
      const { 'Content-Encoding': contentEncoding, 'Content-Length': contentLength } = encoded.headers;
      return new Response(request.method === 'HEAD' ? null : encoded.body as BodyInit, {
        headers: { ...common, 'content-length': contentLength!, ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}),
          'content-type': type, 'cache-control': 'public, max-age=31536000, immutable', 'vary': 'Accept-Encoding' },
      });
    }
    const info = await stat(file);
    const body = request.method === 'HEAD' ? null : await readFile(file, { signal: request.signal });
    request.signal.throwIfAborted();
    return new Response(body as BodyInit | null, { headers: { ...common, 'content-length': String(info.size), ...(encoding ? { 'content-encoding': encoding } : {}),
      'content-type': type, 'cache-control': 'public, max-age=31536000, immutable', 'vary': 'Accept-Encoding' } });
  }

  const prefix=surface==='owner'?'/owner-ui/':'/remote-ui/';
  const shell=surface==='owner'?url.pathname==='/pair':/^\/share\/[^/]+$/.test(url.pathname);
  if(!shell&&!url.pathname.startsWith(prefix))return;
  if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405});
  const path=shell?'index.html':url.pathname.slice(prefix.length);
  if(!/^[A-Za-z0-9_.-]+$/.test(path)||path.startsWith('.'))return new Response(null,{status:404});
  const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'};
  if(!mime[extname(path)]||extname(path)==='.html'&&path!=='index.html')return new Response(null,{status:404});
  try {
    const root=await realpath(directory),file=await realpath(resolve(root,path));
    if(relative(root,file)!==path||!(await stat(file)).isFile())return new Response(null,{status:404});
    let body=await readFile(file);
    if(shell)body=Buffer.from(body.toString('utf8').replace('<head>',`<head><base href="${prefix}">`));
    const encoded=await encodeResponse(body,mime[extname(path)]!,request.headers.get('accept-encoding')??undefined);
    request.signal.throwIfAborted();
    return new Response(request.method==='HEAD'?null:encoded.body as BodyInit,{headers:{'content-type':mime[extname(path)]!,...encoded.headers,
      'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; img-src 'self' data:; font-src 'self' data:; base-uri 'self'; frame-ancestors 'none'"}});
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return new Response(null,{status:404});throw error}
}
