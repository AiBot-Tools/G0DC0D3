import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { createSubagentSession, driveSubagentSession } from '../src/subagents.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { READ_ONLY_TOOLS } from '../src/broker.mjs';
import { agentSampling } from '../src/provider-sampling.mjs';
import { ToolLoop, toolSignature } from '../src/tool-loop.mjs';

const final = { type: 'message', finish: 'done', text: 'The report is ready.' };
const read = id => ({ id, name: 'repo.read', args: { path: 'notes.txt', offset: 0 } });
const write = id => ({ id, name: 'repo.write', args: { path: 'notes.txt', content: 'edited' } });
const batch = (...calls) => ({ type: 'tool', calls });
const scripted = (...responses) => ({ id: 'test-loop', async turn() { return responses.shift() || final; } });

async function fixture(t, provider) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-tool-loop-')));
  const workspace = path.join(dir, 'project');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'notes.txt'), 'original');
  const rt = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false });
  t.after(async () => { await rt.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  if (provider.id.startsWith('venice-catalog:')) rt.catalog = { list: async () => ({}), get: () => provider };
  const task = await rt.createTask({ objective: 'Inspect the notes and summarize.', workspace, workspaceKind: 'conversation',
    providers: [provider.id], permissionRules: [{ tool: 'repo.write', pattern: '*', action: 'allow' }],
    policy: { mode: 'adaptive', maxCalls: 12, maxAttempts: 2, learning: false } });
  const reads = t.mock.method(rt.broker, '_runReadOnly');
  const result = id => rt.store.getOperation(`${task.id}:${id}`)?.result;
  return { rt, task, workspace, reads, result };
}

test('canonical signatures ignore JSON formatting but preserve arrays, string spaces and tool names', () => {
  const sig = (json, name = 'sample') => toolSignature({ name, args: JSON.parse(json) });
  const key = sig('{"args":[2,1],"a":{"k":1,"x":"a b"}}');
  assert.equal(key, sig(' { "a": {"x":"a b", "k":1}, "args": [2, 1] } '));
  assert.notEqual(key, sig('{"args":[1,2],"a":{"k":1,"x":"a b"}}'));
  assert.notEqual(key, sig('{"args":[2,1],"a":{"k":1,"x":"ab"}}'));
  assert.notEqual(key, sig('{"args":[2,1],"a":{"k":1,"x":"a b"}}', 'other'));
});

test('parallel batch executes each distinct call once and pairs duplicate IDs with concise pointers', async t => {
  const other = { id: 'b', name: 'repo.list', args: {} };
  const same = { ...read('c'), args: { offset: 0, path: 'notes.txt' } };
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('a'), other, same, read('d'))));
  const parallel = t.mock.method(rt.broker, 'executeReadBatch');
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(parallel.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('a').content, 'original');
  for (const id of ['c', 'd']) {
    assert.equal(result(id).code, 'DEDUPED_IN_BATCH');
    assert.equal(result(id).firstCallId, 'a');
    assert.ok(!('content' in result(id)));
  }
  assert.equal(rt.getOperations(task.id).length, 4);
});

