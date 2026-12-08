// Attach to one dedicated canvas-window.cjs window backed by the local Worka app.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const [endpoint, output, countArg = '8', action = 'switch', noteId] = process.argv.slice(2);
const count = Number(countArg);
if (!endpoint || !output || !Number.isInteger(count) || count < 1 || !['switch', 'pan', 'note'].includes(action) || (action === 'note' && !noteId)) {
  throw Error('Usage: node scripts/profile-canvas-switch.mjs <local CDP URL> <new output directory> [trials per block] [switch|pan|note <note-id>]');
}
await mkdir(output); // Keep every run and its raw traces together.
const browser = await chromium.connectOverCDP(endpoint);
const pages = browser.contexts().flatMap(context => context.pages());
assert.equal(pages.length, 1, 'Use a dedicated Electron window so the presentation trace belongs to one page');
const page = pages[0];
assert.match(new URL(page.url()).pathname, /^\/workbench\//, 'Open the actual Worka desktop');
const panel = page.locator('.native-conversation-popover:visible');
const bubbles = page.locator('.conversation-bubble');
const anchor = page.locator('.note-card-anchor').first();
const cdp = await page.context().newCDPSession(page);
const tracing = await browser.newBrowserCDPSession();

async function openSession(id) {
  await page.locator(`.conversation-bubble[data-session-id="${id}"] .conversation-bubble-open`).click();
}
async function confirmSession(id) {
  await page.waitForFunction(id => {
    const panel = document.querySelector('.native-conversation-popover:not([hidden])');
    const doc = panel?.querySelector('iframe.native-conversation-frame')?.contentDocument;
    const history = doc?.querySelector('[data-worka-history-current][data-worka-history-visible] [data-conversation-active-scroll]')?.closest('[data-conversation-session]');
    if (doc?.querySelector('[data-worka-history-pending], [data-worka-history-deck][data-pending]')) return false;
    return panel?.getAttribute('data-presentation') === 'expanded'
      && document.querySelector('.conversation-bubble[data-selected]')?.getAttribute('data-session-id') === id
      && history?.getAttribute('data-conversation-session') === id;
  }, id, { timeout: 8000 });
}

async function pointOn(selectors, distance = 0) {
  return page.evaluate(({ selectors, distance }) => {
    for (let y = 95; y < innerHeight - 80; y += 50) for (let x = 14; x < innerWidth - distance - 20; x += 40) {
      const offsets = distance ? [0, distance / 4, distance / 2, 3 * distance / 4, distance] : [0];
      const free = offsets.every(dx => document.elementFromPoint(x + dx, y)?.matches(selectors));
      if (!free) continue;
      if (distance && Array.from(document.querySelectorAll('.note-card-anchor,.conversation-bubble,[data-group-id]')).some(node => {
        const r = node.getBoundingClientRect();
        return y >= r.top && y <= r.bottom && x + distance >= r.left && x <= r.right;
      })) continue;
      return { x, y };
    }
    throw Error('No unobstructed point on ' + selectors);
  }, { selectors, distance });
}
async function expectMaterial(material) {
  await page.waitForFunction(material => {
    const cached = document.querySelector('.native-conversation-board-glass[data-ready]');
    const plate = document.querySelector('.native-conversation-composer-plate');
    if (!plate) return false;
    const filter = getComputedStyle(plate).backdropFilter;
    return material === 'cached' ? !!cached && filter === 'none' : window.__workaProfileBackdropDrops > 0 && !cached && filter.includes('blur(');
  }, material, { timeout: 15000 });
}
async function collapse() {
  if (await panel.getAttribute('data-presentation') === 'expanded') {
    const p = await pointOn('.native-conversation-backdrop');
    await page.mouse.click(p.x, p.y);
    await page.waitForFunction(() => document.querySelector('.native-conversation-popover')?.getAttribute('data-presentation') === 'preview');
    await page.waitForTimeout(550);
  }
}
async function watchInput(type, point, name) {
  await page.evaluate(({ type, x, y, name }) => {
    performance.clearMarks(name);
    window.addEventListener(type, event => {
      if (event.isTrusted && Math.abs(event.clientX - x) <= 1 && Math.abs(event.clientY - y) <= 1) performance.mark(name);
    }, { capture: true, once: true });
  }, { type, ...point, name });
}
async function panAndReset(measureDrag = false) {
  const distance = measureDrag ? 176 : 120;
  const p = await pointOn('.desktop-picture-input,canvas.desktop-canvas,.canvas-board', distance);
  const before = await anchor.boundingBox();
  assert.ok(before, 'This profile needs a visible note as a camera reference');
  const end = { x: p.x + distance, y: p.y };
  if (measureDrag) {
    await watchInput('pointerdown', p, 'canvas-pan-start');
    await watchInput('pointerup', end, 'canvas-pan-end');
  }
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  if (measureDrag) {
    for (let i = 1; i <= 44; i++) {
      await page.mouse.move(p.x + 4 * i, p.y);
      await page.waitForTimeout(10);
    }
  } else await page.mouse.move(end.x, end.y, { steps: 16 });
  await page.mouse.up();
  await page.waitForFunction(x => Math.abs(document.querySelector('.note-card-anchor').getBoundingClientRect().x - x) < 2, before.x + distance, { timeout: 2500 });
  await page.mouse.move(end.x, end.y);
  await page.mouse.down(); await page.mouse.move(p.x, p.y, { steps: 16 }); await page.mouse.up();
  await page.waitForFunction(before => {
    const r = document.querySelector('.note-card-anchor').getBoundingClientRect();
    return Math.abs(r.x - before.x) < 2 && Math.abs(r.y - before.y) < 2 && Math.abs(r.width - before.width) < 1;
  }, before, { timeout: 2500 });
  await page.waitForTimeout(250);
}
function distribution(values) {
  if (!values.length) return null;
  const a = values.toSorted((a, b) => a - b);
  const round = n => Number(n.toFixed(2));
  return { n: a.length, medianMs: round((a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2), worstMs: round(a.at(-1)) };
}
async function traceFrames(file, measure, startMark, endMark, windowMs = 265) {
  await tracing.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: {
    recordMode: 'recordContinuously', traceBufferSizeInKb: 32768, includedCategories: ['cc', 'benchmark', 'viz', 'gpu', 'blink.user_timing', 'devtools.timeline'],
  } });
  let inputError, finished;
  try {
    await measure();
  } catch (error) { inputError = error; } finally {
    finished = new Promise(resolve => tracing.once('Tracing.tracingComplete', resolve));
    await tracing.send('Tracing.end');
  }
  const { stream } = await finished;
  const chunks = [];
  for (;;) {
    const part = await tracing.send('IO.read', { handle: stream });
    chunks.push(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
    if (part.eof) break;
  }
  await tracing.send('IO.close', { handle: stream });
  const raw = Buffer.concat(chunks);
  await writeFile(join(output, file), gzipSync(raw, { level: 1 }));
  if (inputError) throw inputError;
  const events = JSON.parse(raw).traceEvents;
  function mark(name) {
    const matches = events.filter(e => e.name === name);
    assert.equal(matches.length, 1, 'Expected one trusted input marker: ' + name);
    return matches[0];
  }
  const { ts: start, pid } = mark(startMark);
  const end = endMark ? mark(endMark).ts : start + windowMs * 1000;
  assert.ok(end > start);
  const inWindow = list => [...new Set(list)].filter(t => t >= start && t < end).sort((a, b) => a - b).map(t => (t - start) / 1000);
  // Several compositor frames can share one presentation timestamp. A real
  // operation can also complete without two presented frames in this window.
  const feedback = events.filter(e => e.name === 'SwapEndToPresentationCompositorFrame' && e.ph === 'e' && e.pid === pid).map(e => e.ts);
  const submissions = events.filter(e => e.name === 'Display::DrawAndSwap' && e.ph === 'X').map(e => e.ts + e.dur);
  const swaps = events.filter(e => e.name === 'NativeViewGLSurfaceEGL:RealSwapBuffers' && e.ph === 'X').map(e => e.ts + e.dur);
  if (action !== 'note') assert.ok(feedback.length || submissions.length || swaps.length, 'No frame clock in ' + file);
  return { trace: file, windowMs: (end - start) / 1000, presented: inWindow(feedback), submitted: inWindow(submissions), eglSwaps: inWindow(swaps) };
}
async function sampleSession(id, file) {
  const box = await page.locator(`.conversation-bubble[data-session-id="${id}"] .conversation-bubble-symbol`).boundingBox();
  assert.ok(box, 'Requested bubble is off the desktop');
  const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  await watchInput('pointerup', point, 'canvas-session-pointerup');
  const frames = await traceFrames(file, async () => {
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(350);
    await confirmSession(id);
  }, 'canvas-session-pointerup');
  return { id, ...frames };
}
async function profileMaterials(metadata) {
  const results = [];
  const ids = action === 'switch' ? await bubbles.evaluateAll(nodes => nodes.map(b => b.dataset.sessionId).filter(Boolean).slice(0, 2)) : [];
  if (action === 'switch') {
    assert.equal(new Set(ids).size, 2, 'Prepare two visible desktop conversations with history');
    assert.ok(ids.every(id => /^[\w-]+$/.test(id)), 'Unexpected session ID');
  }
  for (const [block, material] of ['cached', 'native', 'native', 'cached'].entries()) {
    // Withhold only the optional worker target. The main Canvas and its WebGL context stay active.
    let script;
    if (material === 'native') script = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      window.__workaProfileBackdropDrops = 0;
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message, ...rest) {
        if (message?.kind !== 'composer-backdrop') return post.call(this, message, ...rest);
        if (message.canvas) window.__workaProfileBackdropDrops++;
      };
    }` });
    await page.reload();
    await page.locator('canvas.desktop-canvas[data-card-pictures]').waitFor();
    await panel.waitFor();
    await expectMaterial(material);
    if (script) await cdp.send('Page.removeScriptToEvaluateOnNewDocument', script);
    // Warm both native histories before timing, leaving the same source session selected.
    for (const id of ids.toReversed()) { await collapse(); await openSession(id); await confirmSession(id); }
    for (let i = 0; i < count; i++) {
      await collapse(); await expectMaterial(material);
      const file = `${block}-${material}-${i}.json.gz`;
      if (action === 'pan') {
        const frames = await traceFrames(file, () => panAndReset(true), 'canvas-pan-start', 'canvas-pan-end');
        results.push({ block, material, ...frames });
        continue;
      }
      await panAndReset(); await expectMaterial(material);
      const source = await panel.evaluate(p => {
        const doc = p.querySelector('iframe.native-conversation-frame')?.contentDocument;
        return doc?.querySelector('[data-worka-history-current] [data-conversation-session]')?.dataset.conversationSession;
      });
      assert.equal(source, ids[i % 2], 'The pan changed the source session before the click');
      results.push({ block, material, ...await sampleSession(ids[(i + 1) % 2], file) });
    }
    await writeFile(join(output, 'results.json'), JSON.stringify({ action, metadata, ids, results }, null, 2));
  }
  for (const material of ['cached', 'native']) {
    const selected = results.filter(r => r.material === material);
    for (const metric of ['presented', 'submitted', 'eglSwaps']) {
      const series = selected.map(r => r[metric]);
      const trialGaps = series.map(t => t.slice(1).map((v, i) => v - t[i])).filter(gaps => gaps.length);
      const gaps = trialGaps.flat();
      const unit = action === 'pan' ? 'pans' : 'switches';
      console.log(material, metric, { [unit]: selected.length, [unit + 'WithTwoFrames']: trialGaps.length,
        firstFrame: distribution(series.flatMap(t => t.slice(0, 1))), gaps: distribution(gaps),
        medianWorstMs: distribution(trialGaps.map(values => Math.max(...values)))?.medianMs ?? null,
        gapsOver9_5msPct: gaps.length ? Number((100 * gaps.filter(gap => gap > 9.5).length / gaps.length).toFixed(1)) : null });
    }
  }
}
try {
  await cdp.send('Page.enable');
  const metadata = await page.evaluate(async () => {
    if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) throw Error('Profile a foreground window with motion enabled');
    const times = [];
    for (let i = 0; i < 36; i++) times.push(await new Promise(resolve => requestAnimationFrame(resolve)));
    return { userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight, devicePixelRatio], raf: times.slice(1).map((t, i) => t - times[i]) };
  });
  const { gpu } = await tracing.send('SystemInfo.getInfo');
  metadata.renderer = gpu.auxAttributes?.glRenderer ?? gpu.devices?.[0]?.deviceString;
  console.log('Display calibration (rAF only)', distribution(metadata.raf));
  if (action === 'note') {
    const { profileNote } = await import('./profile-canvas-note.mjs');
    await writeFile(join(output, 'environment.json'), JSON.stringify(metadata, null, 2));
    await profileNote({ page, output, count, noteId, traceFrames });
  } else await profileMaterials(metadata);
} finally {
  await cdp.detach(); await tracing.detach();
  // Drop the temporary worker override if a native block failed.
  await page.reload().catch(() => {});
  await browser.close();
}
