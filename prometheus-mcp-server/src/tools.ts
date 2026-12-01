import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {Config} from './config.js';
import {cap, formatMatrix, formatVector, labelLine, type LabelSet, MAX_POINTS, MAX_SERIES} from './format.js';
import {decode, Failure, failureOf, Http, type Query, type Reply} from './http.js';
import {iso, niceStep, parseDuration, parseInstant, resolveRange, toDuration} from './time.js';

const SERVICE = 'Prometheus';
/** Prometheus refuses a range query that asks for more values per series than this. */
const MAX_POINTS_PER_SERIES = 11_000;
/** One query may span at most this; wider ranges are refused before anything is sent. */
const MAX_RANGE_SECONDS = 30 * 86_400;
/** Largest result, as JSON, that is handed back; anything bigger is refused with a hint. */
const MAX_RESULT_CHARS = 100_000;
/** Requests that read with GET but change the server: not available to the generic tool. */
const SIDE_EFFECTS = ['/-/reload', '/-/quit'];

export const INSTRUCTIONS = `Prometheus metrics through eleven tools.
1. query gives the current value of a PromQL expression, query_range its values over a time range, series the series that match label selectors.
2. labels, label_values and metadata show what there is to query: label names, the values of one label, and the type and help text of metrics. Start there when the metric or label names are not known.
3. targets shows what is scraped and whether it is up; alerts the firing and pending alerts; rules the recording and alerting rules; status the server itself.
4. Times are RFC 3339 or Unix seconds, and "now" or "now-15m" work too. A lookback such as "15m" or "2d" selects a range that ends now; its default is 1h.
5. Results are capped: at most \`limit\` series and \`points\` values per series, and \`truncated\` says when something was left out. Narrow the query or the range then.
6. Values are strings exactly as Prometheus reports them, including "NaN" and "+Inf". No series means nothing matched.
7. read_request runs any GET against the Prometheus API for what the other tools do not cover.`;

type Sample = { metric: LabelSet; value: [number, string] };
type MatrixSeries = { metric: LabelSet; values: [number, string][] };
interface Instant {
  resultType: string;
  result: unknown;
}
interface Envelope {
  status: string;
  data?: unknown;
  error?: unknown;
  errorType?: unknown;
  warnings?: unknown;
}
interface Target {
  labels?: LabelSet;
  discoveredLabels?: LabelSet;
  scrapeUrl?: string;
  health?: string;
  lastError?: string;
  lastScrape?: string;
  lastScrapeDuration?: number;
}
interface Alert {
  labels?: LabelSet;
  annotations?: Record<string, string>;
  state?: string;
  activeAt?: string;
  value?: string;
}
interface Rule {
  name?: string;
  query?: string;
  health?: string;
  lastEvaluation?: string;
  evaluationTime?: number;
  type?: string;
  state?: string;
  duration?: number;
  labels?: LabelSet;
  annotations?: Record<string, string>;
  alerts?: Alert[];
}
interface RuleGroup {
  name?: string;
  file?: string;
  interval?: number;
  rules?: Rule[];
}

export interface ToolContext {
  api: Api;
}

/** The Prometheus API with its envelope taken off: `{status, data}` on success, an error otherwise. */
export class Api {
  private readonly http: Http;

  constructor(readonly config: Config) {
    this.http = new Http(config, SERVICE);
  }

  async get(path: string, query: Query = {}): Promise<{ data: unknown; warnings?: string[] }> {
    const reply = await this.http.get(`api/v1/${path}`, query);
    const body = this.envelope(reply, path);
    if (body.status === 'error') {
      throw failureOf(
        reply,
        path,
        SERVICE,
        `${String(body.error ?? 'unknown error')}${body.errorType ? ` (${String(body.errorType)})` : ''}`,
      );
    }
    if (body.status !== 'success' || body.data === undefined) {
      throw failureOf(reply, path, SERVICE, 'the answer was not in the expected form');
    }
    return { data: body.data, ...(Array.isArray(body.warnings) && body.warnings.length ? { warnings: body.warnings.map(String) } : {}) };
  }

