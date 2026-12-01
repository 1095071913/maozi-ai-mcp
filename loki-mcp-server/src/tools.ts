import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {Config} from './config.js';
import {
    cap,
    formatMatrix,
    formatStreams,
    formatVector,
    labelLine,
    type LabelSet,
    MAX_POINTS,
    MAX_SERIES,
    type RawStream,
} from './format.js';
import {decode, failureOf, Http, type Query, type Reply} from './http.js';
import {iso, parseDuration, parseInstant, resolveRange, toNs} from './time.js';

const SERVICE = 'Loki';
/** One query may span at most this; wider ranges are refused before anything is sent. */
const MAX_RANGE_SECONDS = 30 * 86_400;
/** Largest result, as JSON, that is handed back; anything bigger is refused with a hint. */
const MAX_RESULT_CHARS = 100_000;
/** GET paths on Loki that flush or shut down ingesters instead of reading. */
const SIDE_EFFECTS = ['/flush', '/ingester/flush_shutdown', '/ingester/shutdown'];

export const INSTRUCTIONS = `Loki logs and log-derived metrics through eight tools.
1. query runs a LogQL query over a time range: log queries return matching streams and lines (newest first by default), and metric queries (rate, count_over_time, sum by ...) return time series.
2. query_instant evaluates a metric LogQL expression at one point in time (now by default). Do not use it for raw log selectors — use query instead.
3. labels, label_values, series and index_stats show what log streams exist before writing a LogQL filter.
4. status shows the Loki build version, readiness, YAML config, or ruler rules and alerts.
5. Times are RFC 3339, Unix seconds, "now" or "now-15m". A lookback such as "15m" or "2d" ends now; its default is 1h.
6. Log queries return at most \`limit\` lines (default 100) and clip individual lines beyond \`max_line_chars\`. Narrow the selector or range when hitting caps.
7. read_request runs any GET against the Loki API for endpoints the other tools do not cover.`;

type Sample = { metric: LabelSet; value: [number, string] };
type MatrixSeries = { metric: LabelSet; values: [number, string][] };
interface LokiQueryData {
  resultType: string;
  result: unknown;
  stats?: {
    summary?: {
      totalLinesProcessed?: number;
      totalBytesProcessed?: number;
      execTime?: number;
      totalEntriesReturned?: number;
    };
  };
}
interface Envelope {
  status?: string;
  data?: unknown;
  error?: unknown;
  errorType?: unknown;
}

export interface ToolContext {
  api: Api;
}

/** The Loki HTTP API: handles both `{status, data}` envelopes and plain JSON/text endpoints. */
export class Api {
  private readonly http: Http;

  constructor(readonly config: Config) {
    this.http = new Http(config, SERVICE);
  }

  /** Calls `/loki/api/v1/<path>` expecting the standard `{status:"success", data}` envelope. */
  async get(path: string, query: Query = {}): Promise<unknown> {
    const reply = await this.http.get(`loki/api/v1/${path}`, query);
    return this.unwrap(reply, `loki/api/v1/${path}`);
  }

