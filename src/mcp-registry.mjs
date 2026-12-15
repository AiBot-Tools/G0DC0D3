// @ts-check
import { networkLocked } from './privacy.mjs';
import { APP_VERSION } from './version.mjs';
import path from 'node:path';
import os from 'node:os';
import { withTaskProcess, shellQuote } from './runner.mjs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promises as fs, lstatSync, readFileSync } from 'node:fs';

/**
 * @typedef {Object} McpCatalogEntry
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {'files'|'dev'|'data'|'web'|'reasoning'} category
 * @property {string} command
 * @property {string[]} args
 * @property {string[]} envKeys
 * @property {boolean} localOnlySafe
 */

/**
 * @typedef {Object} McpServerConfig
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {Record<string, string>} [env]
 * @property {boolean} [enabled]
 * @property {string} [source]
 * @property {string} [description]
 * @property {string} [addedAt]
 * @property {string[]} [envKeys]
 * @property {string} [credentialRef]
 * @property {string} [credentialStorage]
 * @property {boolean} [needsCredentials]
 */

/** @type {readonly McpCatalogEntry[]} */
export const MCP_CATALOG = Object.freeze([
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Scoped local file read/write/search via the official MCP filesystem server.',
    category: 'files',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'git',
    name: 'Git',
    description: 'Inspect git status, diffs, commits, branches, and blame across local repos.',
    category: 'dev',
    command: 'uvx',
    args: ['mcp-server-git'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Manage issues, pull requests, branches, code search, and GitHub Actions.',
    category: 'dev',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    localOnlySafe: false,
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query, inspect schemas, and analyze local SQLite databases.',
    category: 'data',
    command: 'uvx',
    args: ['mcp-server-sqlite', '--db-path', './data.db'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Read-only schema inspection and SQL queries against a PostgreSQL instance.',
    category: 'data',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/mydb'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'memory',
    name: 'Knowledge Graph Memory',
    description: 'Persistent entity/relation knowledge graph stored locally.',
    category: 'reasoning',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    description: 'Structured multi-step problem decomposition and revision tool.',
    category: 'reasoning',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    envKeys: [],
    localOnlySafe: true,
  },
  {
    id: 'fetch',
    name: 'Web Fetch',
    description: 'Fetch and convert web pages to clean markdown for research.',
    category: 'web',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'playwright',
    name: 'Playwright Browser',
    description: 'Drive headless or visible browsers with accessibility snapshots & clicks.',
    category: 'web',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'context7',
    name: 'Context7 Docs',
    description: 'Pull up-to-date library documentation and code examples on demand.',
    category: 'dev',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    envKeys: [],
    localOnlySafe: false,
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search powered by the Brave Search API.',
    category: 'web',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    envKeys: ['BRAVE_API_KEY'],
    localOnlySafe: false,
  },
]);

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const ALLOWED_COMMANDS = new Set(['npx', 'uvx', 'node', 'python', 'python3', 'deno', 'bun', 'docker']);
const BLOCKED_MCP_ENV_KEYS = new Set(['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS', 'PYTHONSTARTUP', 'PYTHONPATH', 'IFS']);
const MAX_MCP_STDOUT_BUF = 256 * 1024;

function normalizeMcpCommandBase(command) {
  const base = path.basename(String(command || '').trim());
  return process.platform === 'win32' ? base.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() : base;
}

function isAllowedMcpCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd || /[\r\n\0]/.test(cmd)) return false;
  if (cmd === process.execPath) return true;
  if (cmd.includes('/') || cmd.includes('\\')) return false;
  return ALLOWED_COMMANDS.has(normalizeMcpCommandBase(cmd));
}

