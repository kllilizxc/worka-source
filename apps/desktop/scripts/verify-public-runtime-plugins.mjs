#!/usr/bin/env node
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachePublicRuntimeArchives, planPublicRuntimeArchives } from './public-runtime-archives.mjs';

// Both editions use the same public baseline. Always start with an empty cache
// and send no GitHub/npm credentials. This does not test private edition inputs
// or replace either macOS App build.
if (process.argv.length !== 2) throw new Error('Usage: node apps/desktop/scripts/verify-public-runtime-plugins.mjs');
const lock = JSON.parse(await readFile(fileURLToPath(new URL('../runtime/package-lock.json', import.meta.url)), 'utf8'));
const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../runtime/package.json', import.meta.url)), 'utf8'));
const plan = planPublicRuntimeArchives(lock, { dependencies: manifest.dependencies });
if (plan.length !== 3) throw new Error(`Expected three public plugin archives; found ${plan.length}. Review this check when changing the distribution.`);
const cache = await mkdtemp(resolve(tmpdir(), 'worka-public-plugins-'));
try {
  const archives = await cachePublicRuntimeArchives(plan, cache);
  for (const archive of archives) console.log(`Verified ${archive.name}@${archive.version}: ${archive.sha256}\n${archive.url}`);
  console.log('Both editions: all three public release archives downloaded anonymously and match the frozen lock.');
} finally { await rm(cache, { recursive: true, force: true }); }