  /** For the generic tool: any path, with the envelope recognised where Prometheus sends one. */
  async any(path: string, query: Query = {}): Promise<{ status: number; body: unknown }> {
    const reply = await this.http.get(path, query);
    if (/json/i.test(reply.contentType)) {
      const body = this.envelope(reply, path);
      if (body.status === 'error') {
        throw failureOf(
          reply,
          path,
          SERVICE,
          `${String(body.error ?? 'unknown error')}${body.errorType ? ` (${String(body.errorType)})` : ''}`,
        );
      }
      // Success inside the envelope is unwrapped; any other JSON is passed on as it is.
      const data = body.status === 'success' ? body.data : body;
      return { status: reply.status, body: data };
    }
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    return { status: reply.status, body: decode(reply) };
  }

  private envelope(reply: Reply, path: string): Envelope {
    let body: Envelope;
    try {
      body = JSON.parse(reply.body.toString('utf8')) as Envelope;
    } catch {
      throw failureOf(reply, path, SERVICE);
    }
    if (reply.status >= 400) {
      throw failureOf(
        reply,
        path,
        SERVICE,
        `${String(body.error ?? plainOf(reply))}${body.errorType ? ` (${String(body.errorType)})` : ''}`,
      );
    }
    return body;
  }
}

function plainOf(reply: Reply): string {
  return reply.body.toString('utf8').replace(/\s+/g, ' ').trim();
}

function text(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cuts long text and says how much is missing. */
function clip(content: string, maxChars: number): string {
  return content.length > maxChars ? `${content.slice(0, maxChars)}…[${content.length - maxChars} more chars]` : content;
}

/** An instant query: a vector, a range vector, or a scalar or string. */
function instant(data: Instant, limit: number): Record<string, unknown> {
  if (data.resultType === 'vector') return { result_type: 'vector', ...formatVector(data.result as Sample[], limit) };
  if (data.resultType === 'matrix') return { result_type: 'matrix', ...formatMatrix(data.result as MatrixSeries[], limit, MAX_POINTS) };
  const [timestamp, value] = (data.result as [number, string] | undefined) ?? [];
  return { result_type: data.resultType, value: value ?? null, time: timestamp ? iso(timestamp) : null };
}

function describeAlert(alert: Alert): Record<string, unknown> {
  const { alertname, ...labels } = alert.labels ?? {};
  return {
    name: alertname ?? '',
    state: alert.state,
    labels,
    annotations: alert.annotations ?? {},
    active_at: alert.activeAt,
    value: alert.value,
  };
}

function describeTarget(target: Target): Record<string, unknown> {
  const shown: Record<string, unknown> = {
    job: target.labels?.job ?? target.discoveredLabels?.job,
    instance: target.labels?.instance ?? target.discoveredLabels?.__address__,
    url: target.scrapeUrl,
    health: target.health ?? 'unknown',
  };
  if (target.labels && Object.keys(target.labels).length > 0) shown.labels = target.labels;
  if (target.lastError) shown.last_error = target.lastError;
  if (target.lastScrape) shown.last_scrape = target.lastScrape;
  if (typeof target.lastScrapeDuration === 'number') shown.scrape_duration_ms = Math.round(target.lastScrapeDuration * 1000);
  return shown;
}

/** Query values for the generic tool: anything but an object, which cannot be one parameter. */
function queryOf(query: Record<string, unknown> | undefined): Query {
  const result: Query = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      if (!value.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) {
        throw new Error(`Query parameter "${key}" must hold strings, numbers or booleans.`);
      }
      result[key] = value.map(String);
    } else if (['string', 'number', 'boolean'].includes(typeof value)) {
      result[key] = String(value);
    } else {
      throw new Error(`Query parameter "${key}" must be a string, a number, a boolean or an array of those.`);
    }
  }
  return result;
}