/** @param {McpServerConfig} server */
export function isMcpServerLocalOnlySafe(server) {
  const cmd = String(server?.command || '').trim();
  if (!isAllowedMcpCommand(cmd)) return false;
  const baseCmd = normalizeMcpCommandBase(cmd);
  if (baseCmd !== 'node' && baseCmd !== 'python' && baseCmd !== 'python3') return false;
  const catalogMatch = MCP_CATALOG.find(c => c.id === server?.name);
  if (catalogMatch) return catalogMatch.localOnlySafe === true;
  return true;
}

const ACTIVE_MCP_PIDS = new Set();
const CLOSED_MCP_CHILDREN = new WeakSet();
let mcpExitReaperRegistered = false;
function trackMcpChild(child) {
  if (!child?.pid) return;
  if (!mcpExitReaperRegistered) {
    mcpExitReaperRegistered = true;
    process.once('exit', () => {
      for (const pid of ACTIVE_MCP_PIDS) {
        try {
          if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
          else process.kill(pid, 'SIGKILL');
        } catch {}
      }
      ACTIVE_MCP_PIDS.clear();
    });
  }
  ACTIVE_MCP_PIDS.add(child.pid);
  child.once('close', () => { CLOSED_MCP_CHILDREN.add(child); });
}

/** @param {any} child */
async function killChildGroup(child) {
  const pid = child?.pid;
  const isWin = process.platform === 'win32';
  const kill = signal => {
    try {
      if (Number.isInteger(pid) && !isWin) process.kill(-pid, signal);
      else child?.kill(signal);
    } catch {}
  };
  if (!Number.isInteger(pid) || CLOSED_MCP_CHILDREN.has(child)) {
    kill('SIGKILL'); ACTIVE_MCP_PIDS.delete(pid); return;
  }
  await new Promise(resolve => {
    const finish = () => {
      clearTimeout(force); clearTimeout(limit);
      child.removeListener('close', finish);
      // A leader exiting is not evidence that its descendants have exited.
      if (!isWin || (child.exitCode === null && child.signalCode === null)) {
        kill('SIGKILL');
      }
      ACTIVE_MCP_PIDS.delete(pid);
      resolve(undefined);
    };
    // On Windows, child.kill('SIGTERM') invokes TerminateProcess immediately, which would
    // bypass g0d-win-sandbox.exe finally cleanup (ACLs, placeholders, AppContainer profile).
    // Closing stdin first signals pipe-cancel-on-eof for clean JobObject + ACL teardown.
    const force = setTimeout(() => kill('SIGKILL'), isWin ? 1500 : 400);
    const limit = setTimeout(() => {
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      finish();
    }, isWin ? 2500 : 1000);
    child.once('close', finish);
    try { child.stdin?.end?.(); } catch {}
    if (!isWin) kill('SIGTERM');
  });
}

/** All MCP launches, including discovery, use the task runner's filesystem,
 * environment and egress policy. Settings discovery gets an empty workspace.
 * File arguments grant only that file as runtime code; directory arguments do
 * not grant access. Workspace authority comes exclusively from the task.
 */
