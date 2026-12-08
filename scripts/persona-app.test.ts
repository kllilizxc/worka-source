import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { appOwnsCdpPort, findUpdatedAppProcesses, personaAppEnvironment, verifyWorkspace, waitInstanceFilesClosed } from './persona-app';

test('updated App adoption matches only the exact isolated executable',()=>{
  const app='/private/test/runtime-app/Worka.app/Contents/MacOS/Worka';
  expect(findUpdatedAppProcesses(`12 ${app}\n13 ${app} --remote-debugging-port=9222\n14 ${app}-other\n15 /Applications/Worka.app/Contents/MacOS/Worka\n16 ${app} --require /runtime/preload.cjs /runtime/dsh.js\n17 ${app} --experimental-vm-modules /runtime/worker.js`,[app])).toEqual([12,13]);
});

test('workspace accepts the physical instance path but rejects a symlink escape', () => {
  const parent=mkdtempSync(join(tmpdir(),'persona-workspace-alias-'));
  const instance=join(parent,'instance'), alias=join(parent,'alias'), outside=join(parent,'outside');
  mkdirSync(instance); mkdirSync(outside); symlinkSync(instance,alias);
  writeFileSync(join(instance,'preferences.json'),JSON.stringify({workspace:join(realpathSync(instance),'workspace')}));
  expect(()=>verifyWorkspace(alias)).not.toThrow();
  symlinkSync(outside,join(instance,'escape'));
  writeFileSync(join(instance,'preferences.json'),JSON.stringify({workspace:join(realpathSync(instance),'escape','workspace')}));
  expect(()=>verifyWorkspace(alias)).toThrow('workspace must be inside');
});
import { personaAppFingerprint } from './persona-app-bundle.mjs';

test('Desktop launch redirects shared native stores and inherited injection paths', () => {
  const env=personaAppEnvironment('/tmp/owned-app', { HOME:'/shared', CODEX_HOME:'/shared/codex', CLAUDE_CONFIG_DIR:'/shared/claude',
    DSH_HOME:'/shared/dsh', RELAY_CODEX_LINK_PATH:'/shared/codex-links', RELAY_CLAUDE_LINK_PATH:'/shared/claude-links',
    WORKBENCH_CONNECTION_FILE:'/shared/connection', NODE_OPTIONS:'--require=/shared/hook', WORKA_UPDATE_DEFAULTS:'/shared/updates', WORKA_DIAGNOSTICS_ONLY:'1',
    OPENAI_API_KEY:'secret',ANTHROPIC_API_KEY:'secret',CODEX_API_KEY:'secret',WORKA_AGENT_REGISTRY:'https://elsewhere.invalid',
    RELAY_CODEX_COMMAND:'/outside/codex',PATH:'/usr/bin:/bin',WORKA_REPLAY:'1' });
  expect(env.HOME).toBe('/tmp/owned-app/home'); expect(env.CODEX_HOME).toBe('/tmp/owned-app/codex-home');
  expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/owned-app/claude-home'); expect(env.DSH_HOME).toBe('/tmp/owned-app/dsh');
  expect(env.RELAY_CODEX_LINK_PATH).toBe('/tmp/owned-app/relay/codex-dsh-links.json');
  expect(env.RELAY_CLAUDE_LINK_PATH).toBe('/tmp/owned-app/relay/claude-dsh-links.json');
  expect(env.WORKA_DESKTOP_DATA_DIR).toBe('/tmp/owned-app');
  expect(env.WORKBENCH_CONNECTION_FILE).toBeUndefined(); expect(env.NODE_OPTIONS).toBeUndefined();
  expect(env.WORKA_UPDATE_DEFAULTS).toBeUndefined();
  expect(env.WORKA_DIAGNOSTICS_ONLY).toBe('1');
  expect(env.PATH).toBe('/usr/bin:/bin');expect(env.WORKA_REPLAY).toBe('1');
  for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','CODEX_API_KEY','WORKA_AGENT_REGISTRY','RELAY_CODEX_COMMAND'])expect(env[key]).toBeUndefined();
});