  /** Calls any path expecting JSON (plain or wrapped) without requiring `/loki/api/v1/`. */
  async json(path: string, query: Query = {}): Promise<unknown> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    let parsed: unknown;
    try {
      parsed = JSON.parse(reply.body.toString('utf8'));
    } catch {
      throw failureOf(reply, path, SERVICE);
    }
    if (parsed && typeof parsed === 'object' && 'status' in parsed) {
      const env = parsed as Envelope;
      if (env.status === 'error') {
        throw failureOf(
          reply,
          path,
          SERVICE,
          `${String(env.error ?? 'unknown error')}${env.errorType ? ` (${String(env.errorType)})` : ''}`,
        );
      }
      if (env.status === 'success' && env.data !== undefined) return env.data;
    }
    return parsed;
  }

  /** Calls any path returning plain text (e.g. `/ready`, `/config`). */
  async text(path: string, query: Query = {}): Promise<string> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    return reply.body.toString('utf8');
  }

  /** For the generic tool: any path, unwrapping `{status:"success", data}` where Loki sends one. */
  async any(path: string, query: Query = {}): Promise<{ status: number; body: unknown }> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    if (/json/i.test(reply.contentType)) {
      const parsed = decode(reply);
      if (parsed && typeof parsed === 'object' && 'status' in parsed) {
        const env = parsed as Envelope;
        if (env.status === 'error') {
          throw failureOf(
            reply,
            path,
            SERVICE,
            `${String(env.error ?? 'unknown error')}${env.errorType ? ` (${String(env.errorType)})` : ''}`,
          );
        }
        if (env.status === 'success' && env.data !== undefined) {
          return { status: reply.status, body: env.data };
        }
      }
      return { status: reply.status, body: parsed };
    }
    return { status: reply.status, body: decode(reply) };
  }

  private unwrap(reply: Reply, path: string): unknown {
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    let body: Envelope;
    try {
      body = JSON.parse(reply.body.toString('utf8')) as Envelope;
    } catch {
      throw failureOf(reply, path, SERVICE);
    }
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
    return body.data;
  }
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

function clip(content: string, maxChars: number): string {
  return content.length > maxChars ? `${content.slice(0, maxChars)}…[${content.length - maxChars} more chars]` : content;
}

function summarizeStats(data: LokiQueryData): Record<string, unknown> | undefined {
  const s = data.stats?.summary;
  if (!s) return undefined;
  return {
    lines_processed: s.totalLinesProcessed,
    bytes_processed: s.totalBytesProcessed,
    entries_returned: s.totalEntriesReturned,
    exec_time_ms: typeof s.execTime === 'number' ? Math.round(s.execTime * 1000) : undefined,
  };
}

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
    .describe('How far back to look, such as "15m", "1h" or "2d"; "1h" by default. Ignored when start is given.'),
  start: z.string().optional().describe('Start of the range: RFC 3339, Unix seconds, "now" or "now-15m".'),
  end: z.string().optional().describe('End of the range; now by default.'),
};