for (const mode of ['native', 'catalog', 'catalog-stream']) {
  const catalog = mode !== 'native';
  test(`${mode} HTTP chat soft repeat uses prior output, hard repeat forces text with evidence`, async t => {
    const model = 'obliteratus-kimi-k3-1-pro';
    const base = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model,
      defaultParameters: { temperature: 0, frequency_penalty: 0.5 } });
    const provider = catalog ? base.catalogChoice({ id: 'venice-catalog:fixture', label: 'Fixture', model, limit: 5000, supportsFunctionCalling: true }) : base;
    t.after(() => base.close());
    const { rt, task, result, reads } = await fixture(t, provider);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      requests.push(JSON.parse(options.body));
      const n = requests.length;
      const args = n === 2 ? '{ "offset":0, "path": "notes.txt" }' : '{"path":"notes.txt","offset":0}';
      const tool_calls = [{ id: 'read-' + n, type: 'function', function: { name: 'repo__read', arguments: args } }];
      if (mode === 'catalog-stream') {
        const delta = n <= 3 ? { tool_calls } : { content: final.text };
        const frame = { choices: [{ delta, finish_reason: n <= 3 ? 'tool_calls' : 'stop' }] };
        return new Response(`data: ${JSON.stringify(frame)}\n\ndata: {"choices":[],"usage":{"prompt_tokens":54321}}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ usage: { prompt_tokens: 54321 }, choices: [{
        message: n <= 3 ? { content: '', tool_calls } : { content: final.text }, finish_reason: n <= 3 ? 'tool_calls' : 'stop' }] });
    });
    const done = await rt.run(task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(requests.length, 4);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(result('read-2').code, 'REPEAT_DETECTED');
    assert.equal(result('read-2').priorOutput.content, 'original');
    assert.equal(result('read-3').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
    assert.ok(requests.slice(0, 3).every(r => r.tools?.length));
    assert.equal(requests[3].tools, undefined);
    assert.match(JSON.stringify(requests[2].messages), /REPEAT_DETECTED/);
    assert.match(JSON.stringify(requests[3].messages), /CIRCUIT_BREAKER_TRIGGERED/);
    assert.match(JSON.stringify(requests[3].messages), /original/);
    assert.ok(requests.every(r => r.temperature > 0 && r.frequency_penalty === 0));
    const warnings = rt.getEvents(task.id).filter(e => e.type === 'runtime.doom_loop');
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].data, { level: 'warn', code: 'CIRCUIT_BREAKER_TRIGGERED', model,
      tool: 'repo.read', contextTokens: 54321, estimated: false, repeatCount: 2 });
    assert.ok(!done.recentToolCalls.some(entry => entry.escape));
    await rt.submitMessage(task.id, 'Continue with a new request.', 'new-request');
    await rt.run(task.id);
    assert.ok(requests[4].tools.length, 'tools are enabled again on the next request');
  });
}

test('a write resets a previous warning and duplicate writes have no additional effects', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('a')), batch(read('b')),
    batch(write('edit'), write('dup'), read('fresh'))));
  const run = t.mock.method(rt.broker, 'execute');
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  assert.equal(result('dup').code, 'DEDUPED_IN_BATCH');
  assert.equal(run.mock.calls.filter(c => c.arguments[1].name === 'repo.write').length, 1);
  assert.equal(result('fresh').content, 'edited');
  assert.equal(rt.getEvents(task.id).some(e => e.type === 'runtime.doom_loop'), false);
});

test('read → edit → read in one response returns the updated file', async t => {
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('a'), write('edit'), read('b'))));
  await rt.run(task.id);
  assert.equal(result('a').content, 'original');
  assert.equal(result('b').content, 'edited');
  assert.equal(reads.mock.callCount(), 2);
});

test('shell invalidates observations and repeated mutations never execute twice', () => {
  const first = new ToolLoop(READ_ONLY_TOOLS, 1);
  const shell = { id: 'cmd', name: 'process.run', args: { command: 'node --version' } };
  assert.equal(first.take(read('a')), null);
  assert.equal(first.take(shell), null);
  assert.equal(first.take(read('b')), null);
  const next = new ToolLoop(READ_ONLY_TOOLS, 2, [...first.recent.values()]);
  assert.equal(next.take({ ...shell, id: 'cmd2' }, () => ({ ok: true })).code, 'REPEAT_DETECTED');
  assert.equal(next.take(read('c'), () => ({})).code, 'REPEAT_DETECTED');
  assert.equal(new ToolLoop(READ_ONLY_TOOLS, 12, [...next.recent.values()]).take(read('new')), null);
});

test('alternating repeats stop trailing edits and reject tool requests during synthesis', async t => {
  const other = { name: 'repo.list', args: {} };
  const { rt, task, result, workspace } = await fixture(t, scripted(batch(read('a')), batch({ ...other, id: 'list' }),
    batch(read('b')), batch({ ...other, id: 'list2' }), batch(read('c'), write('tail')), batch(write('escape'))));
  rt.store.updateTask(task.id, state => ({ ...state, policy: { ...state.policy, mode: 'ask' } }));
  const done = await rt.run(task.id);
  assert.equal(result('c').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.equal(result('tail').error.code, 'SKIPPED_AFTER_ABORT');
  assert.equal(result('escape').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
  assert.equal(done.status, 'waiting_input');
  assert.equal(await fs.readFile(path.join(workspace, 'notes.txt'), 'utf8'), 'original');
});

test('specialist worker shares duplicate policy and requests a text-only synthesis before its budget runs out', async t => {
  const contexts = [];
  const provider = { id: 'worker', async turn(ctx) {
    contexts.push(ctx);
    const n = contexts.length;
    return n === 1 ? batch(read('first'), read('duplicate')) : n <= 3 ? batch(read('call-' + n)) : final;
  } };
  const { rt, task, reads } = await fixture(t, provider);
  const session = await createSubagentSession({ runtime: rt, parentTask: task, role: 'explore', prompt: 'Inspect notes', mode: 'read_only', workerId: 'worker1' });
  const done = await driveSubagentSession(session, { runtime: rt, parentTask: task, maxTurns: 6 });
  assert.equal(done.ok, true);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(contexts.length, 4);
  assert.equal(contexts[3].toolChoice, 'none');
  assert.deepEqual(contexts[3].tools, []);
  assert.deepEqual(session.history.filter(ev => ev.type === 'tool.completed').map(e => e.data.result.code || e.data.result.error?.code),
    [undefined, 'DEDUPED_IN_BATCH', 'REPEAT_DETECTED', 'CIRCUIT_BREAKER_TRIGGERED']);
});

test('loop sampling corrects unsafe defaults, respects explicit task overrides and locked models', () => {
  const p = { protocol: 'openai-chat', model: 'test' };
  const bad = { temperature: 0, frequency_penalty: 0.4 };
  assert.deepEqual(agentSampling(p, bad, {}, true), { temperature: 0.6, frequency_penalty: 0 });
  assert.deepEqual(agentSampling(p, bad, bad, true), bad);
  assert.deepEqual(agentSampling({ ...p, model: 'gpt-5' }, {}, {}, true), {});
  assert.deepEqual(agentSampling(p, {}, {}, false), {});
});

for (const protocol of ['anthropic', 'openai-responses']) {
  test(`${protocol} omits tools during synthesis and still includes prior results`, async t => {
    const provider = new HttpProvider({ id: 'fixture', baseUrl: 'https://fixture.example/v1', model: 'fixture', protocol });
    t.after(() => provider.close());
    const { rt, task, reads } = await fixture(t, provider);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_, options) => {
      requests.push(JSON.parse(options.body));
      const n = requests.length;
      const { id, args } = read('call-' + n);
      const name = 'repo__read';
      const usage = { input_tokens: 45000 };
      if (protocol === 'anthropic') return Response.json({ usage, stop_reason: n <= 3 ? 'tool_use' : 'end_turn',
        content: n <= 3 ? [{ type: 'tool_use', id, name, input: args }] : [{ type: 'text', text: final.text }] });
      return Response.json({ usage, status: 'completed', output: n <= 3
        ? [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: final.text }] }] });
    });
    const done = await rt.run(task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done.blocker));
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].tools, undefined);
    assert.match(JSON.stringify(requests[3]), /CIRCUIT_BREAKER_TRIGGERED/);
    assert.match(JSON.stringify(requests[3]), /original/);
    assert.equal(rt.getEvents(task.id).find(e => e.type === 'runtime.doom_loop').data.contextTokens, 45000);
  });
}

test('a read on the next model turn sees an intervening edit even after a warning', async t => {
  const { rt, task, result, reads } = await fixture(t, scripted(batch(read('one')), batch(read('two')),
    batch(write('update')), batch(read('after'))));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('two').code, 'REPEAT_DETECTED');
  assert.equal(result('after').content, 'edited');
});

test('a pair of repeated parallel reads counts once per turn, even when the first result is large', async t => {
  const { rt, task, reads, result, workspace } = await fixture(t, scripted(batch(read('a'), read('b')),
    batch(read('c'), read('d')), batch(read('e'))));
  await fs.writeFile(path.join(workspace,'notes.txt'), 'x'.repeat(6000));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('b').code, 'DEDUPED_IN_BATCH');
  assert.equal(result('c').code, 'REPEAT_DETECTED');
  assert.ok(result('c').priorOutput.truncated);
  assert.equal(result('d').firstCallId, 'c');
  assert.equal(result('e').error.code, 'CIRCUIT_BREAKER_TRIGGERED');
});

test('a full 32-call burst keeps one result per ID and one execution per signature', async t => {
  const calls = Array.from({ length: 32 }, (_, i) => ({ ...read('r' + i), args: { path: 'notes.txt', offset: i % 4 } }));
  const { rt, task, result, reads } = await fixture(t, scripted(batch(...calls)));
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 4);
  assert.equal(rt.getOperations(task.id).length, 32);
  for (let i = 4; i < 32; i++) assert.equal(result('r' + i).firstCallId, 'r' + (i % 4));
  assert.equal(rt.getTask(task.id).recentToolCalls.length, 4);
});

test('a provider recycling a read ID across an edit still gets a fresh observation', async t => {
  const { rt, task, reads } = await fixture(t, scripted(batch(read('call_0')), batch(write('edit')), batch(read('call_0'))));
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  const observed = rt.getEvents(task.id).filter(e => e.type === 'tool.completed' && e.data.name === 'repo.read');
  assert.deepEqual(observed.map(e => e.data.result.content), ['original', 'edited']);
});

test('resuming after an external edit invalidates cached reads', async t => {
  const { rt, task, reads, result, workspace } = await fixture(t, scripted(batch(read('before')), batch(read('after'))));
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 1 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  await fs.writeFile(path.join(workspace, 'notes.txt'), 'updated while paused');
  rt.resume(task.id, { maxCalls: 4 });
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(result('after').content, 'updated while paused');
});

test('an interrupted escape survives a budget checkpoint and restart without spending extra calls', async t => {
  const provider = scripted(batch(read('one')), batch(read('two')), batch(read('three')));
  const { rt, task, workspace } = await fixture(t, provider);
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 3 } }));
  const paused = await rt.run(task.id);
  assert.equal(paused.status, 'paused_budget');
  assert.equal(paused.calls, 3);
  await rt.close();
  const restored = new Runtime({ dataDir: path.join(path.dirname(workspace), 'state'),
    providers: new Map([[provider.id, provider]]), startScheduler: false });
  try {
    const turn = t.mock.method(provider, 'turn');
    restored.resume(task.id, { maxCalls: 5 });
    assert.equal((await restored.run(task.id)).status, 'completed');
    assert.equal(turn.mock.callCount(), 1);
    assert.deepEqual(turn.mock.calls[0].arguments[0].tools, []);
    assert.equal(restored.getEvents(task.id).filter(e => e.type === 'runtime.doom_loop').length, 1);
  } finally { await restored.close(); }
});

test('revoking read permission before a repeat never returns cached content', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('before')), batch(read('denied'))));
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 1 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  rt.store.updateTask(task.id, s => ({ ...s, permissionRules: [{ tool: 'repo.read', action: 'deny' }] }));
  rt.resume(task.id, { maxCalls: 4 });
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('denied').error.code, 'PERMISSION_DENIED');
  assert.doesNotMatch(JSON.stringify(result('denied')), /original|priorOutput/);
});

test('the repeat guard never treats a failed read as successful or includes arguments in warnings', async t => {
  const missing = id => ({ id, name: 'repo.read', args: { path: 'missing-fixture.txt' } });
  const { rt, task, reads, result } = await fixture(t, scripted(batch(missing('a')), batch(missing('b')), batch(missing('c'))));
  await rt.run(task.id);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  assert.equal(result('b').ok, false);
  assert.equal(result('b').priorOutput.error.code, 'ENOENT');
  const warning = rt.getEvents(task.id).find(e => e.type === 'runtime.doom_loop').data;
  assert.doesNotMatch(JSON.stringify(warning), /missing-fixture|args|priorOutput/);
  assert.ok(warning.estimated && warning.contextTokens > 0);
});

test('new owner input resets the warning even when the next request uses identical arguments', async t => {
  const { rt, task, reads, result } = await fixture(t, scripted(batch(read('a')), batch(read('b')), final, batch(read('c'))));
  await rt.run(task.id);
  assert.equal(result('b').code, 'REPEAT_DETECTED');
  await rt.submitMessage(task.id, 'Check the notes again.', 'check-again');
  const done = await rt.run(task.id);
  assert.equal(done.status, 'waiting_input');
  assert.equal(done.blocker.code, 'UNREGISTERED_ACCEPTANCE');
  assert.equal(result('c').content, 'original');
  assert.equal(reads.mock.callCount(), 2);
});

test('context pressure compaction preserves the pending text-only turn', async t => {
  const provider = scripted(batch(read('a')), batch(read('b')), batch(read('c')));
  const { rt, task, reads } = await fixture(t, provider);
  rt.store.updateTask(task.id, s => ({ ...s, policy: { ...s.policy, maxCalls: 3 } }));
  assert.equal((await rt.run(task.id)).status, 'paused_budget');
  await rt._compactHybrid(task.id, rt.getTask(task.id), await rt.snapshotTask(task.id), 'context_pressure', { allowSemantic: false });
  const turn = t.mock.method(provider, 'turn');
  rt.resume(task.id, { maxCalls: 5 });
  assert.equal((await rt.run(task.id)).status, 'completed');
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(turn.mock.calls[0].arguments[0].toolChoice, 'none');
});
