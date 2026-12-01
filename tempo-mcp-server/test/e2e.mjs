// Drives the built server over stdio against a real Tempo instance.
// Connection settings come from TEMPO_* (then <project>/.env, then 127.0.0.1:3200).
// Every tool here is read-only; no state on the server is changed.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer as createNetServer} from 'node:net';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {loadConfig, parseEnvSource} from '../dist/config.js';
import {toHexId} from '../dist/format.js';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function target() {
  const { address, username, password, tenantId } = loadConfig();
  return { address, username, password, tenantId };
}

async function startServer({ args = [], env = {}, bareEnv } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    env: bareEnv ?? { ...process.env, ...env },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'e2e-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

function callerFor(client) {
  return async (name, args = {}) => {
    let result;
    try {
      result = await client.callTool({ name, arguments: args });
    } catch (err) {
      return { isError: true, text: err.message };
    }
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    return result.isError ? { isError: true, text } : { isError: false, text, json: JSON.parse(text) };
  };
}

function snapshotEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEMPO_')));
}

function restoreEnv(snapshot) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('TEMPO_')) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
}

const temporaryDirectory = () => mkdtempSync(path.join(tmpdir(), 'tempo-mcp-e2e-'));

function writeEnvFile(file, settings) {
  const lines = Object.entries(settings)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${JSON.stringify(String(value))}`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

async function unusedPort() {
  const server = createNetServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const EXPECTED_TOOLS = ['get_trace', 'read_request', 'search_tag_values', 'search_tags', 'search_traces', 'status'];

let call;
let mainClient;
let foundTraceId;

test('lists all 6 read-only tools', async () => {
  const { tools } = await mainClient.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should be readOnlyHint`);
  }
});

test('toHexId decodes base64 OTLP IDs and preserves hex IDs', async () => {
  const rawHex = '0123456789abcdef';
  const b64 = Buffer.from(rawHex, 'hex').toString('base64');
  assert.equal(toHexId(b64, 8), rawHex);
  assert.equal(toHexId(rawHex.toUpperCase(), 8), rawHex);
});

test('search_traces finds recent, errored and slow traces and validates ranges', async () => {
  const all = await call('search_traces', { lookback: '4h', limit: 10 });
  assert.equal(all.isError, false, all.text);
  assert.ok(all.json.total >= 3, `expected >= 3 traces, got ${all.json.total}`);
  foundTraceId = all.json.traces[0].trace_id;
  assert.match(foundTraceId, /^[0-9a-f]{32}$/);

  const errored = await call('search_traces', { q: '{status=error}', lookback: '4h' });
  assert.equal(errored.isError, false, errored.text);
  assert.ok(errored.json.total >= 1);
  assert.equal(errored.json.traces[0].root_name, 'POST /payment');

  const slow = await call('search_traces', { q: '{duration>2s}', lookback: '4h', min_duration: '2s' });
  assert.equal(slow.isError, false, slow.text);
  assert.ok(slow.json.total >= 1);
  assert.ok(slow.json.traces[0].duration_ms >= 2000);

  const badQuery = await call('search_traces', { q: '{invalid===', lookback: '1h' });
  assert.equal(badQuery.isError, true);
  assert.match(badQuery.text, /parse error|TraceQL|400/i);

  const tooWide = await call('search_traces', { lookback: '8d' });
  assert.equal(tooWide.isError, true);
  assert.match(tooWide.text, /longer than/i);
});