const rangeParams = {
  lookback: z
    .string()
    .optional()
    .describe('How far back to look, such as "15m", "1h" or "2d"; "1h" by default. Ignored when both start and end are given.'),
  start: z.string().optional().describe('Start of the range: RFC 3339 (2026-11-24T10:00:00Z), Unix seconds, "now" or "now-15m".'),
  end: z.string().optional().describe('End of the range; now by default.'),
};
const matchParam = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  .describe('Label selector(s), such as up or {job="prometheus", up="0"}; several narrow to the series that match all of them.');
const limitParam = z.number().int().min(1).max(MAX_SERIES).default(100).describe('Maximum number of series to return.');

export function registerTools(server: McpServer, { api }: ToolContext): void {
  // A tool callback must not throw into the SDK: every failure becomes a message the model can act on.
  const guard = async (body: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    try {
      return await body();
    } catch (error) {
      return failure(describeError(error));
    }
  };

  /** Refuses results that would flood the model's context. */
  const present = (payload: unknown): CallToolResult => {
    const size = JSON.stringify(payload).length;
    if (size > MAX_RESULT_CHARS) {
      return failure(
        `The result is too large to return (${Math.round(size / 1024)} KB). Lower \`limit\` or \`points\`, or narrow the query.`,
      );
    }
    return text(payload);
  };

  const rangeOf = (input: { lookback?: string; start?: string; end?: string }) =>
    resolveRange(input, { lookback: '1h', maxSeconds: MAX_RANGE_SECONDS });

  // ---- querying ----

  server.registerTool(
    'query',
    {
      title: 'Run an instant PromQL query',
      description:
        'Evaluate a PromQL expression at one point in time (now by default) and return one value per series with its labels. ' +
        'For values over time use query_range. Values are strings as Prometheus reports them, including "NaN" and "+Inf"; no series means nothing matched.',
      inputSchema: {
        query: z.string().min(1).describe('The PromQL expression, e.g. up, sum by (job) (rate(http_requests_total[5m])) or up == 0.'),
        time: z.string().optional().describe('When to evaluate: RFC 3339, Unix seconds, "now" or "now-15m". Now by default.'),
        limit: limitParam,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, time, limit }) =>
      guard(async () => {
        const { data, warnings } = await api.get('query', { query, time: time === undefined ? undefined : parseInstant(time) });
        return present({ ...instant(data as Instant, limit), ...(warnings ? { warnings } : {}) });
      }),
  );

  server.registerTool(
    'query_range',
    {
      title: 'Run a PromQL query over a time range',
      description:
        'Evaluate a PromQL expression at regular steps over a time range and return the values of each series over time. ' +
        'The step is chosen so that there are about `points` values unless `step` is given. Missing values (gaps) are left out, as Prometheus does.',
      inputSchema: {
        query: z.string().min(1).describe('The PromQL expression.'),
        ...rangeParams,
        step: z
          .string()
          .optional()
          .describe('Distance between values, such as "30s" or "5m". Chosen from the range and `points` by default.'),
        points: z
          .number()
          .int()
          .min(1)
          .max(MAX_POINTS)
          .default(60)
          .describe('About how many values per series to aim for when the step is not given.'),
        limit: limitParam,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, lookback, start, end, step, points, limit }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const stepSeconds = step === undefined ? niceStep(range.end - range.start, points) : parseDuration(step);
        if (stepSeconds <= 0) throw new Error(`step must be positive, got "${step}".`);
        const perSeries = Math.floor((range.end - range.start) / stepSeconds) + 1;
        if (perSeries > MAX_POINTS_PER_SERIES) {
          throw new Failure(
            `The range with step ${toDuration(stepSeconds)} asks for ${perSeries.toLocaleString('en-US')} values per series, more than the ${MAX_POINTS_PER_SERIES.toLocaleString('en-US')} Prometheus allows. Use a larger step or a shorter range.`,
            'api',
          );
        }
        const { data, warnings } = await api.get('query_range', { query, start: range.start, end: range.end, step: stepSeconds });
        return present({
          result_type: 'matrix',
          start: iso(range.start),
          end: iso(range.end),
          step: toDuration(stepSeconds),
          ...formatMatrix((data as Instant).result as MatrixSeries[], limit, MAX_POINTS),
          ...(warnings ? { warnings } : {}),
        });
      }),
  );

  // ---- what there is to query ----

  server.registerTool(
    'series',
    {
      title: 'Find series by label selectors',
      description: 'List the label sets of the time series that match label selectors within a time range, sorted by labels.',
      inputSchema: {
        match: matchParam,
        ...rangeParams,
        limit: z.number().int().min(1).max(5000).default(500).describe('Maximum number of series to return.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ match, lookback, start, end, limit }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const { data } = await api.get('series', { 'match[]': match, start: range.start, end: range.end });
        const sorted = (Array.isArray(data) ? (data as LabelSet[]) : []).map((labels) =>
          Object.fromEntries(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1))),
        );
        sorted.sort((a, b) => (labelLine(a) < labelLine(b) ? -1 : 1));
        const page = cap(sorted, limit);
        return present({ start: iso(range.start), end: iso(range.end), total: page.total, truncated: page.truncated, series: page.items });
      }),
  );

  server.registerTool(
    'labels',
    {
      title: 'List label names',
      description: 'List the label names that exist in a time range, optionally only those of series that match label selectors.',
      inputSchema: { match: matchParam.optional(), ...rangeParams },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ match, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const { data } = await api.get('labels', { 'match[]': match, start: range.start, end: range.end });
        const names = Array.isArray(data) ? ((data as unknown[]).map(String) as string[]) : [];
        return present({ start: iso(range.start), end: iso(range.end), total: names.length, labels: names });
      }),
  );

  server.registerTool(
    'label_values',
    {
      title: 'List the values of a label',
      description:
        'List the values a label takes in a time range, optionally only for series that match label selectors. Use __name__ for the metric names.',
      inputSchema: {
        label: z.string().min(1).describe('The label, e.g. job, instance, or __name__ for metric names.'),
        match: matchParam.optional(),
        ...rangeParams,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ label, match, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const { data } = await api.get(`label/${encodeURIComponent(label)}/values`, {
          'match[]': match,
          start: range.start,
          end: range.end,
        });
        const values = Array.isArray(data) ? ((data as unknown[]).map(String) as string[]) : [];
        return present({ label, start: iso(range.start), end: iso(range.end), total: values.length, values });
      }),
  );

  server.registerTool(
    'metadata',
    {
      title: 'Describe metrics',
      description: 'Show the type, help text and unit of metrics: of one metric by name, or of some metrics when no name is given.',
      inputSchema: {
        metric: z.string().min(1).optional().describe('Metric name such as up, or part of one to look for.'),
        limit: z.number().int().min(1).max(500).default(50).describe('How many metrics to return when no exact name is given.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ metric, limit }) =>
      guard(async () => {
        type MetaEntry = { type?: string; help?: string; unit?: string };
        const formatEntries = (entries: MetaEntry[] | undefined) => {
          const entry = Array.isArray(entries) ? (entries[0] ?? {}) : {};
          return { type: entry.type ?? '', help: entry.help ?? '', ...(entry.unit ? { unit: entry.unit } : {}) };
        };
        if (metric !== undefined) {
          const exact = ((await api.get('metadata', { metric })).data ?? {}) as Record<string, MetaEntry[]>;
          if (Object.keys(exact).length > 0) {
            return present({
              metrics: Object.fromEntries(Object.entries(exact).map(([name, entries]) => [name, formatEntries(entries)])),
              shown: Object.keys(exact).length,
            });
          }
          // Fall back to substring search when the caller passed part of a metric name.
          const all = ((await api.get('metadata')).data ?? {}) as Record<string, MetaEntry[]>;
          const needle = metric.toLowerCase();
          const matched = Object.keys(all)
            .filter((name) => name.toLowerCase().includes(needle))
            .sort();
          const page = cap(matched, limit);
          return present({
            metrics: Object.fromEntries(page.items.map((name) => [name, formatEntries(all[name])])),
            shown: page.items.length,
            total: page.total,
            truncated: page.truncated,
          });
        }
        const all = ((await api.get('metadata', { limit })).data ?? {}) as Record<string, MetaEntry[]>;
        const names = Object.keys(all).sort();
        return present({
          metrics: Object.fromEntries(names.map((name) => [name, formatEntries(all[name])])),
          shown: names.length,
        });
      }),
  );

  // ---- the server and its scrape jobs ----

  server.registerTool(
    'targets',
    {
      title: 'List scrape targets',
      description: 'List what Prometheus scrapes with its labels, scrape URL, health and last error, plus how many are up and down.',
      inputSchema: { state: z.enum(['active', 'dropped', 'any']).optional().describe('active (the default), dropped, or any for both.') },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ state }) =>
      guard(async () => {
        const { data } = await api.get('targets', state !== undefined && state !== 'any' ? { state } : {});
        const targets = (data ?? {}) as { activeTargets?: Target[]; droppedTargets?: Target[] };
        const active = (targets.activeTargets ?? []).map(describeTarget);
        const dropped = (targets.droppedTargets ?? []).map(describeTarget);
        const count = (health: string) => active.filter((target) => target.health === health).length;
        const page = cap(active, 200);
        const pageDropped = cap(dropped, 200);
        const includeDropped = state === 'dropped' || state === 'any';
        return present({
          state: state ?? 'active',
          summary: { up: count('up'), down: count('down'), unknown: count('unknown') },
          total: page.total,
          truncated: page.truncated,
          targets: page.items,
          ...(includeDropped
            ? { dropped_total: pageDropped.total, dropped_truncated: pageDropped.truncated, dropped_targets: pageDropped.items }
            : {}),
        });
      }),
  );

  server.registerTool(
    'alerts',
    {
      title: 'List alerts',
      description:
        'List the firing and pending alerts with their labels, annotations, since when they are active and the value that triggered them.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    () =>
      guard(async () => {
        const { data } = await api.get('alerts');
        const described = ((data as { alerts?: Alert[] } | undefined)?.alerts ?? [])
          .map(describeAlert)
          .sort((a, b) => (a.state === b.state ? String(a.name).localeCompare(String(b.name)) : a.state === 'firing' ? -1 : 1));
        const page = cap(described, 200);
        return present({
          total: page.total,
          firing: described.filter((alert) => alert.state === 'firing').length,
          pending: described.filter((alert) => alert.state === 'pending').length,
          truncated: page.truncated,
          alerts: page.items,
        });
      }),
  );

  server.registerTool(
    'rules',
    {
      title: 'List recording and alerting rules',
      description:
        'List the rule groups with their rules, whether each evaluated without error, and the alerts that an alerting rule raises.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    () =>
      guard(async () => {
        const { data } = await api.get('rules');
        const groups = ((data as { groups?: RuleGroup[] } | undefined)?.groups ?? []).map((group) => ({
          name: group.name ?? '',
          file: group.file ?? '',
          ...(group.interval ? { interval: toDuration(group.interval) } : {}),
          rules: (group.rules ?? []).map((rule) => ({
            name: rule.name ?? '',
            type: rule.type ?? '',
            query: rule.query ?? '',
            health: rule.health ?? '',
            last_evaluation: rule.lastEvaluation,
            evaluation_ms: typeof rule.evaluationTime === 'number' ? Math.round(rule.evaluationTime * 1000) : undefined,
            ...(rule.state ? { state: rule.state } : {}),
            ...(rule.duration ? { for: toDuration(rule.duration) } : {}),
            ...(rule.labels && Object.keys(rule.labels).length ? { labels: rule.labels } : {}),
            ...(rule.annotations && Object.keys(rule.annotations).length ? { annotations: rule.annotations } : {}),
            ...(rule.alerts?.length
              ? {
                  alert_count: rule.alerts.length,
                  alerts: rule.alerts.slice(0, 20).map(describeAlert),
                  ...(rule.alerts.length > 20 ? { alerts_truncated: true } : {}),
                }
              : {}),
          })),
        }));
        return present({ groups });
      }),
  );

  server.registerTool(
    'status',
    {
      title: 'Show the state of the Prometheus server',
      description:
        'Show the version, start time, storage retention and series counts of the server, or one section in full: config (the YAML), flags, tsdb (cardinality), walreplay or runtime.',
      inputSchema: {
        section: z.enum(['summary', 'runtime', 'config', 'flags', 'tsdb', 'walreplay']).optional().describe('summary by default.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ section }) =>
      guard(async () => {
        if (section === 'config') {
          const { data } = await api.get('status/config');
          return present({ config: clip(String((data as { yaml?: string } | undefined)?.yaml ?? ''), 20_000) });
        }
        if (section === 'flags' || section === 'tsdb' || section === 'walreplay') {
          const { data } = await api.get(`status/${section}`);
          return present({ [section]: data });
        }
        const build = (await api.get('status/buildinfo')).data as Record<string, string>;
        const runtime = (await api.get('status/runtimeinfo')).data as Record<string, unknown>;
        if (section === 'runtime') return present({ build, runtime });
        const tsdb = (await api.get('status/tsdb')).data as Record<string, unknown>;
        const top = (name: string) => (Array.isArray(tsdb[name]) ? (tsdb[name] as unknown[]).slice(0, 10) : []);
        const started = Date.parse(String(runtime.startTime ?? ''));
        return present({
          build: { version: build.version, revision: build.revision, go_version: build.goVersion },
          runtime: {
            started_at: runtime.startTime,
            uptime: Number.isNaN(started) ? undefined : toDuration(Math.max(0, Math.round(Date.now() / 1000 - started / 1000))),
            storage_retention: runtime.storageRetention,
            config_reloaded: runtime.reloadConfigSuccess,
            last_config_change: runtime.lastConfigTime,
            corruption_count: runtime.corruptionCount,
          },
          head: tsdb.headStats,
          top_series_by_metric: top('seriesCountByMetricName'),
          top_label_values: top('labelValueCountByLabelName'),
        });
      }),
  );

  // ---- everything else ----

  server.registerTool(
    'read_request',
    {
      title: 'Send a GET request to the Prometheus API',
      description:
        'Send a GET request to any path of the Prometheus API and return what it answers, for what the other tools do not cover: ' +
        "query_exemplars, targets/metadata, federate, the server's own /metrics, health and readiness. " +
        'Answers inside the usual {status, data} envelope are unwrapped, other JSON stays as it is, and text is returned as text.',
      inputSchema: {
        path: z.string().min(1).describe('Path, e.g. "api/v1/query_exemplars", "/metrics" or "/-/healthy".'),
        query: z.record(z.string(), z.unknown()).optional().describe('Query parameters; an array becomes a repeated parameter.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ path, query }) =>
      guard(async () => {
        const target = `/${path.replace(/^\/+/, '')}`;
        const normalized = target.split(/[?#]/, 1)[0]!.replace(/\/+$/, '').toLowerCase();
        if (SIDE_EFFECTS.includes(normalized)) {
          return failure(`"${path}" reloads or stops the server, which is not a read; it is not available here.`);
        }
        const reply = await api.any(target, queryOf(query));
        return present(reply);
      }),
  );
}