export function registerTools(server: McpServer, { api }: ToolContext): void {
  const guard = async (body: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    try {
      return await body();
    } catch (error) {
      return failure(describeError(error));
    }
  };

  const present = (payload: unknown): CallToolResult => {
    const size = JSON.stringify(payload).length;
    if (size > MAX_RESULT_CHARS) {
      return failure(
        `The result is too large to return (${Math.round(size / 1024)} KB). Lower \`limit\` or \`max_line_chars\`, or narrow the query.`,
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
      title: 'Run a LogQL query over a time range',
      description:
        'Execute a LogQL query over a time range. Works for both log queries (e.g. `{job="app"} |= "error"`) and metric queries ' +
        '(e.g. `sum by (level) (count_over_time({job="app"}[5m]))`). Log queries return newest lines first by default.',
      inputSchema: {
        query: z.string().min(1).describe('LogQL expression, e.g. `{job="app"} |= "ERROR"` or `rate({job="app"}[5m])`.'),
        ...rangeParams,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe('Max log lines (for log queries) or max series (for metric queries).'),
        direction: z
          .enum(['backward', 'forward'])
          .default('backward')
          .describe('Log order: backward (newest first, default) or forward (oldest first).'),
        step: z.string().optional().describe('Step for metric queries, e.g. "1m" or "30s". Ignored for log queries.'),
        max_line_chars: z
          .number()
          .int()
          .min(80)
          .max(10_000)
          .default(2000)
          .describe('Maximum characters kept per log line before clipping.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, lookback, start, end, limit, direction, step, max_line_chars }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const stepSeconds = step === undefined ? undefined : parseDuration(step);
        if (stepSeconds !== undefined && stepSeconds <= 0) throw new Error(`step must be positive, got "${step}".`);
        const data = (await api.get('query_range', {
          query,
          start: toNs(range.start),
          end: toNs(range.end),
          limit,
          direction,
          step: stepSeconds,
        })) as LokiQueryData;
        const stats = summarizeStats(data);
        if (data.resultType === 'streams') {
          const formatted = formatStreams((data.result as RawStream[]) ?? [], max_line_chars);
          return present({
            result_type: 'streams',
            start: iso(range.start),
            end: iso(range.end),
            direction,
            ...formatted,
            limit_reached: formatted.line_count >= limit,
            ...(stats ? { stats } : {}),
          });
        }
        if (data.resultType === 'matrix') {
          return present({
            result_type: 'matrix',
            start: iso(range.start),
            end: iso(range.end),
            ...formatMatrix((data.result as MatrixSeries[]) ?? [], Math.min(limit, MAX_SERIES), MAX_POINTS),
            ...(stats ? { stats } : {}),
          });
        }
        if (data.resultType === 'vector') {
          return present({
            result_type: 'vector',
            start: iso(range.start),
            end: iso(range.end),
            ...formatVector((data.result as Sample[]) ?? [], Math.min(limit, MAX_SERIES)),
            ...(stats ? { stats } : {}),
          });
        }
        return present({ result_type: data.resultType, result: data.result, ...(stats ? { stats } : {}) });
      }),
  );

  server.registerTool(
    'query_instant',
    {
      title: 'Evaluate a metric LogQL query at one point in time',
      description:
        'Evaluate an instant LogQL metric query (such as `sum by (level) (count_over_time({job="app"}[1h]))`) at a single timestamp (now by default). ' +
        'For raw log lines use `query` instead.',
      inputSchema: {
        query: z.string().min(1).describe('Metric LogQL expression.'),
        time: z.string().optional().describe('Evaluation timestamp: RFC 3339, Unix seconds, "now" or "now-15m". Now by default.'),
        limit: z.number().int().min(1).max(MAX_SERIES).default(100).describe('Maximum number of series to return.'),
        direction: z.enum(['backward', 'forward']).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, time, limit, direction }) =>
      guard(async () => {
        const data = (await api.get('query', {
          query,
          time: time === undefined ? undefined : toNs(parseInstant(time)),
          limit,
          direction,
        })) as LokiQueryData;
        const stats = summarizeStats(data);
        if (data.resultType === 'vector') {
          return present({ result_type: 'vector', ...formatVector((data.result as Sample[]) ?? [], limit), ...(stats ? { stats } : {}) });
        }
        if (data.resultType === 'streams') {
          return present({
            result_type: 'streams',
            ...formatStreams((data.result as RawStream[]) ?? [], 2000),
            ...(stats ? { stats } : {}),
          });
        }
        if (data.resultType === 'scalar') {
          const [timestamp, value] = (data.result as [number, string] | undefined) ?? [];
          return present({
            result_type: 'scalar',
            value: value ?? null,
            time: timestamp ? iso(timestamp) : null,
            ...(stats ? { stats } : {}),
          });
        }
        return present({ result_type: data.resultType, result: data.result, ...(stats ? { stats } : {}) });
      }),
  );

  // ---- discovery ----

  server.registerTool(
    'labels',
    {
      title: 'List label names',
      description: 'List the label names that exist in Loki within a time range, optionally filtered by a stream selector.',
      inputSchema: {
        query: z.string().min(1).optional().describe('Optional stream selector, e.g. `{job="app"}`.'),
        ...rangeParams,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const data = await api.get('labels', { query, start: toNs(range.start), end: toNs(range.end) });
        const names = Array.isArray(data) ? (data as unknown[]).map(String) : [];
        return present({ start: iso(range.start), end: iso(range.end), total: names.length, labels: names });
      }),
  );

  server.registerTool(
    'label_values',
    {
      title: 'List values of a label',
      description: 'List the values a label takes within a time range, optionally filtered by a stream selector.',
      inputSchema: {
        label: z.string().min(1).describe('Label name, e.g. job, service, level.'),
        query: z.string().min(1).optional().describe('Optional stream selector, e.g. `{job="app"}`.'),
        ...rangeParams,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ label, query, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const data = await api.get(`label/${encodeURIComponent(label)}/values`, { query, start: toNs(range.start), end: toNs(range.end) });
        const values = Array.isArray(data) ? (data as unknown[]).map(String) : [];
        return present({ label, start: iso(range.start), end: iso(range.end), total: values.length, values });
      }),
  );

  server.registerTool(
    'series',
    {
      title: 'List matching log streams',
      description: 'List the label sets of log streams that match one or more stream selectors in a time range.',
      inputSchema: {
        match: z
          .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
          .optional()
          .describe('Optional stream selector(s), e.g. `{job="app"}`.'),
        ...rangeParams,
        limit: z.number().int().min(1).max(5000).default(500).describe('Maximum number of streams to return.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ match, lookback, start, end, limit }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const data = await api.get('series', { 'match[]': match, start: toNs(range.start), end: toNs(range.end) });
        const sorted = (Array.isArray(data) ? (data as LabelSet[]) : []).map((labels) =>
          Object.fromEntries(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1))),
        );
        sorted.sort((a, b) => (labelLine(a) < labelLine(b) ? -1 : 1));
        const page = cap(sorted, limit);
        return present({ start: iso(range.start), end: iso(range.end), total: page.total, truncated: page.truncated, series: page.items });
      }),
  );

  server.registerTool(
    'index_stats',
    {
      title: 'Show index statistics for a selector',
      description: 'Return the number of streams, chunks, entries and bytes indexed for a LogQL stream selector over a time range.',
      inputSchema: {
        query: z.string().min(1).describe('Stream selector, e.g. `{job="app"}`.'),
        ...rangeParams,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ query, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const stats = await api.json('loki/api/v1/index/stats', { query, start: toNs(range.start), end: toNs(range.end) });
        return present({ query, start: iso(range.start), end: iso(range.end), stats });
      }),
  );

  // ---- server state ----

  server.registerTool(
    'status',
    {
      title: 'Show Loki status, config, rules or alerts',
      description: 'Show Loki build info and readiness (summary), the server YAML config, or ruler rules and alerts.',
      inputSchema: {
        section: z.enum(['summary', 'config', 'rules', 'alerts']).optional().describe('summary by default.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ section }) =>
      guard(async () => {
        if (section === 'config') {
          const yaml = await api.text('config');
          return present({ config: clip(yaml, 20_000) });
        }
        if (section === 'rules') {
          const data = await api.json('prometheus/api/v1/rules');
          return present({ rules: data });
        }
        if (section === 'alerts') {
          const data = await api.json('prometheus/api/v1/alerts');
          return present({ alerts: data });
        }
        const build = (await api.json('loki/api/v1/status/buildinfo')) as Record<string, string>;
        let ready = false;
        let readyText = '';
        try {
          readyText = (await api.text('ready')).trim();
          ready = /ready/i.test(readyText);
        } catch (error) {
          readyText = describeError(error);
        }
        return present({
          ready,
          ready_status: readyText,
          build: { version: build.version, revision: build.revision, branch: build.branch, build_date: build.buildDate },
        });
      }),
  );

  // ---- everything else ----

  server.registerTool(
    'read_request',
    {
      title: 'Send a GET request to the Loki API',
      description:
        'Send a GET request to any read-only path of the Loki API and return what it answers, for endpoints the other tools do not cover ' +
        '(such as /loki/api/v1/format_query, /metrics, /ready, or newer Loki 3 endpoints). Side-effecting GETs like /flush are refused.',
      inputSchema: {
        path: z.string().min(1).describe('Path, e.g. "loki/api/v1/format_query", "/ready" or "/metrics".'),
        query: z.record(z.string(), z.unknown()).optional().describe('Query parameters; an array becomes a repeated parameter.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ path, query }) =>
      guard(async () => {
        const target = `/${path.replace(/^\/+/, '')}`;
        const normalized = target.split(/[?#]/, 1)[0]!.replace(/\/+$/, '').toLowerCase();
        if (SIDE_EFFECTS.includes(normalized)) {
          return failure(`"${path}" triggers a flush or shutdown on Loki, which is not a read; it is not available here.`);
        }
        const reply = await api.any(target, queryOf(query));
        return present(reply);
      }),
  );
}
