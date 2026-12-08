import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as nodeModule from 'node:module';
import { parse } from 'acorn';

// Exercise the real main-process functions without booting Electron or touching
// a profile. Parse declarations instead of maintaining a second implementation.
const path = new URL('../src/main.ts', import.meta.url);
const stripTypeScript = nodeModule.stripTypeScriptTypes
  ? source => nodeModule.stripTypeScriptTypes(source, { mode: 'transform' })
  : source => new Bun.Transpiler({ loader: 'ts', target: 'node' }).transformSync(source);
const transformed = stripTypeScript(readFileSync(path, 'utf8'));
const source = parse(transformed, { ecmaVersion: 'latest', sourceType: 'module' });
const names = ['quit', 'changeAgent', 'recover', 'updateMenus'];
const declarations = source.body.filter(node => node.type === 'FunctionDeclaration' && names.includes(node.id?.name));
assert.equal(declarations.length, names.length);
const state = source.body.filter(node => node.type === 'VariableDeclaration'
  && node.declarations.some(item => item.id.type === 'Identifier' && ['quitting', 'agentBusy'].includes(item.id.name)));
assert.equal(state.length, 2);
const code = [...state, ...declarations].map(node => transformed.slice(node.start, node.end)).join('\n');
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
function harness(overrides = {}) {
  const events = [];
  let applicationMenu;
  const ports = {
    ui: value => value,
    process: { platform: 'darwin' },
    Menu: { buildFromTemplate: value => value, setApplicationMenu: value => { applicationMenu = value; } },
    log: value => events.push(['log', value]),
    show: () => events.push(['show']),
    loading: () => events.push(['loading']),
    tail: '',
    startupNotice: undefined,
    shell: { openPath: async () => {} },
    logPath: '',
    window: { webContents: { send() {} } },
    agents: {
      spec: async () => ({ kind: 'plugin' }),
      prepareInstall: async () => events.push(['prepare']),
      install: async () => events.push(['install']),
      remove: async () => events.push(['remove']),
      prune: async () => events.push(['prune']),
    },
    confirmActive: async () => { events.push(['confirm']); return true; },
    stopHost: async () => { events.push(['stop']); return true; },
    startHost: async () => events.push(['start']),
    maintenance: { recover: async () => false, complete: async () => {}, appCandidate: async () => false },
    appUpdates: { failed: async () => {} },
    tray: { destroy: () => events.push(['tray-destroy']), setContextMenu() {} },
    app: { quit: () => events.push(['quit']) },
    dialog: { showMessageBox: async () => { events.push(['dialog']); return { response: 2 }; } },
  };
  const context = { ...ports, ...overrides, agents: { ...ports.agents, ...overrides.agents } };
  const api = runInNewContext(`${code}\n({ quit, changeAgent, recover, updateMenus,
    state: () => ({ quitting, recovering, maintaining, transitioning, agentBusy: !!agentBusy }),
    maintain: value => { maintaining = value; }
  });`, context);
  return { ...api, events, restart: () => {
    api.updateMenus();
    applicationMenu[0].submenu.find(item => item.label === '重启工作台').click();
  } };
}
const count = (h, name) => h.events.filter(event => event[0] === name).length;

for (const step of ['prepareInstall', 'install', 'remove']) {
  test(`quit waits for a plugin ${step} and its host restart`, async () => {
    const gate = deferred(), entered = deferred();
    const h = harness({ agents: { [step]: async () => { entered.resolve(); await gate.promise; } } });
    const changing = h.changeAgent('fixture-private', step === 'remove' ? 'remove' : 'install');
    await entered.promise;
    const stopsBeforeQuit = count(h, 'stop');
    const quitting = h.quit();
    await turn();
    assert.equal(count(h, 'quit'), 0, 'must not quit while the package/profile is being mutated');
    assert.equal(count(h, 'stop'), stopsBeforeQuit, 'must not concurrently stop the host');
    assert.equal(h.state().transitioning, true, 'queued quit rejects new transitions');
    await assert.rejects(h.changeAgent('another', 'install'), /维护/);
    gate.resolve();
    await changing; await quitting;
    assert.equal(count(h, 'quit'), 1);
    const actions = h.events.map(event => event[0]);
    assert.ok(actions.indexOf('start') < actions.lastIndexOf('stop'));
    assert.ok(actions.lastIndexOf('stop') < actions.indexOf('quit'));
    assert.equal(h.state().agentBusy, false);
    assert.equal(h.state().transitioning, false);
  });
}

test('quit also waits for a public binary download', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { spec: async () => ({ kind: 'binary' }), install: async () => { entered.resolve(); await gate.promise; } } });
  const changing = h.changeAgent('fixture-public', 'install'); await entered.promise;
  const quitting = h.quit(); await turn();
  assert.equal(count(h, 'quit'), 0); assert.equal(count(h, 'stop'), 0);
  gate.resolve(); await changing; await quitting;
  assert.equal(count(h, 'prune'), 1); assert.equal(count(h, 'quit'), 1);
});

