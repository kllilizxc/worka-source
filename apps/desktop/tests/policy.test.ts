import { describe, expect, test } from 'bun:test';
import { isWorkbenchDocument, isLocalNavigation, canWriteWorkbenchClipboard, canUseWorkbenchMicrophone, canInvokeDesktop } from '../src/policy';
describe('desktop boundary',()=>{
  test('clipboard writing is limited to Workbench and its local frames, never reading',()=>{
    const url='http://127.0.0.1:123/workbench/';
    expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:true,requestingUrl:url},url,123)).toBe(true);
    for(const permission of ['clipboard-read','media','display-capture','unknown']) expect(canWriteWorkbenchClipboard(permission,{isMainFrame:true,requestingUrl:url},url,123)).toBe(false);
    for(const requestingUrl of [undefined,'http://localhost:123/workbench/',url+'notes/a/view/','http://127.0.0.1:124/workbench/','https://remote.test/workbench/']) expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:true,requestingUrl},url,123)).toBe(false);
    expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:false,requestingUrl:'http://127.0.0.1:20000/'},url,123)).toBe(true);
    expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:false,requestingUrl:'http://localhost:123/workbench/notes/a/view/'},url,123)).toBe(true);
    for(const requestingUrl of [undefined,'https://remote.test/','http://localhost.example.com/','file:///tmp/a.html','data:text/html,test']) expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:false,requestingUrl},url,123)).toBe(false);
    expect(canWriteWorkbenchClipboard('clipboard-read',{isMainFrame:false,requestingUrl:'http://127.0.0.1:20000/'},url,123)).toBe(false);
    expect(canWriteWorkbenchClipboard('clipboard-sanitized-write',{isMainFrame:true,requestingUrl:url},'data:text/html,loading',123)).toBe(false);
  });
  test('only exact Worka top document has privileges',()=>{
    expect(isWorkbenchDocument('http://127.0.0.1:123/workbench/','http://127.0.0.1:123')).toBe(true);
    for(const url of ['http://localhost:123/workbench/','http://127.0.0.1:124/workbench/','http://127.0.0.1:123/workbench/notes/a/view/','https://example.com/workbench/']) expect(isWorkbenchDocument(url,'http://127.0.0.1:123')).toBe(false);
  });
  test('only the local native conversation frame can request audio, never camera or other frames',()=>{
    const top='http://127.0.0.1:123/workbench/',request={isMainFrame:false,requestingUrl:'http://127.0.0.1:123/',securityOrigin:'http://127.0.0.1:123'};
    expect(canUseWorkbenchMicrophone('media',{...request,mediaTypes:['audio']},top,123)).toBe(true);
    expect(canUseWorkbenchMicrophone('media',{...request,securityOrigin:'http://127.0.0.1:123/',mediaTypes:['audio']},top,123)).toBe(true);
    expect(canUseWorkbenchMicrophone('media',{...request,mediaType:'audio'},top,123)).toBe(true);
    for(const change of [{mediaTypes:['video']},{mediaTypes:['audio','video']},{mediaTypes:['audio','video'],mediaType:'audio'},{mediaTypes:[]},{mediaType:'unknown'},{isMainFrame:true,mediaType:'audio'},
      {requestingUrl:'http://127.0.0.1:123/workbench/notes/a/view/',mediaType:'audio'},{requestingUrl:'http://127.0.0.1:124/',mediaType:'audio'},
      {securityOrigin:'https://evil.example',mediaType:'audio'}]) expect(canUseWorkbenchMicrophone('media',{...request,...change},top,123)).toBe(false);
    expect(canUseWorkbenchMicrophone('display-capture',{...request,mediaType:'audio'},top,123)).toBe(false);
    expect(canUseWorkbenchMicrophone('media',{...request,mediaType:'audio'},'https://evil.example/workbench/',123)).toBe(false);
  });
  test('native desktop calls reject other windows, subframes and untrusted documents',()=>{
    expect(canInvokeDesktop(true,true,'http://127.0.0.1:123/workbench/',123)).toBe(true);
    expect(canInvokeDesktop(false,true,'http://127.0.0.1:123/workbench/',123)).toBe(false);
    expect(canInvokeDesktop(true,false,'http://127.0.0.1:123/workbench/',123)).toBe(false);
    expect(canInvokeDesktop(true,true,'http://127.0.0.1:123/workbench/notes/evil/view/',123)).toBe(false);
    expect(canInvokeDesktop(true,true,'https://evil.example/workbench/',123)).toBe(false);
  });
  test('navigation cannot escape through lookalike host or protocol',()=>{
    expect(isLocalNavigation('http://localhost:123/workbench/native',123)).toBe(true);
    for(const url of ['file:///etc/passwd','http://localhost.example.com:123/','http://127.0.0.1:124/','https://127.0.0.1:123/']) expect(isLocalNavigation(url,123)).toBe(false);
  });
});

describe('internal runtime package sources', () => {
  test('replace only bundled packages and leave the manifest alone without config', async () => {
    const { applyRuntimePackages, parseRuntimePackages } = await import('../scripts/runtime-packages');
    const manifest = { name: 'runtime', dependencies: { 'relay-dsh-plugin-codex': '0.2.4', pnpm: '10.32.1' } };
    expect(parseRuntimePackages(undefined)).toEqual({});
    expect(applyRuntimePackages(manifest, {})).toEqual(manifest);
    const packages = parseRuntimePackages(JSON.stringify({ 'relay-dsh-plugin-codex': 'git+ssh://git@git.example.test/team/codex.git#main' }));
    expect(applyRuntimePackages(manifest, packages).dependencies).toEqual({ 'relay-dsh-plugin-codex': 'git+ssh://git@git.example.test/team/codex.git#main', pnpm: '10.32.1' });
    expect(manifest.dependencies['relay-dsh-plugin-codex']).toBe('0.2.4');
    expect(() => applyRuntimePackages(manifest, { 'left-pad': '1.0.0' })).toThrow();
    expect(() => parseRuntimePackages('["x"]')).toThrow();
    expect(() => parseRuntimePackages('{"x":""}')).toThrow();
  });
});