async function withMcpProcess(server, { task = null, writablePaths = [], privacy = null, signal = null, timeoutMs = 15000, discovery = false }, run) {
  if (server.needsCredentials) throw Object.assign(new Error('Reconnect this MCP server in Settings to restore its credentials.'), { code: 'MCP_CREDENTIALS_UNAVAILABLE' });
  let temporaryWorkspace;
  const readOnly = discovery && Boolean(task);
  try {
    if (!task) {
      const workspace = writablePaths[0] || (temporaryWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-probe-')));
      task = { workspace: await fs.realpath(workspace), execution: { enabled: true, network: !networkLocked(privacy) }, extraDirectories: [] };
      for (const extra of writablePaths.slice(1)) {
        const canonical = await fs.realpath(extra);
        const st = await fs.stat(canonical);
        task.extraDirectories.push({ path: canonical, access: 'rw', identity: { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs } });
      }
    }
    const args = await Promise.all((Array.isArray(server.args) ? server.args : []).map(async arg => {
      if (typeof arg !== 'string' || !path.isAbsolute(arg)) return arg;
      try { return await fs.realpath(arg); } catch { return arg; }
    }));
    const readFiles = [];
    for (const candidate of [server.command, ...args]) {
      if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
      try { if ((await fs.stat(candidate)).isFile()) readFiles.push(candidate); } catch {}
    }
    return await withTaskProcess(
      { ...task, execution: { ...task.execution, enabled: true } },
      { command: 'exec ' + [server.command, ...args].map(shellQuote).join(' '), timeoutMs: Math.max(1000, Math.min(60000, timeoutMs)) },
      { privacy, signal, readFiles, processEnv: server.env || {}, authenticateGh: false, readOnly, directExe: server.command, directArgs: args },
      run,
    );
  } finally {
    if (temporaryWorkspace) await fs.rm(temporaryWorkspace, { recursive: true, force: true });
  }
}

/**
 * Bound an MCP tool's inputSchema so prompt context stays compact and safe.
 * @param {any} rawSchema
 */
function boundMcpInputSchema(rawSchema) {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object', properties: {} };
  }
  try {
    const json = JSON.stringify(rawSchema);
    if (json.length <= 2400) return JSON.parse(json);
    return {
      type: typeof rawSchema.type === 'string' ? rawSchema.type : 'object',
      ...(rawSchema.properties && typeof rawSchema.properties === 'object' ? { properties: Object.fromEntries(Object.entries(rawSchema.properties).slice(0, 16)) } : {}),
      ...(Array.isArray(rawSchema.required) ? { required: rawSchema.required.slice(0, 16) } : {}),
    };
  } catch {
    return { type: 'object', properties: {} };
  }
}

/**
 * @param {unknown} input
 * @returns {Record<string, string>}
 */
export function sanitizeMcpEnv(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input)
    .filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !BLOCKED_MCP_ENV_KEYS.has(key.toUpperCase()) && !String(value ?? '').includes('\0'))
    .map(([key, value]) => [key, String(value ?? '')]));
}

/** @param {string} name @returns {string} */
export function sanitizeMcpName(name) {
  const clean = String(name || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!clean || RESERVED_KEYS.has(clean)) {
    throw Object.assign(new Error('Invalid MCP server name.'), { status: 400, code: 'INVALID_MCP_NAME' });
  }
  return clean;
}

/**
 * Fast synchronous check for whether any enabled MCP server is configured in `dataDir`.
 * Used by Runtime/context-builder to prune `mcp.list`/`mcp.call` schemas when 0 servers exist.
 * @param {string | null | undefined} dataDir
 * @returns {boolean}
 */
export function hasEnabledMcpServersSync(dataDir) {
  if (!dataDir) return false;
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const map = raw?.mcpServers;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    return Object.values(map).some((/** @type {any} */ s) => s && typeof s === 'object' && s.enabled !== false && typeof s.command === 'string' && s.command.trim().length > 0);
  } catch {
    return false;
  }
}

/**
 * @param {string} dataDir
 * @returns {Promise<Record<string, McpServerConfig>>}
 */
export async function loadMcpServers(dataDir) {
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) return Object.create(null);
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    const map = raw?.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
      ? raw.mcpServers
      : {};
    /** @type {Record<string, McpServerConfig>} */
    const out = Object.create(null);
    for (const [k, v] of Object.entries(map)) {
      if (RESERVED_KEYS.has(k) || !v || typeof v !== 'object') continue;
      out[k] = {
        name: k,
        command: String(v.command || ''),
        args: Array.isArray(v.args) ? v.args.map(String) : [],
        env: sanitizeMcpEnv(v.env),
        envKeys: Array.isArray(v.envKeys) ? v.envKeys.filter(k => typeof k === 'string') : [],
        credentialRef: /^mcp_[a-f0-9]{32}$/.test(v.credentialRef) ? v.credentialRef : undefined,
        credentialStorage: typeof v.credentialStorage === 'string' ? v.credentialStorage : 'none',
        enabled: v.enabled !== false,
        source: String(v.source || 'manual'),
        description: String(v.description || ''),
        addedAt: String(v.addedAt || ''),
      };
    }
    return out;
  } catch {
    return Object.create(null);
  }
}