test('repeated quit requests share one pending transition', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { install: async () => { entered.resolve(); await gate.promise; } } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  const first = h.quit(); await h.quit(); await h.quit();
  gate.resolve(); await changing; await first;
  assert.equal(count(h, 'quit'), 1); assert.equal(count(h, 'tray-destroy'), 1);
});

test('failed plugin mutation restores the host before a queued quit', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { install: async () => { entered.resolve(); await gate.promise; throw new Error('fixture install failed'); } } });
  const changing = h.changeAgent('fixture', 'install');
  const failed = assert.rejects(changing, /fixture install failed/);
  await entered.promise; const quitting = h.quit(); gate.resolve();
  await failed; await quitting;
  const actions = h.events.map(event => event[0]);
  assert.ok(actions.indexOf('start') < actions.indexOf('quit'));
  assert.equal(count(h, 'quit'), 1); assert.equal(h.state().agentBusy, false);
});

test('failed preparation releases the wait without a spurious restart', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { prepareInstall: async () => { entered.resolve(); await gate.promise; throw new Error('fixture preparation failed'); } } });
  const failed = assert.rejects(h.changeAgent('fixture', 'install'), /fixture preparation failed/);
  await entered.promise; const quitting = h.quit(); gate.resolve();
  await failed; await quitting;
  assert.equal(count(h, 'start'), 0); assert.equal(count(h, 'quit'), 1);
});

test('user can cancel quit after the in-flight change settles', async () => {
  const gate = deferred(), entered = deferred(); let checks = 0;
  const h = harness({ confirmActive: async () => ++checks === 1,
    agents: { install: async () => { entered.resolve(); await gate.promise; } } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  const quitting = h.quit(); gate.resolve(); await changing; await quitting;
  assert.equal(checks, 2); assert.equal(count(h, 'quit'), 0);
  assert.equal(h.state().quitting, false); assert.equal(h.state().transitioning, false);
});

test('cancelling the plugin change also releases the queued quit', async () => {
  const gate = deferred(), entered = deferred(); let checks = 0;
  const h = harness({ confirmActive: async () => {
    if (++checks === 1) { entered.resolve(); await gate.promise; return false; }
    return true;
  } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  const quitting = h.quit(); gate.resolve();
  const changed = await changing; await quitting;
  assert.equal(changed.changed, false); assert.equal(count(h, 'install'), 0);
  assert.equal(count(h, 'quit'), 1);
});

test('a late recovery must not race an already requested quit', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { install: async () => { entered.resolve(); await gate.promise; } } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  const quitting = h.quit(); await h.recover('fixture recovery');
  assert.equal(count(h, 'dialog'), 0);
  gate.resolve(); await changing; await quitting;
  assert.equal(count(h, 'quit'), 1);
});

test('idle quit still stops the host once and repeated quits do nothing', async () => {
  const h = harness(); await h.quit(); await h.quit();
  assert.equal(count(h, 'stop'), 1); assert.equal(count(h, 'quit'), 1);
});

test('a host-stop failure keeps the shell alive and permits retry', async () => {
  let attempts = 0;
  const h = harness({ stopHost: async () => { if (++attempts === 1) throw new Error('fixture stop failure'); return true; } });
  await h.quit(); assert.equal(count(h, 'quit'), 0); assert.equal(count(h, 'dialog'), 1);
  assert.equal(h.state().transitioning, false); assert.equal(h.state().quitting, false);
  await h.quit(); assert.equal(count(h, 'quit'), 1);
});

test('quit does not interrupt an App update already owning maintenance', async () => {
  const h = harness(); h.maintain(true); await h.quit();
  assert.equal(count(h, 'quit'), 0); assert.equal(count(h, 'stop'), 0);
});


test('quit waits for the plugin-owned host restart to finish', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ startHost: async () => { entered.resolve(); await gate.promise; } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  const quitting = h.quit(); await turn();
  assert.equal(count(h, 'stop'), 1); assert.equal(count(h, 'quit'), 0);
  gate.resolve(); await changing; await quitting;
  assert.equal(count(h, 'stop'), 2); assert.equal(count(h, 'quit'), 1);
});

test('the real Restart menu cannot race an in-flight plugin change', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness({ agents: { install: async () => { entered.resolve(); await gate.promise; } } });
  const changing = h.changeAgent('fixture', 'install'); await entered.promise;
  h.restart(); await turn();
  assert.equal(count(h, 'stop'), 1); assert.equal(count(h, 'start'), 0);
  gate.resolve(); await changing;
  assert.equal(count(h, 'stop'), 1); assert.equal(count(h, 'start'), 1);
});

test('a new plugin operation cannot overtake an already requested quit', async () => {
  const h = harness(); const quitting = h.quit();
  await assert.rejects(h.changeAgent('fixture', 'install'), /维护/);
  await quitting; assert.equal(count(h, 'install'), 0); assert.equal(count(h, 'quit'), 1);
});
