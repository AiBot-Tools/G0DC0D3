import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { fakeApps } from './helpers/native-cli-fixture.mjs';

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'g0d-apps-')));
  const dataDir = path.join(dir, 'state');
  const providers = await fakeApps(dir);
  const rt = new Runtime({ dataDir, providers, startScheduler: false, outboundSecrets: () => ['fixture-private-token'] });
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const workspace = path.join(dir, 'project');
  await fs.mkdir(workspace);
  const { id } = await rt.createTask({ workspace, providers: ['codex-cli'], objective: 'Private original objective', execution: { enabled: true } });
  const apps = rt.nativeSessions;
  const { project } = await apps.view(id);
  const act = (overrides = {}) => apps.action(id, { project: project.token, confirmed: true, action: 'start', providerId: 'codex-cli', prompt: 'fixture prompt', ...overrides });
  const settle = async row => {
    await apps.running.get(id)?.promise;
    const view = await apps.view(id, row.id);
    return { ...view, session: view.sessions.find(s => s.id === row.id) };
  };
  return { rt, id, apps, act, settle, dataDir, dir };
}

test('native apps pin the project and resume the identical CLI session without sharing transcripts', async t => {
  const { rt, id, act, settle, dataDir, dir } = await fixture(t);
  const owned = [];
  for (const providerId of ['codex-cli', 'claude-code', 'antigravity-cli']) {
    const row = await act({ providerId, prompt: '--flag fixture prompt fixture-private-token' });
    const first = await settle(row);
    assert.equal(first.session.status, 'done', first.session.error);
    assert.ok(first.session.nativeId);
    assert.equal(first.messages.filter(m => m.role === 'tool').length, 1);
    assert.match(first.messages.at(-1).text, /fixture prompt \[redacted secret\]/);
    assert.doesNotMatch(JSON.stringify(first), /unrelated user|private arguments|Private original|fixture-private-token/);
    const second = await settle(await act({ action: 'send', id: row.id, prompt: 'Continue' }));
    assert.equal(second.session.status, 'done', second.session.error);
    assert.equal(second.session.nativeId, first.session.nativeId);
    assert.equal(second.messages.length, 6);
    assert.match(second.messages.at(-1).text, /Continue/);
    owned.push(row);
  }
  assert.doesNotMatch(JSON.stringify(rt.store.getEvents(id)), /fixture prompt/);
  await rt.close();
  const reopened = new Runtime({ dataDir, providers: await fakeApps(dir), startScheduler: false });
  try {
    assert.equal((await reopened.nativeSessions.view(id, owned[0].id)).messages.length, 6);
    await reopened.nativeSessions.action(id, { action: 'forget', id: owned[0].id });
    assert.equal((await reopened.nativeSessions.view(id)).sessions.length, 2);
    await reopened.burnSession();
    assert.deepEqual((await reopened.nativeSessions.view(id)).sessions, []);
  } finally { await reopened.close(); }
});

test('link only a selected Codex ID from this project, never inject a turn into an imported session', async t => {
  const { act, settle } = await fixture(t);
  await assert.rejects(act({ action: 'link', link: 'codex://threads/new?prompt=foo' }));
  const other = await settle(await act({ action: 'link', link: 'ffffffff-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }));
  assert.equal(other.session.status, 'failed');
  assert.equal(other.session.nativeId, null);
  assert.deepEqual(other.messages, []);
  const linked = await settle(await act({ action: 'link', link: 'codex://threads/11111111-1111-1111-1111-111111111111' }));
  assert.equal(linked.session.status, 'done', linked.session.error);
  assert.deepEqual(linked.messages.map(m => m.role), ['user','assistant']);
  await assert.rejects(act({ action: 'send', id: linked.session.id }));
  const sync = await settle(await act({ action: 'refresh', id: linked.session.id }));
  assert.equal(sync.messages.length, 2);
});

test('consent, active-run locks, owner stop, policy changes, purge and burn prevent stale writes', async t => {
  const { rt, act, settle, id, apps } = await fixture(t);
  await assert.rejects(act({ confirmed: false }), { status: 403 });
  await assert.rejects(act({ project: 'other' }), { status: 409 });
  await assert.rejects(act({ providerId: '/bin/sh' }), { status: 403 });
  const first = await act({ prompt: 'hold' });
  await assert.rejects(act(), { status: 409 });
  await assert.rejects(act({ action: 'stop', id: 'other' }), { status: 409 });
  await act({ action: 'stop', id: first.id });
  assert.equal((await settle(first)).session.status, 'stopped');
  const second = await act({ prompt: 'hold' });
  rt.updatePrivacy({ localOnly: true });
  assert.equal((await settle(second)).session.status, 'stopped');
  await assert.rejects(act(), { status: 403 });
  assert.equal((await apps.view(id)).apps.length, 0);
  rt.updatePrivacy({ localOnly: false });
  await act({ prompt: 'hold' });
  await rt.burnSession();
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id), []);
  await act({ prompt: 'hold' });
  await rt.purgeTask(id);
  assert.equal(apps.running.size, 0);
  assert.deepEqual(apps.read(id), []);
});

test('an optional review is one authorized app-to-app hop with a separate conversation', async t => {
  const { act, settle, apps, id } = await fixture(t);
  await assert.rejects(act({ reviewerId: 'claude-code' }), { status: 403 });
  await assert.rejects(act({ reviewerId: 'codex-cli', shareReply: true }), { status: 403 });
  const first = await settle(await act({ reviewerId: 'claude-code', shareReply: true }));
  assert.equal(first.sessions.length, 2);
  const review = await apps.view(id, first.session.reviewId);
  assert.equal(review.sessions[0].reviewOf, first.session.id);
  assert.equal(review.sessions[0].status, 'done');
  assert.notEqual(review.sessions[0].nativeId, first.session.nativeId);
  assert.match(review.messages[0].text, /Proposed answer.*Codex reply/s);
  assert.doesNotMatch(review.messages[0].text, /Command|unrelated|private arguments|Private original/);
  const stopped = await act({ prompt: 'hold', reviewerId: 'claude-code', shareReply: true });
  await act({ action: 'stop', id: stopped.id });
  assert.equal(apps.read(id).length, 3);
});

test('quitting during a native turn preserves its confirmed ID and never replays the prompt on restart', async t => {
  const { act, rt, apps, id, dataDir, dir } = await fixture(t);
  const row = await act({ prompt: 'hold' });
  const deadline = Date.now() + 15000;
  while (!apps.running.get(id)?.session.nativeId && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 50));
  const nativeId = apps.running.get(id)?.session.nativeId;
  assert.ok(nativeId);
  await rt.close();
  const reopened = new Runtime({ dataDir, providers: await fakeApps(dir), startScheduler: false });
  try {
    const state = await reopened.nativeSessions.view(id, row.id);
    assert.equal(state.running, null);
    assert.equal(state.sessions[0].nativeId, nativeId);
    assert.equal(state.sessions[0].status, 'stopped');
  } finally { await reopened.close(); }
});