test('diagnostic update recovery is forwarded only with diagnostic mode',()=>{
  expect(personaAppEnvironment('/tmp/owned-app',{WORKA_DIAGNOSTICS_RESUME_UPDATES:'1'}).WORKA_DIAGNOSTICS_RESUME_UPDATES).toBeUndefined();
  expect(personaAppEnvironment('/tmp/owned-app',{WORKA_DIAGNOSTICS_ONLY:'1',WORKA_DIAGNOSTICS_RESUME_UPDATES:'1'}).WORKA_DIAGNOSTICS_RESUME_UPDATES).toBe('1');
});

test('network fault proxy is confined to loopback and diagnostic or local-feed mode',()=>{
  expect(()=>personaAppEnvironment('/tmp/owned-app',{WORKA_PERSONA_HTTP_PROXY:'http://127.0.0.1:1234'})).toThrow('diagnostic mode');
  expect(()=>personaAppEnvironment('/tmp/owned-app',{WORKA_DIAGNOSTICS_ONLY:'1',WORKA_PERSONA_HTTP_PROXY:'http://example.com:1234'})).toThrow('loopback');
  const env=personaAppEnvironment('/tmp/owned-app',{WORKA_DIAGNOSTICS_ONLY:'1',WORKA_PERSONA_HTTP_PROXY:'http://127.0.0.1:1234'});
  expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:1234');expect(env.NODE_USE_ENV_PROXY).toBe('1');expect(env.NO_PROXY).toContain('127.0.0.1');
  const localEnv=personaAppEnvironment('/tmp/owned-app',{WORKA_UPDATE_E2E_LOCAL_FEED_DIR:'/tmp/local-feed',WORKA_PERSONA_HTTP_PROXY:'http://127.0.0.1:1234',WORKA_PERSONA_EXTRA_CA_CERTS:'/tmp/local-feed/tls/ca.pem'});
  expect(localEnv.WORKA_UPDATE_E2E_LOCAL_FEED_DIR).toBe('/tmp/local-feed');
  expect(localEnv.NODE_EXTRA_CA_CERTS).toBe('/tmp/local-feed/tls/ca.pem');
  expect(()=>personaAppEnvironment('/tmp/owned-app',{WORKA_UPDATE_E2E_LOCAL_FEED_DIR:'/tmp/local-feed',WORKA_PERSONA_HTTP_PROXY:'http://127.0.0.1:1234',WORKA_PERSONA_EXTRA_CA_CERTS:'/tmp/outside/ca.pem'})).toThrow('inside the local feed directory');
});

function fakeApp(base:string) {
  const app=join(base,'source/Worka.app');
  const files=['Contents/Resources/app.asar','Contents/Resources/runtime/release.json',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/plugin.js','Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/record-worker-runtime.js',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/execution-worker-runtime.js','Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/package.json',
    'Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/lib/host-plugin.js'];
  for(const name of files) {const path=join(app,name);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,name==='Contents/Resources/app.asar'?'WORKA_DESKTOP_DATA_DIR':name);}
  writeFileSync(join(app,'Contents/Info.plist'),`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.worka.desktop</string><key>CFBundleName</key><string>Worka</string><key>CFBundleExecutable</key><string>Worka</string><key>CFBundleShortVersionString</key><string>1</string></dict></plist>`);
  const executable=join(app,'Contents/MacOS/Worka');mkdirSync(dirname(executable),{recursive:true});writeFileSync(executable,'#!/bin/sh\nexit 1\n');chmodSync(executable,0o755);
  return app;
}
function fakeLaunch(base:string,app:string,instance:string) {
  return spawnSync(process.execPath,[join(import.meta.dir,'persona-app.ts'),'start','--instance',instance,'--app',app],{encoding:'utf8',timeout:20000,env:{...process.env,HOME:join(base,'home'),CODEX_HOME:join(base,'codex')}});
}
test('a failed Desktop process is stopped before startup returns', () => {
  const base=mkdtempSync(join(tmpdir(),'persona-app-failed-start-')),app=fakeApp(base),instance=join(base,'instance');
  const result=fakeLaunch(base,app,instance);
  expect(result.status).not.toBe(0);expect(existsSync(join(instance,'.persona-app-starting'))).toBe(false);
  expect(statSync(join(app,'Contents/Resources/app.asar')).ino).not.toBe(statSync(join(instance,'runtime-app/Worka.app/Contents/Resources/app.asar')).ino);
});