/**
 * @param {string} dataDir
 * @param {Record<string, McpServerConfig>} servers
 */
export async function persistMcpServers(dataDir, servers, { allowLegacy = false } = {}) {
  if (Object.values(servers).some(s => Object.keys(s.env || {}).length && !(allowLegacy && s.credentialStorage === 'legacy-file'))) {
    throw Object.assign(new Error('Use the MCP credential manager to save environment values.'), { code: 'MCP_CREDENTIAL_STORE_REQUIRED' });
  }
  await fs.mkdir(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'mcp-servers.json');
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) throw Object.assign(new Error('Refusing to overwrite symlinked mcp-servers.json'), { status: 400 });
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(dataDir, `.mcp-servers.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(tmpPath, JSON.stringify({ mcpServers: servers }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmpPath, filePath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/**
 * Strip secret env values before returning MCP server records over HTTP API.
 * @param {McpServerConfig} server
 */
export function redactMcpServerForApi(server) {
  return {
    name: server.name,
    command: server.command,
    args: Array.isArray(server.args) ? [...server.args] : [],
    envKeys: [...new Set([...(server.envKeys || []), ...Object.keys(server.env || {})])],
    credentialStorage: server.credentialStorage || 'none',
    needsCredentials: Boolean(server.needsCredentials),
    enabled: server.enabled !== false,
    source: server.source || 'manual',
    description: server.description || '',
    addedAt: server.addedAt || '',
  };
}

/**
 * @param {string} dataDir
 * @param {{ id?: string, name?: string, command?: string, args?: string[], env?: Record<string, string>, enabled?: boolean, source?: string, description?: string }} input
 * @returns {Promise<McpServerConfig>}
 */
export async function upsertMcpServer(dataDir, input, registry = null) {
  const catalogEntry = input?.id ? MCP_CATALOG.find(c => c.id === input.id) : null;
  const name = sanitizeMcpName(input?.name || catalogEntry?.id || '');
  const command = String(input?.command || catalogEntry?.command || '').trim();
  const baseCmd = path.basename(command);
  if (!isAllowedMcpCommand(command)) {
    throw Object.assign(new Error(`Unsupported MCP server command "${baseCmd || command}". Allowed: ${[...ALLOWED_COMMANDS].join(', ')}.`), { status: 400, code: 'INVALID_MCP_COMMAND' });
  }
  const args = Array.isArray(input?.args)
    ? input.args.map(a => String(a)).slice(0, 40)
    : (catalogEntry ? [...catalogEntry.args] : []);
  if (args.some(a => a.includes('\0'))) {
    throw Object.assign(new Error('MCP server arguments must not contain NUL bytes.'), { status: 400, code: 'INVALID_MCP_ARGS' });
  }
  const env = sanitizeMcpEnv(input?.env);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  /** @type {McpServerConfig} */
  const record = {
    name,
    command,
    args,
    env,
    enabled: input?.enabled !== false,
    source: String(input?.source || (catalogEntry ? 'registry' : 'manual')),
    description: String(input?.description || catalogEntry?.description || ''),
    addedAt: servers[name]?.addedAt || new Date().toISOString(),
  };
  servers[name] = record;
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return record;
}

/**
 * @param {string} dataDir
 * @param {string} rawName
 * @param {{ enabled?: boolean, args?: string[], env?: Record<string, string> }} patch
 * @returns {Promise<McpServerConfig>}
 */
export async function updateMcpServer(dataDir, rawName, patch = {}, registry = null) {
  const name = sanitizeMcpName(rawName);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  const existing = servers[name];
  if (!existing) throw Object.assign(new Error(`MCP server "${name}" not found.`), { status: 404, code: 'MCP_NOT_FOUND' });
  if (typeof patch.enabled === 'boolean') existing.enabled = patch.enabled;
  if (Array.isArray(patch.args)) existing.args = patch.args.map(String).slice(0, 40);
  if (existing.args.some(a => a.includes('\0'))) throw Object.assign(new Error('MCP arguments must not contain NUL bytes.'), { status: 400, code: 'INVALID_MCP_ARGS' });
  if (patch.env && typeof patch.env === 'object' && !Array.isArray(patch.env)) {
    existing.env = sanitizeMcpEnv(patch.env);
    existing.envKeys = Object.keys(existing.env);
    existing.credentialRef = undefined;
    existing.credentialStorage = 'none';
    existing.needsCredentials = false;
  }
  servers[name] = existing;
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return existing;
}

/**
 * @param {string} dataDir
 * @param {string} rawName
 * @returns {Promise<{ deleted: boolean, name: string }>}
 */
export async function deleteMcpServer(dataDir, rawName, registry = null) {
  const name = sanitizeMcpName(rawName);
  const servers = await (registry ? registry.load() : loadMcpServers(dataDir));
  if (!servers[name]) return { deleted: false, name };
  delete servers[name];
  await (registry ? registry.persist(servers) : persistMcpServers(dataDir, servers));
  return { deleted: true, name };
}

/**
 * Live JSON-RPC 2.0 stdio handshake probe (`initialize` + `tools/list`).
 * Bounded to `timeoutMs` and always terminates the child cleanly.
 * @param {McpServerConfig} server
 * @param {number} [timeoutMs]
 * @param {{ privacy?: any, task?: any, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ ok: boolean, serverInfo: any, toolCount: number, tools: string[], toolSchemas: Array<{ name: string, description: string, inputSchema: any }>, error?: string }>}
 */
export async function probeMcpServer(server, timeoutMs = 15000, { privacy = null, task = null, signal = null } = {}) {
  const baseCmd = normalizeMcpCommandBase(server?.command);
  if (!baseCmd || !ALLOWED_COMMANDS.has(baseCmd)) {
    return { ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: `Unsupported probe command "${baseCmd || server?.command}".` };
  }
  if (networkLocked(privacy) && !isMcpServerLocalOnlySafe(server)) {
    return { ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: `Blocked by Local-Only Airgap: MCP server "${server?.name || baseCmd}" is not verified local-only safe.` };
  }
  return withMcpProcess(server, { privacy, task, signal, timeoutMs, discovery: true }, (executable, args, options) => new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    /** @type {any} */
    let serverInfo = null;
    /** @type {string[]} */
    let tools = [];
    /** @type {Array<{ name: string, description: string, inputSchema: any }>} */
    let toolSchemas = [];
    let child;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: options.env,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: err?.message || 'MCP spawn failed.' });
      return;
    }
    trackMcpChild(child);
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    const finish = (/** @type {{ ok: boolean, serverInfo: any, toolCount: number, tools: string[], toolSchemas: Array<{ name: string, description: string, inputSchema: any }>, error?: string }} */ result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killChildGroup(child).then(() => resolve(result));
    };
    const timer = setTimeout(() => {
      finish({ ok: false, serverInfo, toolCount: tools.length, tools, toolSchemas, error: serverInfo ? 'Timed out waiting for MCP tools/list response.' : 'Timed out waiting for MCP initialize response. A cold package install may need more time; preinstall the server in an authorized directory.' });
    }, Math.max(500, Math.min(15000, timeoutMs)));
    const onAbort = () => finish({ ok: false, serverInfo, toolCount: 0, tools: [], toolSchemas: [], error: 'MCP discovery cancelled.' });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.on('error', (err) => {
      finish({ ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: err.message });
    });
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id === 1 && msg.error) {
          finish({ ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: String(msg.error.message || 'MCP initialize failed.').slice(0, 500) });
        } else if (msg.id === 1 && msg.result) {
          serverInfo = msg.result.serverInfo || { name: server.name };
          child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
          child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        } else if (msg.id === 2 && msg.error) {
          finish({ ok: false, serverInfo, toolCount: 0, tools: [], toolSchemas: [], error: String(msg.error.message || 'MCP tools/list failed.').slice(0, 500) });
        } else if (msg.id === 2 && msg.result) {
          const list = Array.isArray(msg.result.tools) ? msg.result.tools : [];
          tools = list.map((/** @type {any} */ t) => String(t?.name || '')).filter(Boolean).slice(0, 60);
          toolSchemas = list
            .filter((/** @type {any} */ t) => t && typeof t.name === 'string' && t.name.trim())
            .slice(0, 60)
            .map((/** @type {any} */ t) => ({
              name: String(t.name).trim().slice(0, 160),
              description: String(t.description || '').trim().slice(0, 400),
              inputSchema: boundMcpInputSchema(t.inputSchema),
            }));
          finish({ ok: true, serverInfo, toolCount: list.length, tools, toolSchemas });
        }
      } catch {}
    };
    child.stdout?.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      if (buffer.length > MAX_MCP_STDOUT_BUF) {
        finish({ ok: false, serverInfo, toolCount: tools.length, tools, toolSchemas, error: 'MCP server exceeded stdout buffer limit.' });
        return;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });
    child.on('close', (code) => {
      buffer += decoder.end();
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        handleLine(tail);
      }
      if (!settled) {
        finish({ ok: false, serverInfo, toolCount: tools.length, tools, toolSchemas, error: `Process exited with code ${code ?? 'unknown'} before completing MCP discovery.` });
      }
    });
    try {
      child.stdin?.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'G0DM0D3', version: APP_VERSION },
        },
      }) + '\n');
    } catch (err) {
      finish({ ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: /** @type {Error} */ (err).message });
    }
  })).catch(err => ({ ok: false, serverInfo: null, toolCount: 0, tools: [], toolSchemas: [], error: err?.message || 'MCP sandbox failed.' }));
}

/**
 * Execute a single MCP tool call over JSON-RPC 2.0 stdio (`initialize` -> `tools/call`).
 * Always bounded by `timeoutMs`, respects AbortSignal, and kills the child cleanly.
 * @param {McpServerConfig} server
 * @param {string} toolName
 * @param {Record<string, any>} [toolArgs]
 * @param {{ timeoutMs?: number, signal?: AbortSignal | null, privacy?: any, writablePaths?: string[], task?: any }} [opts]
 * @returns {Promise<{ ok: boolean, content?: string, isError?: boolean, truncated?: boolean, error?: { code: string, message: string } }>}
 */
export async function callMcpServerTool(server, toolName, toolArgs = {}, { timeoutMs = 15000, signal = null, privacy = null, writablePaths = [], task = null } = {}) {
  const baseCmd = normalizeMcpCommandBase(server?.command);
  if (!baseCmd || !ALLOWED_COMMANDS.has(baseCmd)) {
    return { ok: false, error: { code: 'MCP_INVALID_COMMAND', message: `Unsupported MCP command "${baseCmd || server?.command}".` } };
  }
  if (networkLocked(privacy) && !isMcpServerLocalOnlySafe(server)) {
    return { ok: false, error: { code: 'LOCAL_ONLY_BLOCKED', message: `Blocked by Local-Only Airgap: MCP server "${server?.name || baseCmd}" is not verified local-only safe.` } };
  }
  if (!toolName || typeof toolName !== 'string' || toolName.length > 160) {
    return { ok: false, error: { code: 'INVALID_TOOL', message: 'MCP toolName must be a nonempty string.' } };
  }
  if (signal?.aborted) {
    return { ok: false, error: { code: 'MCP_CANCELLED', message: 'MCP tool call cancelled before dispatch.' } };
  }
  return withMcpProcess(server, { privacy, task, signal, timeoutMs, writablePaths }, (executable, args, options) => new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    let child;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: options.env,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ ok: false, error: { code: 'MCP_SPAWN_ERROR', message: err?.message || 'MCP spawn failed.' } });
      return;
    }
    trackMcpChild(child);
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    const onAbort = () => finish({ ok: false, error: { code: 'MCP_CANCELLED', message: 'MCP tool call cancelled.' } });
    /** @param {any} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killChildGroup(child).then(() => resolve(result));
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: { code: 'MCP_TIMEOUT', message: `MCP tool "${toolName}" timed out after ${timeoutMs}ms.` } });
    }, Math.max(1000, Math.min(60000, timeoutMs)));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.on('error', (err) => {
      finish({ ok: false, error: { code: 'MCP_SPAWN_ERROR', message: err.message } });
    });
    child.stdout?.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      if (buffer.length > MAX_MCP_STDOUT_BUF) {
        finish({ ok: false, error: { code: 'MCP_STDOUT_OVERFLOW', message: 'MCP server exceeded stdout buffer limit.' } });
        return;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      const processLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 1) {
            if (msg.error) {
              finish({ ok: false, error: { code: 'MCP_INIT_ERROR', message: String(msg.error.message || 'MCP server rejected initialize').slice(0, 1000) } });
              return;
            }
            if (msg.result) {
              child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
              child.stdin?.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: toolName, arguments: toolArgs && typeof toolArgs === 'object' ? toolArgs : {} },
              }) + '\n');
            }
          } else if (msg.id === 2) {
            if (msg.error) {
              finish({ ok: false, error: { code: 'MCP_TOOL_ERROR', message: String(msg.error.message || 'MCP tool returned an error').slice(0, 1000) } });
            } else {
              const res = msg.result || {};
              const parts = Array.isArray(res.content)
                ? res.content.map((/** @type {any} */ c) => typeof c?.text === 'string' ? c.text : JSON.stringify(c)).join('\n')
                : (typeof res === 'string' ? res : JSON.stringify(res));
              const bounded = String(parts || '').slice(0, 24000);
              finish({ ok: true, content: bounded, isError: Boolean(res.isError), truncated: String(parts || '').length > bounded.length });
            }
          }
        } catch {}
      };
      for (const line of lines) processLine(line);
    });
    child.on('close', (code) => {
      buffer += decoder.end();
      if (!settled && buffer.trim().startsWith('{')) {
        try {
          const msg = JSON.parse(buffer.trim());
          if (msg.id === 2) {
            if (msg.error) finish({ ok: false, error: { code: 'MCP_TOOL_ERROR', message: String(msg.error.message || 'MCP tool returned an error').slice(0, 1000) } });
            else {
              const res = msg.result || {};
              const parts = Array.isArray(res.content)
                ? res.content.map((/** @type {any} */ c) => typeof c?.text === 'string' ? c.text : JSON.stringify(c)).join('\n')
                : (typeof res === 'string' ? res : JSON.stringify(res));
              finish({ ok: true, content: String(parts || '').slice(0, 24000), isError: Boolean(res.isError), truncated: String(parts || '').length > 24000 });
            }
          }
        } catch {}
      }
      if (!settled) {
        finish({ ok: false, error: { code: 'MCP_EXITED', message: `MCP server exited with code ${code ?? 'unknown'} before returning a tool result.` } });
      }
    });
    try {
      child.stdin?.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'G0DM0D3', version: APP_VERSION },
        },
      }) + '\n');
    } catch (err) {
      finish({ ok: false, error: { code: 'MCP_WRITE_ERROR', message: /** @type {Error} */ (err).message } });
    }
  })).catch(err => ({ ok: false, error: { code: err?.code || 'MCP_SANDBOX_ERROR', message: err?.message || 'MCP sandbox failed.' } }));
}
