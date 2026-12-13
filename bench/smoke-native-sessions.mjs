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
  const active = `document.querySelector('#na-chats [aria-pressed=true]')`;
  const selectedId = () => ev(active + '.dataset.id');
  const switchTo = async id => {
    await ev(`(() => {document.querySelector('#na-chats [data-id="${id}"]').click();return true;})()`);
    await waitFor(active + '.dataset.id === ' + JSON.stringify(id) + " && !document.querySelector('#na-form').hidden");
  };
  const delegate = async id => {
    await click('na-handoff');
    await fill('target', id);
    await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-source').hidden`);
    assert.equal(await ev(`document.querySelector('#na-confirm').checked`), false);
  };
  const submit = async text => {
    if (text) await fill('prompt', text);
    await click('na-confirm');
    await click('na-send');
  };
  const start = async (provider, text) => {
    await click('na-new');
    await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
    await fill('app', provider);
    await submit(text);
    await waitFor(`!document.querySelector('#na-form').hidden && document.querySelector('#na-log').textContent.includes('${text}')`);
    return selectedId();
  };
  const original = await selectedId();
  for (const [provider, label] of [['claude-code','Claude'], ['antigravity-cli','Antigravity']]) {
    await delegate('new:' + provider);
    if (label === 'Claude') assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Codex reply · slow');
    await submit();
    await waitFor(`document.querySelector('#na-log').textContent.includes('${label} reply') && document.querySelector('#na-stop').hidden`);
  }
  for (const width of [320, 390, 768]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    assert.equal(await ev(`['#na-form','#conclave-view-apps','#na-log'].every(s => {
      const n = document.querySelector(s);
      return n.clientWidth > 0 && n.scrollWidth <= n.clientWidth+1 && n.getBoundingClientRect().right <= innerWidth+1;
    })`), true, 'Apps fits at ' + width);
    if (width === 390) await capture('apps-phone');
  }
  await switchTo(original);
  await click('na-sync');
  await waitFor(`document.querySelector('#na-log').textContent.includes('History from selected thread')`);
  await click('na-new');
  await waitFor(`!document.querySelector('#na-form').hidden && !document.querySelector('#na-app-label').hidden`);
  await fill('app', 'codex-cli');
  await fill('review', 'claude-code');
  await fill('prompt', 'Check the new dashboard');
  await click('na-confirm');
  await click('na-send');
  await waitFor(`!document.querySelector('#na-pair').hidden && document.querySelector('#na-stop').hidden`);
  await click('na-pair');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Proposed answer')`);
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1024, deviceScaleFactor: 1, mobile: false });
  const writer = await start('codex-cli', 'steer me');
  await waitFor(`document.querySelector('#na-send').textContent === 'Steer now'`);
  await fill('prompt', 'Draft for Codex');
  const critic = await start('claude-code', 'hold');
  await waitFor(`document.querySelector('#na-send').textContent === 'Queue next'`);
  await submit('Check this later');
  await waitFor(`!document.querySelector('#na-unqueue').hidden`);
  await click('na-unqueue');
  await waitFor(`document.querySelector('#na-unqueue').hidden`);
  const assistant = await start('antigravity-cli', 'hold');
  await waitFor(`document.querySelector('#na-count').textContent === '3 running' && document.querySelector('#na-log').textContent.includes('view_file')`);
  await capture('apps-live');
  await switchTo(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'Draft for Codex');
  await switchTo(original);
  await delegate(writer);
  assert.equal(await ev(`document.querySelector('#na-prompt').value`), 'History from selected thread');
  await submit('Scope to onboarding');
  await waitFor(`document.querySelector('#na-log').textContent.includes('Steered · Scope to onboarding') && document.querySelector('#na-count').textContent === '2 running'`);
  await switchTo(critic);
  await click('na-stop');
  await waitFor(`document.querySelector('#na-count').textContent === '1 running'`);
  await switchTo(assistant);
  assert.equal(await ev(`document.querySelector('#na-stop').hidden`), false);
  await click('na-stop');
  await waitFor(`document.querySelector('#na-count').textContent === 'App chats'`);
  assert.deepEqual(await ev('appErrors'), []);
  console.log('PASS · project brief, consent, Codex thread, tools, handoffs, three apps, history refresh, responsive layout, parallel turns, draft isolation, live delegation, steering, queue cancellation and independent stop.');
} finally {
  await pool.closeAll();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
