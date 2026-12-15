import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserPool } from '../src/browser-env.mjs';
import { createApp } from '../src/server.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('Settings keeps import opt-in, opens folded search hits and fits desktop and compact windows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-nav-'));
  const app = await createApp({ dataDir: dir, providers: new Map(), auth: false, startScheduler: false,
    cliDiscovery: { home: dir, environment: { HOME: dir, PATH: '' } } });
  const pool = new BrowserPool();
  t.after(async () => {
    await pool.closeAll();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const url = await app.listen(0);
  for (const width of [1280, 390, 320]) {
    const id = 'settings-' + width;
    const evaluate = async expr => JSON.parse((await pool.evaluate(id, {
      expression: `(async () => JSON.stringify((await (${expr})) ?? null))()`,
    })).result);
    await pool.open(id, { url: url + '/', viewport: { width, height: 800 } });
    await waitFor(() => evaluate('Boolean(window.openSettings && !refreshing)'), 'settings loaded');
    await evaluate(`(() => {
      document.querySelectorAll('dialog[open]').forEach(d => d.close());
      const fetch = window.fetch;
      window.scans = 0;
      window.fetch = (url, opts) => {
        if (String(url).includes('/api/import/discover')) {
          window.scans++;
          return Promise.resolve(Response.json({ harnesses: [], sessions: [] }));
        }
        return fetch(url, opts);
      };
      return openSettings('general');
    })()`);
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('[data-settings-tab]'), t => t.dataset.settingsTab)"),
      ['general', 'models', 'autonomy', 'tools', 'memory', 'developer']);
    assert.equal(await evaluate("document.querySelector('#settings-section-picker').checkVisibility()"), width <= 390);
    for (const pane of ['general', 'models', 'autonomy', 'tools', 'developer', 'memory']) {
      await evaluate(`selectSettingsPane('${pane}')`);
      assert.equal(await evaluate(`document.querySelector('#settings-pane-${pane}').checkVisibility() &&
        document.querySelector('.settings-body').scrollWidth <= document.querySelector('.settings-body').clientWidth + 2`), true, width + ' / ' + pane);
    }
    await evaluate(`(() => {
      const input = document.querySelector('#settings-global-search');
      input.value = 'import history';
      input.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evaluate('window.scans'), 0);
    await evaluate("document.querySelector('.settings-search-hit').click()");
    await waitFor(() => evaluate("window.scans === 1 && document.querySelector('#import-heading').checkVisibility()"), 'import opened explicitly');
    await evaluate("document.querySelector('#settings-import-back').click()");
    assert.equal(await evaluate("document.querySelector('#settings-import-open').checkVisibility()"), true);
    await evaluate(`(() => {
      const input = document.querySelector('#settings-global-search');
      input.value = 'HyperTuner';
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    })()`);
    await waitFor(() => evaluate("document.querySelector('#hypertuner-card').checkVisibility()"), 'search expands tuning');
    await evaluate("openSettings('overseer')");
    assert.equal(await evaluate("document.querySelector('#overseer-backup-select').checkVisibility()"), true);
    await evaluate("openSettings('overwatch')");
    assert.equal(await evaluate("document.querySelector('#overwatch-panel').checkVisibility()"), true);
    assert.equal(await evaluate(`['#overseer-backup-select', '#overwatch-sweep-model', '[data-overwatch-mode="scheduled"]'].every(selector => {
      const el = document.querySelector(selector);
      return el && el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 2;
    })`), true, width + ' / supervision controls');
    await evaluate("openSettings('schedules')");
    await waitFor(() => evaluate("!document.querySelector('#settings-dialog').open && G0DLoops.isOpen()"), 'legacy schedules shortcut');
    await pool.closeAll();
  }
});