test('a workspace under a symlink to an external directory is rejected before launch', () => {
  const base=mkdtempSync(join(tmpdir(),'persona-app-workspace-')),app=fakeApp(base),instance=join(base,'instance'),outside=join(base,'outside');
  mkdirSync(instance);mkdirSync(outside);symlinkSync(outside,join(instance,'external'));
  writeFileSync(join(instance,'preferences.json'),JSON.stringify({workspace:join(instance,'external','not-created')}));
  const result=fakeLaunch(base,app,instance);
  expect(result.status).not.toBe(0);expect(result.stderr).toContain('workspace must be inside');
  expect(existsSync(join(outside,'not-created'))).toBe(false);
});

test('a symlinked owned Desktop bundle cannot target the source application', () => {
  const base=mkdtempSync(join(tmpdir(),'persona-app-bundle-link-')),app=fakeApp(base),instance=join(base,'instance');
  mkdirSync(join(instance,'runtime-app'),{recursive:true});symlinkSync(app,join(instance,'runtime-app/Worka.app'));
  const result=fakeLaunch(base,app,instance);
  expect(result.status).not.toBe(0);expect(result.stderr).toContain('instance-owned directory');
  expect(existsSync(join(instance,'.persona-app-starting'))).toBe(false);
});

test('Desktop fingerprint changes when a host or Relay implementation changes', () => {
  const app=mkdtempSync(join(tmpdir(),'persona-app-fingerprint-'));
  const files=['Contents/Info.plist','Contents/Resources/app.asar','Contents/Resources/runtime/release.json',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/plugin.js','Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/record-worker-runtime.js',
    'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/execution-worker-runtime.js','Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/package.json',
    'Contents/Resources/runtime/node_modules/relay-dsh-plugin-codex/lib/host-plugin.js'];
  for(const name of files) {const path=join(app,name);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,name);}
  const first=personaAppFingerprint(app);
  writeFileSync(join(app,files.at(-1)!), 'changed');
  expect(personaAppFingerprint(app)).not.toBe(first);
});

test('CDP readiness requires the actual listening process to be the App', async () => {
  const server=createServer();
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve());});
  const address=server.address();if(!address || typeof address==='string')throw Error('No fixture port');
  try {
    expect(appOwnsCdpPort(process.pid,address.port)).toBe(true);
    expect(()=>appOwnsCdpPort(process.pid+1,address.port)).toThrow('owned by another process');
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  expect(appOwnsCdpPort(process.pid,address.port)).toBe(false);
});

test('stop refuses replacement if a detached Desktop host outlived its App', async () => {
  const instance=mkdtempSync(join(tmpdir(),'persona-app-orphan-host-'));
  writeFileSync(join(instance,'instance.json'),JSON.stringify({version:1,surface:'app',instance,pid:99999999,started:'old process'}));
  const marker=join(instance,'.persona-app-starting');writeFileSync(marker,'startup in progress');
  const host=spawn(process.execPath,['-e','setTimeout(()=>{},10000)','dsh/lib/bin.js',join(instance,'desktop.patch.json')],{stdio:'ignore'});
  await new Promise<void>((resolve,reject)=>{host.once('spawn',()=>resolve());host.once('error',reject);});
  try {
    const result=spawnSync(process.execPath,[join(import.meta.dir,'persona-app.ts'),'stop','--instance',instance],{encoding:'utf8',timeout:10000});
    expect(result.status).not.toBe(0);expect(result.stderr).toContain('Desktop host remains active');
    const restart=spawnSync(process.execPath,[join(import.meta.dir,'persona-app.ts'),'start','--instance',instance],{encoding:'utf8',timeout:10000});
    expect(restart.status).not.toBe(0);expect(restart.stderr).toContain('Desktop host remains active');
    expect(existsSync(marker)).toBe(true);
  } finally {host.kill();await new Promise<void>(resolve=>host.once('exit',()=>resolve()));}
  const stopped=spawnSync(process.execPath,[join(import.meta.dir,'persona-app.ts'),'stop','--instance',instance],{encoding:'utf8',timeout:10000});
  expect(stopped.status).toBe(0);expect(existsSync(marker)).toBe(false);
});

test('stop waits for transient helper file handles to close and fails closed when held open', async () => {
  let checks=0;
  await waitInstanceFilesClosed('/unused',()=>++checks>=3,5,5);
  expect(checks).toBe(3);
  await expect(waitInstanceFilesClosed('/unused',()=>false,2,5)).rejects.toThrow('Cannot verify all instance files are closed');
});
