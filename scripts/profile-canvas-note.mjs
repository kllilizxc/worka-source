// Exercise a named, visible note through the desktop's native pointer path.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function profileNote({ page, output, count, noteId, traceFrames }) {
  assert.ok(noteId, 'Supply the ID of a visible note with an iframe view');
  assert.equal(await page.locator('.note-detail-layer:not([hidden])').count(), 0, 'Close the current note before profiling');
  const id = await page.evaluate(value => CSS.escape(value), noteId);
  const shell = `.note-frontend-host[data-frontend-note-id="${id}"]`;
  const anchor = `.note-card-anchor[data-note-id="${id}"]`;
  const dialog = `.note-detail-layer:not([hidden]) dialog[open][data-comment-note-id="${id}"]`;
  const results = [];
  // Learn the actual button hit regions from the card the worker presented.
  // A blind click on a card control would measure a different interaction.
  const installed = await page.addInitScript(({ shell, noteId }) => {
    if (window !== top) return;
    let pending, release;
    const listen = event => {
      const frame = document.querySelector(shell)?.querySelector('iframe');
      if (!frame || event.source !== frame.contentWindow || event.data?.bridge !== 'dsh-workbench-iframe' || event.data.kind !== 'card-picture' || !Array.isArray(event.data.picture?.regions)) return;
      const { version, width, height, regions } = event.data.picture;
      pending = { version, width, height, regions };
      release ??= window.__WORKA_CANVAS_DESKTOP__?.onMessage(m => {
        if (m.kind === 'card-presented' && m.noteId === noteId && pending.version === m.version) window.__workaProfileCard = pending;
      });
    };
    window.addEventListener('message', listen, true);
    window.__workaStopCardProfile = () => {
      window.removeEventListener('message', listen, true); release?.();
      delete window.__workaProfileCard; delete window.__workaStopCardProfile;
    };
  }, { shell, noteId });

  async function openPoint() {
    try {
      await page.waitForFunction(() => !!window.__workaProfileCard, undefined, { timeout: 15000, polling: 50 });
    } catch (cause) {
      throw new Error(`No presented compact picture for "${noteId}". Use a visible note whose iframe has started successfully.`, { cause });
    }
    return page.locator(anchor).evaluate(el => {
      const bounds = el.getBoundingClientRect(), card = window.__workaProfileCard;
      const others = [...document.querySelectorAll('.note-card-anchor')].filter(n => n !== el).map(n => n.getBoundingClientRect());
      for (let y = Math.floor(Math.min(innerHeight, bounds.bottom)) - 6; y > Math.max(0, bounds.top) + 4; y -= 8) {
        for (let x = Math.floor(Math.min(innerWidth, bounds.right)) - 6; x > Math.max(0, bounds.left) + 4; x -= 8) {
          if (!document.elementFromPoint(x, y)?.matches('.desktop-picture-input,canvas.desktop-canvas,.canvas-board')) continue;
          if (others.some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) continue;
          const px = (x - bounds.left) * card.width / bounds.width, py = (y - bounds.top) * card.height / bounds.height;
          if (!card.regions.some(r => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height)) return { x, y };
        }
      }
      throw Error(`Expose a non-control part of note "${el.dataset.noteId}" on the desktop`);
    });
  }

  try {
    await page.reload();
    await page.locator('canvas.desktop-canvas[data-card-pictures]').waitFor();
    await page.locator(anchor).waitFor({ state: 'attached' });
    for (let trial = 0; trial <= count; trial++) {
      for (const action of ['open', 'close']) {
        const open = action === 'open', name = `note-${trial}-${action}`;
        let point;
        if (open) point = await openPoint();
        else {
          const button = page.locator(dialog).locator('button[data-note-return]:visible').last();
          const box = await button.boundingBox();
          assert.ok(box, 'The target detail must expose its close control');
          point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
          assert.ok(await button.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), point), 'Close control is covered');
        }
        await page.evaluate(({ name, point }) => {
          performance.clearMarks(name);
          window.addEventListener('pointerup', e => {
            if (e.isTrusted && Math.abs(e.clientX - point.x) <= 1 && Math.abs(e.clientY - point.y) <= 1) performance.mark(name);
          }, { capture: true, once: true });
        }, { name, point });
        let targetReadyObservedMs = null;
        const frames = await traceFrames(name + '.json.gz', async () => {
          await page.mouse.click(point.x, point.y);
          try {
            const ready = await page.waitForFunction(({ open, shell, dialog, name }) => {
              const host = document.querySelector(shell), modal = document.querySelector(dialog), start = performance.getEntriesByName(name)[0];
              if (!start || !host || host.inert || host.ariaHidden === 'true' || host.hasAttribute('data-picture-pinned')) return false;
              if (open) {
                const slot = modal?.querySelector('.note-content-slot:not([hidden])')?.getBoundingClientRect();
                const frame = host.querySelector('.note-frontend-live iframe');
                if (!slot || !frame || host.dataset.mode !== 'expanded' || host.dataset.contentReady !== 'expanded'
                  || document.elementFromPoint(slot.x + slot.width / 2, slot.y + slot.height / 2) !== frame) return false;
              } else if (modal || host.dataset.mode !== 'compact') return false;
              return performance.now() - start.startTime;
            }, { open, shell, dialog, name }, { polling: 25, timeout: 5000 });
            targetReadyObservedMs = await ready.jsonValue();
            await ready.dispose();
          } catch (error) { if (error.name !== 'TimeoutError') throw error; }
          if (targetReadyObservedMs !== null && targetReadyObservedMs < 325) await page.waitForTimeout(325 - targetReadyObservedMs);
        }, name, undefined, 300);
        results.push({ trial, phase: trial === 0 ? 'first-after-reload' : 'same-page-repeat', action, point, targetReadyObservedMs, ...frames });
        await writeFile(join(output, 'results.json'), JSON.stringify({ action: 'note', noteId, readinessPollingMs: 25, results }, null, 2));
        console.log(name, { presented: frames.presented.length, targetReadyObservedMs });
        assert.notEqual(targetReadyObservedMs, null, 'Target did not become usable within five seconds; see results.json');
      }
    }
  } finally {
    await installed.dispose();
    await page.evaluate(() => window.__workaStopCardProfile?.());
  }
}
