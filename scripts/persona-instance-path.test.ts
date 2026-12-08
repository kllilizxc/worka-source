import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPersonaInstanceLocation, defaultPersonaInstanceDir, samePersonaRuntime } from './persona-instance-path';

test('runtime provenance accepts path aliases but rejects other and missing roots', () => {
  const base = mkdtempSync(join(tmpdir(), 'persona-runtime-path-'));
  try {
    const actual = join(base, 'runtime'), alias = join(base, 'alias'), other = join(base, 'other');
    mkdirSync(actual); mkdirSync(other); symlinkSync(actual, alias, 'dir');
    expect(samePersonaRuntime(alias, actual)).toBe(true);
    expect(samePersonaRuntime(alias, other)).toBe(false);
    expect(() => samePersonaRuntime(alias, join(base, 'missing'))).toThrow();
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('persona instance defaults live under TMPDIR and outside the report checkout', () => {
  const instance = defaultPersonaInstanceDir('e2e-2026-11-07-test', 'maya');
  expect(instance).toBe(join(tmpdir(), 'worka-persona', 'e2e-2026-11-07-test', 'maya'));
  expect(assertPersonaInstanceLocation(instance)).toBe(instance);
});

test('an explicit absolute instance root isolates a run from the shared temporary root', () => {
  const base=join(tmpdir(),'update-owned-instances');
  expect(defaultPersonaInstanceDir('run-1','a8',base)).toBe(join(base,'run-1','a8'));
  expect(()=>defaultPersonaInstanceDir('run-1','a8','relative')).toThrow('absolute');
});

test('persona instances reject Git and agent guidance in the directory or any parent', () => {
  const base = mkdtempSync(join(tmpdir(), 'persona-instance-location-'));
  try {
    for (const marker of ['.git', 'AGENTS.md', 'CLAUDE.md']) {
      const checkout = join(base, marker.replaceAll('.', 'dot'));
      const instance = join(checkout, 'reports', 'instance');
      mkdirSync(checkout, { recursive: true });
      if (marker === '.git') mkdirSync(join(checkout, marker));
      else writeFileSync(join(checkout, marker), 'checkout guidance');
      expect(() => assertPersonaInstanceLocation(instance)).toThrow(`found ${join(checkout, marker)}`);
    }
    const local = join(base, 'local-instance');
    mkdirSync(local);
    writeFileSync(join(local, 'AGENTS.md'), 'instance guidance');
    expect(() => assertPersonaInstanceLocation(local)).toThrow('outside every Git checkout');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Web instance creation rejects a checkout before writing the instance', () => {
  const base=mkdtempSync(join(tmpdir(),'persona-instance-launch-guard-')), checkout=join(base,'checkout'), instance=join(checkout,'reports','instance');
  try {
    mkdirSync(join(checkout,'.git'),{recursive:true});
    const result=spawnSync(process.execPath,[join(import.meta.dir,'persona-instance.ts'),'start','--instance',instance,'--port','4281'],{encoding:'utf8',timeout:10000});
    expect(result.status).not.toBe(0); expect(result.stderr).toContain('outside every Git checkout'); expect(existsSync(instance)).toBe(false);
  } finally {
    rmSync(base,{recursive:true,force:true});
  }
});
