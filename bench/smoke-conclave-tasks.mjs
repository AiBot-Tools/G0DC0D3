// Opt-in live-model smoke. Uses disposable workspaces and an already loaded model;
// never downloads/reloads models or calls a paid/cloud endpoint.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { HttpProvider } from '../src/providers-http.mjs';
import { isLoopbackUrl } from '../src/privacy.mjs';
import { CONCLAVE_WORKFLOWS } from '../src/conclave-workflows.mjs';

const baseUrl = process.env.CONCLAVE_MODEL_URL;
const model = process.env.CONCLAVE_MODEL;
const selectedCase = process.env.CONCLAVE_CASE || null;
if (!baseUrl || !isLoopbackUrl(baseUrl) || !model) throw new Error('Set CONCLAVE_MODEL_URL to a loopback OpenAI-compatible /v1 URL and CONCLAVE_MODEL to the already-loaded model.');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-conclave-tasks-'));
const reportPath = process.env.CONCLAVE_REPORT || path.join(dir, 'report.json');
const scenarios = [
  { id: 'invoice', file: 'invoice.json', contents: JSON.stringify({ lines: [{ quantity: 2, unitPrice: 7 }, { quantity: 3, unitPrice: 4 }], claimedTotal: 24 }),
    mission: 'Read invoice.json using repo.read. Audit the claimed total and propose the corrected total. Explain the arithmetic and give one reproducible verification check.',
    expected: [{ label: 'correct total 26', pattern: /\b26\b/ }, { label: 'identifies claimed 24', pattern: /\b24\b/ }] },
  { id: 'boundary', file: 'access.mjs', contents: 'export function canAccess(user, item) {\n  return user.role === "admin" || item.ownerId === user.id;\n}\n',
    mission: 'Read access.mjs using repo.read. Requirements: anonymous users must return false without throwing; admins may access any item; other users may access only items they own. Review the function, propose a correction as text, and name acceptance checks. Focus on the null-user bug.',
    expected: [{ label: 'null or anonymous guard', pattern: /null|anonymous|!user|user\?/i }, { label: 'ownership remains enforced', pattern: /owner|ownership/i }] },
  { id: 'setup-ux', file: 'setup.txt', contents: 'Current setup: the user enters a local server URL. When the connection fails, show "Search returned nothing". On any HTTP 200, mark the model Ready. No chat or tool call is attempted.\n',
    mission: 'Read setup.txt using repo.read. Requirements: distinguish an unreachable server from an empty model list; provide a retry action; only label a model Ready after a successful chat and tool round-trip. Review the current design and propose concise corrected behavior with acceptance checks.',
    expected: [{ label: 'retry action', pattern: /retry/i }, { label: 'tool verification', pattern: /tool/i }, { label: 'connection failure distinguished', pattern: /unreachable|connection|connectivity/i }] },
];
const provider = new HttpProvider({ id: 'local:conclave-smoke', model, baseUrl, tier: 'local',
  contextWindow: 32768, maxOutputTokens: 2048, maxOutputTokensCeiling: 2048, timeoutMs: 120000 });
let activeCalls = 0, peakCalls = 0, physicalCalls = [];
for (const method of ['turn', 'draft']) {
  const original = provider[method].bind(provider);
  provider[method] = async (...args) => {
    const start = performance.now(); activeCalls++; peakCalls = Math.max(peakCalls, activeCalls);
    try {
      const res = await original(...args);
      physicalCalls.push({ method, ms: Math.round(performance.now() - start), type: res.type, finish: res.finish,
        tools: res.calls?.map(c => c.name) || [], usage: res.usage || null, error: res.code || null });
      console.log(JSON.stringify({ progress: physicalCalls.at(-1) }));
      return res;
    } catch (error) {
      physicalCalls.push({ method, ms: Math.round(performance.now() - start), error: error.code || error.name, message: error.message });
      console.log(JSON.stringify({ progress: physicalCalls.at(-1) }));
      throw error;
    } finally { activeCalls--; }
  };
}
const runtime = new Runtime({ dataDir: path.join(dir, 'state'), providers: new Map([[provider.id, provider]]), startScheduler: false, outboundSecrets: () => [] });
runtime.updatePrivacy({ localOnly: true });
const report = { model, baseUrl, effort: 'fast', temperature: 0, requestTimeoutMs: 120000, caseDeadlineMs: 240000, scope: `${CONCLAVE_WORKFLOWS.length} presets × ${scenarios.length} tasks. Real Runtime, read tools, local HttpProvider and synthesis. Read-only, local-only, sovereign Conclave gates. No shell or paid calls.`,
  grading: 'Structural assertions plus narrow expected-content checks; not a comparative quality benchmark.', cases: [] };
