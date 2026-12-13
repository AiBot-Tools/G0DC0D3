// No vendor accounts or real chat stores. Exercise all three CLI protocols in Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../src/server.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { fakeApps } from '../test/helpers/native-cli-fixture.mjs';

const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'g0d-apps-browser-')));
const providers = await fakeApps(dir);
const binary = providers.get('codex-cli').binary;
const missing = path.join(dir, 'no-cli');
const cliDiscovery = { home: dir, environment: { HOME: dir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  G0D_CODEX_BINARY: binary, G0D_CLAUDE_BINARY: binary, G0D_ANTIGRAVITY_BINARY: binary,
  G0D_GEMINI_BINARY: missing, G0D_GROK_BINARY: missing, G0D_COPILOT_BINARY: missing } };
const app = await createApp({ dataDir: path.join(dir, 'state'), auth: false, providers, cliDiscovery, startScheduler: false });
const pool = new BrowserPool();
const sid = 'app-smoke';
const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `(async () => JSON.stringify(await (${expression})))()` })).result);
const waitFor = async expression => {
  for (let i = 0; i < 80; i++) {
    if (await ev(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(expression + ' ' + JSON.stringify(await ev(`[document.querySelector('#conclave-view-apps')?.innerText,window.appErrors]`)));
};
const click = id => pool.act(sid, { action: 'click', selector: '#' + id, waitMs: 60 });
const fill = (id, value) => ev(`(() => {
  const el = document.getElementById('na-${id}');
  el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input'));
  return true;
})()`);
try {
  const workspace = path.join(dir, 'example');
  await fs.mkdir(workspace);
  const task = await app.runtime.createTask({ workspace, objective: 'Review the new dashboard', providers: ['codex-cli'], execution: { enabled: true } });
  const url = await app.listen(0);
  await pool.open(sid, { url, viewport: { width: 1440, height: 1024 }, waitMs: 650 });
  const browser = pool.sessions.get(sid);
  const capture = async name => {
    if (!process.env.CONCLAVE_SCREENSHOT_DIR) return;
    await fs.mkdir(process.env.CONCLAVE_SCREENSHOT_DIR, { recursive: true });
    await browser.captureScreenshot();
    await fs.writeFile(path.join(process.env.CONCLAVE_SCREENSHOT_DIR, name + '.png'), pool.getLatestScreenshot(sid).buffer);
  };
  await ev(`(async () => {
    window.appErrors = [];
    addEventListener('unhandledrejection', e => appErrors.push(String(e.reason)));
    addEventListener('error', e => appErrors.push(e.message));
    document.addEventListener('securitypolicyviolation', e => appErrors.push(e.violatedDirective));
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    await selectTask('${task.id}');
    G0DConclave.open({ lens: 'apps' });
    return true;
  })()`);
  await waitFor(`document.querySelector('#na-app')?.options.length === 3`);
  await click('na-mission');
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), task.objective);
  assert.equal(await ev(`document.querySelector('#na-send').disabled`), true);
  await fill('prompt', 'slow');
  await click('na-confirm');
  await click('na-send');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Command')`);
  assert.match(await ev(`document.querySelector('#na-open').href`), /^codex:\/\/threads\/[0-9a-f-]{36}$/);
  await waitFor(`document.querySelector('#na-log').textContent.includes('Codex reply')`);
  await capture('apps-desktop');
  await click('na-handoff');
  await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Codex reply · slow');
  for (const [provider, label] of [['claude-code','Claude'], ['antigravity-cli','Antigravity']]) {
    await fill('app', provider);
    await click('na-confirm');
    await click('na-send');
    await waitFor(`document.querySelector('#na-log').textContent.includes('${label} reply')`);
    if (label === 'Claude') {
      await click('na-handoff');
      await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
    }
  }
  for (const width of [320, 390, 768]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    assert.equal(await ev(`['#na-form','#conclave-view-apps','#na-log'].every(s => {
      const n = document.querySelector(s);
      return n.clientWidth > 0 && n.scrollWidth <= n.clientWidth+1 && n.getBoundingClientRect().right <= innerWidth+1;
    })`), true, 'Apps fits at ' + width);
    if (width === 390) await capture('apps-phone');
  }
  await fill('session', await ev(`document.querySelector('#na-session').options[3].value`));
  await waitFor(`document.querySelector('#na-log').textContent.includes('Codex reply') && !document.querySelector('#na-open').hidden`);
  await click('na-sync');
  await waitFor(`document.querySelector('#na-log').textContent.includes('History from selected thread')`);
  await fill('session', '');
  await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
  await fill('app', 'codex-cli');
  await fill('review', 'claude-code');
  await fill('prompt', 'Check the new dashboard');
  await click('na-confirm');
  await click('na-send');
  await waitFor(`!document.querySelector('#na-pair').hidden && document.querySelector('#na-stop').hidden`);
  await click('na-pair');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Proposed answer')`);
  assert.deepEqual(await ev('appErrors'), []);
  console.log('PASS · project brief, consent, Codex thread, tools, handoffs, three apps, history refresh, responsive layout.');
} finally {
  await pool.closeAll();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
