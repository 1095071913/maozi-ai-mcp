// Drives the built server over stdio the way an MCP client does, against a real Prometheus.
// Connection settings come from PROMETHEUS_* (then <project>/.env, then 127.0.0.1:9090).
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
import {niceStep, parseDuration, parseInstant, resolveRange, toDuration} from '../dist/time.js';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function target() {
  const { address, username, password } = loadConfig();
  return { address, username, password };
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
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('PROMETHEUS_')));
}

function restoreEnv(snapshot) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('PROMETHEUS_')) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
}

const temporaryDirectory = () => mkdtempSync(path.join(tmpdir(), 'prometheus-mcp-e2e-'));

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

const EXPECTED_TOOLS = [
  'alerts',
  'label_values',
  'labels',
  'metadata',
  'query',
  'query_range',
  'read_request',
  'rules',
  'series',
  'status',
  'targets',
];

let call;
let mainClient;

test('lists all 11 read-only tools', async () => {
  const { tools } = await mainClient.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should be readOnlyHint`);
  }
});

test('time parsing helpers handle durations, instants and range limits', async () => {
  assert.equal(parseDuration('1h30m'), 5400);
  assert.equal(toDuration(5400), '1h30m');
  assert.equal(parseInstant('1700000000'), 1700000000);
  assert.equal(parseInstant('1700000000000'), 1700000000);
  assert.equal(parseInstant('1700000000000000000'), 1700000000);
  assert.equal(parseInstant('now-15m', 2000), 1100);
  assert.equal(niceStep(3600, 60), 60);
  assert.throws(() => resolveRange({ start: '2026-01-02T00:00:00Z', end: '2026-01-01T00:00:00Z' }, { lookback: '1h', maxSeconds: 86400 }));
  assert.throws(() => resolveRange({ lookback: '2d' }, { lookback: '1h', maxSeconds: 86400 }));
});

test('query handles vectors, scalars, special floats, empty results and syntax errors', async () => {
  const vector = await call('query', { query: 'up' });
  assert.equal(vector.isError, false, vector.text);
  assert.equal(vector.json.result_type, 'vector');
  assert.ok(vector.json.series.length >= 1);
  assert.equal(typeof vector.json.series[0].values[0].value, 'string');

  const scalar = await call('query', { query: '1 + 2' });
  assert.equal(scalar.isError, false);
  assert.equal(scalar.json.result_type, 'scalar');
  assert.equal(scalar.json.value, '3');

  const nan = await call('query', { query: '0 / 0' });
  assert.equal(nan.isError, false);
  assert.equal(nan.json.value, 'NaN');

  const inf = await call('query', { query: '1 / 0' });
  assert.equal(inf.isError, false);
  assert.equal(inf.json.value, '+Inf');

  const empty = await call('query', { query: 'mcp_e2e_no_such_metric_999' });
  assert.equal(empty.isError, false);
  assert.deepEqual(empty.json.series, []);

  const past = await call('query', { query: 'up', time: 'now-1m' });
  assert.equal(past.isError, false);

  const bad = await call('query', { query: 'sum(' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /parse error|bad_data/i);
});

test('query_range picks step, respects explicit step and enforces safety limits', async () => {
  const auto = await call('query_range', { query: 'up', lookback: '10m', points: 10 });
  assert.equal(auto.isError, false, auto.text);
  assert.equal(auto.json.result_type, 'matrix');
  assert.equal(auto.json.step, '1m');
  assert.ok(auto.json.series.length >= 1);

  const explicit = await call('query_range', { query: 'up', lookback: '2m', step: '15s' });
  assert.equal(explicit.isError, false, explicit.text);
  assert.equal(explicit.json.step, '15s');

  const tooDense = await call('query_range', { query: 'up', lookback: '1d', step: '1s' });
  assert.equal(tooDense.isError, true);
  assert.match(tooDense.text, /11,000/);

  const tooWide = await call('query_range', { query: 'up', lookback: '40d' });
  assert.equal(tooWide.isError, true);
  assert.match(tooWide.text, /longer than/i);

  const reversed = await call('query_range', { query: 'up', start: 'now', end: 'now-5m' });
  assert.equal(reversed.isError, true);
  assert.match(reversed.text, /before end/i);
});

test('series, labels and label_values discover metrics and honour limits', async () => {
  const series = await call('series', { match: 'up', limit: 1 });
  assert.equal(series.isError, false, series.text);
  assert.ok(series.json.total >= 1);
  assert.equal(series.json.series.length, 1);

  const labels = await call('labels', { match: 'up' });
  assert.equal(labels.isError, false, labels.text);
  assert.ok(labels.json.labels.includes('job'));
  assert.ok(labels.json.labels.includes('__name__'));

  const jobs = await call('label_values', { label: 'job' });
  assert.equal(jobs.isError, false, jobs.text);
  assert.ok(jobs.json.values.includes('prometheus'));

  const missing = await call('label_values', { label: 'mcp_e2e_no_such_label' });
  assert.equal(missing.isError, false, missing.text);
  assert.deepEqual(missing.json.values, []);
});

test('metadata returns exact metric, substring matches and bounded lists', async () => {
  const exact = await call('metadata', { metric: 'prometheus_build_info' });
  assert.equal(exact.isError, false, exact.text);
  assert.equal(exact.json.metrics.prometheus_build_info?.type, 'gauge');
  assert.ok(exact.json.metrics.prometheus_build_info?.help.length > 0);

  const sub = await call('metadata', { metric: 'build_info', limit: 10 });
  assert.equal(sub.isError, false, sub.text);
  assert.ok('prometheus_build_info' in sub.json.metrics);

  const list = await call('metadata', { limit: 5 });
  assert.equal(list.isError, false, list.text);
  assert.ok(list.json.shown >= 1 && list.json.shown <= 5);
});

test('targets, alerts and rules report scrape health and rule evaluations', async () => {
  const targets = await call('targets');
  assert.equal(targets.isError, false, targets.text);
  assert.ok(targets.json.summary.up >= 1);
  assert.ok(targets.json.targets.some((item) => item.job === 'prometheus' && item.health === 'up'));

  const alerts = await call('alerts');
  assert.equal(alerts.isError, false, alerts.text);
  assert.equal(typeof alerts.json.firing, 'number');
  assert.equal(typeof alerts.json.pending, 'number');

  const rules = await call('rules');
  assert.equal(rules.isError, false, rules.text);
  assert.ok(Array.isArray(rules.json.groups));
});

test('status covers summary, runtime, config, flags, tsdb and walreplay', async () => {
  for (const section of ['summary', 'runtime', 'config', 'flags', 'tsdb', 'walreplay']) {
    const res = await call('status', section === 'summary' ? {} : { section });
    assert.equal(res.isError, false, `status(${section}): ${res.text}`);
  }
  const summary = await call('status');
  assert.ok(summary.json.build?.version);
  const cfg = await call('status', { section: 'config' });
  assert.match(cfg.json.config, /scrape_configs/);
});

test('read_request unwraps API JSON, returns text, and refuses side-effects or other hosts', async () => {
  const fmt = await call('read_request', { path: 'api/v1/format_query', query: { query: 'up+1' } });
  assert.equal(fmt.isError, false, fmt.text);
  assert.equal(fmt.json.status, 200);
  assert.equal(fmt.json.body, 'up + 1');

  const ready = await call('read_request', { path: '/-/ready' });
  assert.equal(ready.isError, false, ready.text);
  assert.match(String(ready.json.body), /Ready/i);

  const reload = await call('read_request', { path: '/-/reload?force=1' });
  assert.equal(reload.isError, true);
  assert.match(reload.text, /not a read/i);

  const quit = await call('read_request', { path: '/-/QUIT/' });
  assert.equal(quit.isError, true);

  const offHost = await call('read_request', { path: 'http://127.0.0.1:1/secret' });
  assert.equal(offHost.isError, true);
  assert.match(offHost.text, /outside/i);

  const missing = await call('read_request', { path: 'api/v1/not_a_real_endpoint' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /404/);
});

test('config parsing rejects malformed lines, unknown keys and invalid addresses', async () => {
  assert.throws(() => parseEnvSource('PROMETHEUS_ADDRESS http://localhost:9090', 'test'), /KEY=VALUE/);
  assert.throws(() => parseEnvSource('UNKNOWN_KEY=1', 'test'), /unknown setting/);

  const saved = snapshotEnv();
  const dir = temporaryDirectory();
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('PROMETHEUS_')) delete process.env[key];
    }
    const f1 = writeEnvFile(path.join(dir, 'a.env'), { PROMETHEUS_ADDRESS: '127.0.0.1:19090/' });
    assert.equal(loadConfig({ envFile: f1 }).address, 'http://127.0.0.1:19090');

    const badScheme = writeEnvFile(path.join(dir, 'bad1.env'), { PROMETHEUS_ADDRESS: 'ftp://127.0.0.1:9090' });
    assert.throws(() => loadConfig({ envFile: badScheme }), /http:\/\/ or https:\/\//);

    const badQuery = writeEnvFile(path.join(dir, 'bad2.env'), { PROMETHEUS_ADDRESS: 'http://127.0.0.1:9090?a=1' });
    assert.throws(() => loadConfig({ envFile: badQuery }), /query string/);

    assert.throws(() => loadConfig({ envFile: path.join(dir, 'nope.env') }), /does not exist/);
  } finally {
    restoreEnv(saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--env-file, env block alone, --check and CLI error handling work end-to-end', async () => {
  const { address, username, password } = target();
  const dir = temporaryDirectory();
  const envFile = writeEnvFile(path.join(dir, 'custom.env'), {
    PROMETHEUS_ADDRESS: address,
    PROMETHEUS_USERNAME: username,
    PROMETHEUS_PASSWORD: password,
  });
  try {
    // --check with --env-file
    const ok = spawnSync(process.execPath, [entry, '--env-file', envFile, '--check'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /已连接 Prometheus/);
    assert.ok(ok.stdout.includes(realpathSync(envFile)) || ok.stdout.includes(envFile));

    // --check against closed port fails cleanly
    const deadPort = await unusedPort();
    const dead = spawnSync(process.execPath, [entry, '--check'], {
      env: { PATH: process.env.PATH ?? '', PROMETHEUS_ADDRESS: `http://127.0.0.1:${deadPort}` },
      encoding: 'utf8',
    });
    assert.notEqual(dead.status, 0);
    assert.match(dead.stderr, /连接失败/);

    // Unknown CLI switch fails cleanly
    const badArg = spawnSync(process.execPath, [entry, '--bogus'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.notEqual(badArg.status, 0);
    assert.match(badArg.stderr, /unknown option/);

    // Server works with bare env block alone (no .env file via --env-file pointing to empty file, or env overriding)
    const emptyFile = writeEnvFile(path.join(dir, 'empty.env'), {});
    const { client, transport } = await startServer({
      args: ['--env-file', emptyFile],
      bareEnv: {
        PATH: process.env.PATH ?? '',
        PROMETHEUS_ADDRESS: address,
        ...(username ? { PROMETHEUS_USERNAME: username } : {}),
        ...(password ? { PROMETHEUS_PASSWORD: password } : {}),
      },
    });
    try {
      const res = await callerFor(client)('query', { query: '1' });
      assert.equal(res.isError, false, res.text);
      assert.equal(res.json.value, '1');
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