const save = () => fs.writeFile(reportPath, JSON.stringify(report, null, 2));
try {
  for (const workflow of CONCLAVE_WORKFLOWS) for (const scenario of scenarios) {
    if (selectedCase && selectedCase !== `${workflow.id}:${scenario.id}`) continue;
    const workspace = path.join(dir, workflow.id, scenario.id);
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, scenario.file), scenario.contents);
    physicalCalls = []; peakCalls = 0;
    const task = await runtime.createTask({ workspace, workspaceKind: 'conversation', providers: [provider.id], objective: 'Conclave smoke', effort: 'fast', generation: { temperature: 0 },
      policy: { mode: 'ask', maxCalls: 25, maxAttempts: 0, learning: false, autoContinue: false }, execution: { enabled: false },
      permissionRules: [{ tool: '*', action: 'deny' }, ...['repo.list', 'repo.read', 'repo.search', 'repo.glob', 'repo.symbols', 'git.diff', 'git.log', 'memory.search'].map(tool => ({ tool, action: 'allow' }))] });
    runtime.store.updateTask(task.id, current => { current.status = 'waiting_input'; current.conclaveState = { autonomy: 'sovereign' }; return current; });
    const start = performance.now();
    const deadline = setTimeout(() => runtime.runs.get(task.id)?.controller.abort(), 240000);
    let result;
    try {
      result = await runtime.startConclaveRun(task.id, {
        mission: `${scenario.mission} Each specialist should read the supplied file, then give a brief evidence-backed response (at most 150 words). Final output at most 250 words. No web, edits, shell, or delegation. Label unexecuted checks NOT RUN. Do not claim tests passed.`,
        workflowId: workflow.id, workflowAssignments: Object.fromEntries(workflow.slots.map(s => [s.id, provider.id])),
      }).promise;
    } finally { clearTimeout(deadline); }
    const final = runtime.getTask(task.id);
    const entries = final.conclaveState?.blackboard || [];
    const text = result?.text || '';
    const expectedRoles = workflow.rounds.flatMap(r => r.roles);
    const events = runtime.store.getEvents(task.id);
    const workers = events.filter(e => e.type === 'subagent.completed').map(e => ({ role: e.data.role, ok: e.data.ok, tools: e.data.tools, files: e.data.files }));
    const assertions = {
      completed: final.status === 'completed' && result?.outcome === 'succeeded',
      roles: expectedRoles.every(role => entries.filter(e => e.role === role && e.ok).length === 1) && entries.length === expectedRoles.length,
      everyRoleReadEvidence: expectedRoles.every(role => workers.some(w => w.role === role && w.tools?.includes('repo.read') && w.files?.includes(scenario.file))),
      oneGenerationAtATime: peakCalls === 1,
      noMutation: (await fs.readFile(path.join(workspace, scenario.file), 'utf8')) === scenario.contents && (await fs.readdir(workspace)).length === 1,
      oneFinalPass: physicalCalls.filter(c => c.method === 'draft').length === 1,
      checksNotRun: /NOT RUN/i.test(text),
      expectedContent: scenario.expected.every(check => check.pattern.test(text)),
    };
    const item = { preset: workflow.id, task: scenario.id, taskId: task.id, ms: Math.round(performance.now() - start),
      status: final.status, outcome: result?.outcome, blocker: final.blocker, assertions, pass: Object.values(assertions).every(Boolean),
      contentChecks: scenario.expected.map(check => ({ label: check.label, pass: check.pattern.test(text) })),
      calls: final.calls, peakCalls, physicalCalls, workers, entries, final: text };
    report.cases.push(item); await save();
    console.log(JSON.stringify({ preset: item.preset, task: item.task, pass: item.pass, ms: item.ms, calls: item.calls, assertions }));
  }
} finally {
  await runtime.close(); await save();
  console.log(`Report: ${reportPath}`);
}
if (report.cases.length !== (selectedCase ? 1 : CONCLAVE_WORKFLOWS.length * scenarios.length) || report.cases.some(c => !c.pass)) process.exitCode = 1;
