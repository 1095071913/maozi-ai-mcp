// Drives the built server over stdio against a real Loki instance.
// Connection settings come from LOKI_* (then <project>/.env, then 127.0.0.1:3100).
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
import {isoNs, toNs} from '../dist/time.js';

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
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('LOKI_')));
}

function restoreEnv(snapshot) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('LOKI_')) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
}

const temporaryDirectory = () => mkdtempSync(path.join(tmpdir(), 'loki-mcp-e2e-'));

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

const EXPECTED_TOOLS = ['index_stats', 'label_values', 'labels', 'query', 'query_instant', 'read_request', 'series', 'status'];

let call;
let mainClient;

test('lists all 8 read-only tools', async () => {
  const { tools } = await mainClient.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should be readOnlyHint`);
  }
});

test('nanosecond conversion preserves exact integer strings', async () => {
  const ns = toNs(1700000000.123);
  assert.equal(ns, '1700000000123000000');
  assert.equal(isoNs(ns), '2023-11-14T22:13:20.123Z');
});

test('query returns log streams, supports direction, line clipping and metric LogQL', async () => {
  const logs = await call('query', { query: '{job="mcp-e2e"} |= "ERROR"', lookback: '4h', limit: 5 });
  assert.equal(logs.isError, false, logs.text);
  assert.equal(logs.json.result_type, 'streams');
  assert.equal(logs.json.line_count, 5);
  assert.equal(logs.json.limit_reached, true);
  assert.ok(logs.json.streams.length >= 1);
  assert.match(logs.json.streams[0].entries[0].line, /ERROR/);

  const clipped = await call('query', { query: '{job="mcp-e2e"}', lookback: '4h', limit: 3, max_line_chars: 80 });
  assert.equal(clipped.isError, false, clipped.text);
  assert.equal(clipped.json.line_count, 3);

  const forward = await call('query', { query: '{job="mcp-e2e"}', lookback: '4h', limit: 2, direction: 'forward' });
  assert.equal(forward.isError, false, forward.text);
  assert.equal(forward.json.direction, 'forward');

  const metric = await call('query', {
    query: 'sum by (level) (count_over_time({job="mcp-e2e"}[5m]))',
    lookback: '4h',
    step: '10m',
  });
  assert.equal(metric.isError, false, metric.text);
  assert.equal(metric.json.result_type, 'matrix');
  assert.ok(metric.json.series.length >= 1);

  const bad = await call('query', { query: '{job="unterminated' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /parse error|400/i);

  const reversed = await call('query', { query: '{job="mcp-e2e"}', start: 'now', end: 'now-10m' });
  assert.equal(reversed.isError, true);
  assert.match(reversed.text, /before end/i);
});

test('query_instant evaluates metric LogQL expressions', async () => {
  const res = await call('query_instant', { query: 'sum by (level) (count_over_time({job="mcp-e2e"}[4h]))' });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.json.result_type, 'vector');
  assert.ok(res.json.series.length >= 1);
});

test('labels, label_values, series and index_stats discover streams', async () => {
  const labels = await call('labels', { lookback: '4h' });
  assert.equal(labels.isError, false, labels.text);
  assert.ok(labels.json.labels.includes('job'));
  assert.ok(labels.json.labels.includes('service'));

  const jobs = await call('label_values', { label: 'job', lookback: '4h' });
  assert.equal(jobs.isError, false, jobs.text);
  assert.ok(jobs.json.values.includes('mcp-e2e'));

  const series = await call('series', { match: '{job="mcp-e2e"}', lookback: '4h', limit: 50 });
  assert.equal(series.isError, false, series.text);
  assert.ok(Array.isArray(series.json.series));

  const stats = await call('index_stats', { query: '{job="mcp-e2e"}', lookback: '4h' });
  assert.equal(stats.isError, false, stats.text);
  assert.equal(typeof stats.json.stats.streams, 'number');
  assert.equal(typeof stats.json.stats.entries, 'number');
});

test('status reports summary, config, rules and alerts', async () => {
  const summary = await call('status');
  assert.equal(summary.isError, false, summary.text);
  assert.equal(summary.json.ready, true);
  assert.ok(summary.json.build?.version);

  const cfg = await call('status', { section: 'config' });
  assert.equal(cfg.isError, false, cfg.text);
  assert.match(cfg.json.config, /schema_config|server:/);

  const rules = await call('status', { section: 'rules' });
  assert.equal(rules.isError, false, rules.text);

  const alerts = await call('status', { section: 'alerts' });
  assert.equal(alerts.isError, false, alerts.text);
});

test('read_request handles API paths, plain text, and refuses side-effecting GETs', async () => {
  const fmt = await call('read_request', { path: 'loki/api/v1/format_query', query: { query: '{job="mcp-e2e"}|="ERROR"' } });
  assert.equal(fmt.isError, false, fmt.text);
  assert.equal(fmt.json.status, 200);
  assert.match(String(fmt.json.body), /job="mcp-e2e"/);

  const ready = await call('read_request', { path: '/ready' });
  assert.equal(ready.isError, false, ready.text);
  assert.match(String(ready.json.body), /ready/i);

  const flush = await call('read_request', { path: '/flush' });
  assert.equal(flush.isError, true);
  assert.match(flush.text, /not a read/i);

  const flush2 = await call('read_request', { path: '/FLUSH/?x=1' });
  assert.equal(flush2.isError, true);

  const offHost = await call('read_request', { path: 'http://127.0.0.1:1/secret' });
  assert.equal(offHost.isError, true);
  assert.match(offHost.text, /outside/i);

  const missing = await call('read_request', { path: 'loki/api/v1/not_a_real_endpoint' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /404/);
});

test('config parsing rejects malformed lines, unknown keys and invalid addresses', async () => {
  assert.throws(() => parseEnvSource('LOKI_ADDRESS http://localhost:3100', 'test'), /KEY=VALUE/);
  assert.throws(() => parseEnvSource('UNKNOWN_KEY=1', 'test'), /unknown setting/);

  const saved = snapshotEnv();
  const dir = temporaryDirectory();
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('LOKI_')) delete process.env[key];
    }
    const f1 = writeEnvFile(path.join(dir, 'a.env'), { LOKI_ADDRESS: '127.0.0.1:13100/', LOKI_TENANT_ID: 'tenant-a' });
    const cfg = loadConfig({ envFile: f1 });
    assert.equal(cfg.address, 'http://127.0.0.1:13100');
    assert.equal(cfg.tenantId, 'tenant-a');

    const bad = writeEnvFile(path.join(dir, 'bad.env'), { LOKI_ADDRESS: 'ws://127.0.0.1:3100' });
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
    LOKI_ADDRESS: address,
    LOKI_USERNAME: username,
    LOKI_PASSWORD: password,
    LOKI_TENANT_ID: tenantId,
  });
  try {
    const ok = spawnSync(process.execPath, [entry, '--env-file', envFile, '--check'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /已连接 Loki/);
    assert.ok(ok.stdout.includes(realpathSync(envFile)) || ok.stdout.includes(envFile));

    const deadPort = await unusedPort();
    const dead = spawnSync(process.execPath, [entry, '--check'], {
      env: { PATH: process.env.PATH ?? '', LOKI_ADDRESS: `http://127.0.0.1:${deadPort}` },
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
        LOKI_ADDRESS: address,
        ...(username ? { LOKI_USERNAME: username } : {}),
        ...(password ? { LOKI_PASSWORD: password } : {}),
        ...(tenantId ? { LOKI_TENANT_ID: tenantId } : {}),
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