test('get_trace flattens spans with hex IDs, decoded attributes and error status', async () => {
  const errored = await call('search_traces', { q: '{status=error}', lookback: '4h', limit: 1 });
  assert.equal(errored.isError, false, errored.text);
  const traceId = errored.json.traces[0].trace_id;

  const trace = await call('get_trace', { trace_id: traceId });
  assert.equal(trace.isError, false, trace.text);
  assert.equal(trace.json.trace_id, traceId);
  assert.ok(trace.json.span_count >= 1);
  assert.ok(trace.json.error_span_count >= 1);
  assert.ok(trace.json.services.includes('mcp-e2e-checkout'));
  for (const span of trace.json.spans) {
    assert.match(span.span_id, /^[0-9a-f]{16}$/);
    if (span.parent_id) assert.match(span.parent_id, /^[0-9a-f]{16}$/);
  }
  const errSpans = trace.json.spans.filter((s) => s.status === 'error');
  assert.ok(errSpans.length >= 1, 'expected at least one error span');
  assert.ok(
    errSpans.some((s) => /card declined/i.test(s.status_message ?? '')),
    `expected a span with "card declined", got: ${errSpans.map((s) => s.status_message).join(', ')}`,
  );

  const limited = await call('get_trace', { trace_id: foundTraceId, limit: 1 });
  assert.equal(limited.isError, false, limited.text);
  assert.equal(limited.json.spans.length, 1);

  const badId = await call('get_trace', { trace_id: 'not-hex!' });
  assert.equal(badId.isError, true);
  assert.match(badId.text, /hex/i);

  const missing = await call('get_trace', { trace_id: '00000000000000000000000000000001' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /not found|404/i);
});

test('search_tags and search_tag_values discover scopes and resolve unscoped tag names', async () => {
  const tags = await call('search_tags', { lookback: '4h' });
  assert.equal(tags.isError, false, tags.text);
  assert.ok(tags.json.scopes.resource?.includes('service.name'));
  assert.ok(tags.json.scopes.intrinsic?.includes('status'));

  const scoped = await call('search_tag_values', { tag: 'resource.service.name', lookback: '4h' });
  assert.equal(scoped.isError, false, scoped.text);
  assert.ok(scoped.json.values.includes('mcp-e2e-checkout'));

  // Unscoped tag name should be automatically resolved to resource.service.name
  const unscoped = await call('search_tag_values', { tag: 'service.name', lookback: '4h' });
  assert.equal(unscoped.isError, false, unscoped.text);
  assert.equal(unscoped.json.tag, 'resource.service.name');
  assert.ok(unscoped.json.values.includes('mcp-e2e-checkout'));

  // Intrinsic tag should work without adding resource./span.
  const intrinsic = await call('search_tag_values', { tag: 'status', lookback: '4h' });
  assert.equal(intrinsic.isError, false, intrinsic.text);
  assert.equal(intrinsic.json.tag, 'status');
  assert.ok(intrinsic.json.values.includes('error'));
});

test('status reports build summary and runtime table', async () => {
  const summary = await call('status');
  assert.equal(summary.isError, false, summary.text);
  assert.equal(summary.json.ready, true);
  assert.ok(summary.json.build?.version);

  const runtime = await call('status', { section: 'runtime' });
  assert.equal(runtime.isError, false, runtime.text);
  assert.ok(typeof runtime.json.status === 'string' && runtime.json.status.length > 0);
});

test('read_request handles API paths, plain text, and refuses side-effecting GETs', async () => {
  const echo = await call('read_request', { path: '/api/echo' });
  assert.equal(echo.isError, false, echo.text);
  assert.match(String(echo.json.body), /echo/i);

  const flush = await call('read_request', { path: '/flush' });
  assert.equal(flush.isError, true);
  assert.match(flush.text, /not a read/i);

  const flush2 = await call('read_request', { path: '/FLUSH?now=1' });
  assert.equal(flush2.isError, true);

  const offHost = await call('read_request', { path: 'http://127.0.0.1:1/secret' });
  assert.equal(offHost.isError, true);
  assert.match(offHost.text, /outside/i);

  const missing = await call('read_request', { path: 'api/not_a_real_endpoint' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /404/);
});

test('config parsing rejects malformed lines, unknown keys and invalid addresses', async () => {
  assert.throws(() => parseEnvSource('TEMPO_ADDRESS http://localhost:3200', 'test'), /KEY=VALUE/);
  assert.throws(() => parseEnvSource('UNKNOWN_KEY=1', 'test'), /unknown setting/);

  const saved = snapshotEnv();
  const dir = temporaryDirectory();
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('TEMPO_')) delete process.env[key];
    }
    const f1 = writeEnvFile(path.join(dir, 'a.env'), { TEMPO_ADDRESS: '127.0.0.1:13200/', TEMPO_TENANT_ID: 'team-1' });
    const cfg = loadConfig({ envFile: f1 });
    assert.equal(cfg.address, 'http://127.0.0.1:13200');
    assert.equal(cfg.tenantId, 'team-1');

    const bad = writeEnvFile(path.join(dir, 'bad.env'), { TEMPO_ADDRESS: 'ftp://127.0.0.1:3200' });
    assert.throws(() => loadConfig({ envFile: bad }), /http:\/\/ or https:\/\//);
  } finally {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--env-file, env block alone, --check and CLI error handling work end-to-end', async () => {
  const { address, username, password, tenantId } = target();
  const dir = temporaryDirectory();
  const envFile = writeEnvFile(path.join(dir, 'custom.env'), {
    TEMPO_ADDRESS: address,
    TEMPO_USERNAME: username,
    TEMPO_PASSWORD: password,
    TEMPO_TENANT_ID: tenantId,
  });
  try {
    const ok = spawnSync(process.execPath, [entry, '--env-file', envFile, '--check'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /已连接 Tempo/);
    assert.ok(ok.stdout.includes(realpathSync(envFile)) || ok.stdout.includes(envFile));

    const deadPort = await unusedPort();
    const dead = spawnSync(process.execPath, [entry, '--check'], {
      env: { PATH: process.env.PATH ?? '', TEMPO_ADDRESS: `http://127.0.0.1:${deadPort}` },
      encoding: 'utf8',
    });
    assert.notEqual(dead.status, 0);
    assert.match(dead.stderr, /连接失败/);

    const badArg = spawnSync(process.execPath, [entry, '--unknown'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.notEqual(badArg.status, 0);
    assert.match(badArg.stderr, /unknown option/);

    const emptyFile = writeEnvFile(path.join(dir, 'empty.env'), {});
    const { client, transport } = await startServer({
      args: ['--env-file', emptyFile],
      bareEnv: {
        PATH: process.env.PATH ?? '',
        TEMPO_ADDRESS: address,
        ...(username ? { TEMPO_USERNAME: username } : {}),
        ...(password ? { TEMPO_PASSWORD: password } : {}),
        ...(tenantId ? { TEMPO_TENANT_ID: tenantId } : {}),
      },
    });
    try {
      const res = await callerFor(client)('status');
      assert.equal(res.isError, false, res.text);
      assert.equal(res.json.ready, true);
    } finally {
      await transport.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- runner ----

const { client, transport } = await startServer();
mainClient = client;
call = callerFor(client);

let failed = 0;
try {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ✔ ${name}`);
    } catch (error) {
      failed++;
      console.error(`  ✘ ${name}\n    ${error instanceof Error ? error.stack : String(error)}`);
    }
  }
} finally {
  await transport.close();
}

console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed === 0 ? 0 : 1);
