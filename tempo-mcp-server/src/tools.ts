import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {Config} from './config.js';
import {formatSearchTrace, formatTrace, type OtlpTrace, type SearchTrace} from './format.js';
import {decode, failureOf, Http, type Query} from './http.js';
import {iso, resolveRange} from './time.js';

const SERVICE = 'Tempo';
/** Tempo's search API allows at most 168 hours (7 days) per search. */
const MAX_RANGE_SECONDS = 168 * 3600;
/** Largest result, as JSON, handed back to the model. */
const MAX_RESULT_CHARS = 100_000;
/** GET paths on Tempo that flush or shut down ingesters instead of reading. */
const SIDE_EFFECTS = ['/flush', '/ingester/flush_shutdown', '/ingester/shutdown'];

export const INSTRUCTIONS = `Tempo distributed traces through six tools.
1. search_traces finds traces matching a TraceQL query (or all recent traces when q is omitted) within a time range (default lookback 1h, max 168h / 7d).
   In TraceQL, non-intrinsic attributes need a scope prefix: resource.service.name="app", span.http.status_code="500", or .http.status_code="500".
   Intrinsic fields work without a prefix: {status=error}, {duration>1s}, {kind=server}, {rootName="GET /checkout"}.
2. get_trace fetches one trace by its hex trace_id and returns flattened chronological spans with hex span_id/parent_id, decoded attributes, status and resource summary.
3. search_tags and search_tag_values discover available scopes, tag names and tag values before writing a TraceQL query.
4. status shows the Tempo build version and readiness (or the /status runtime table).
5. read_request runs any read-only GET against the Tempo API for what the other tools do not cover.`;

export interface ToolContext {
  api: Api;
}

export class Api {
  private readonly http: Http;

  constructor(readonly config: Config) {
    this.http = new Http(config, SERVICE);
  }

  async json(path: string, query: Query = {}): Promise<unknown> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    try {
      return JSON.parse(reply.body.toString('utf8')) as unknown;
    } catch {
      throw failureOf(reply, path, SERVICE);
    }
  }

  async text(path: string, query: Query = {}): Promise<string> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    return reply.body.toString('utf8');
  }

  async any(path: string, query: Query = {}): Promise<{ status: number; body: unknown }> {
    const reply = await this.http.get(path, query);
    if (reply.status >= 400) throw failureOf(reply, path, SERVICE);
    return { status: reply.status, body: decode(reply) };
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
    .describe('How far back to look, such as "15m", "1h" or "2d"; "1h" by default, max "7d" (168h). Ignored when start is given.'),
  start: z.string().optional().describe('Start of the range: RFC 3339, Unix seconds, "now" or "now-15m".'),
  end: z.string().optional().describe('End of the range; now by default.'),
};

interface TagScope {
  name?: string;
  tags?: string[];
}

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
      return failure(`The result is too large to return (${Math.round(size / 1024)} KB). Lower \`limit\` or narrow the query.`);
    }
    return text(payload);
  };

  const rangeOf = (input: { lookback?: string; start?: string; end?: string }) =>
    resolveRange(input, { lookback: '1h', maxSeconds: MAX_RANGE_SECONDS });

  // ---- searching & reading traces ----

  server.registerTool(
    'search_traces',
    {
      title: 'Search traces with TraceQL',
      description:
        'Search traces in Tempo over a time range (default 1h, max 168h). Pass a TraceQL query in `q` (e.g. `{status=error}`, ' +
        '`{resource.service.name="checkout" && duration>500ms}`), or omit `q` to list recent traces. ' +
        'Remember: non-intrinsic attributes require a scope prefix (`resource.*`, `span.*`, or `.attr`).',
      inputSchema: {
        q: z
          .string()
          .optional()
          .describe('TraceQL query, e.g. `{status=error}` or `{resource.service.name="checkout"}`. Omit to list recent traces.'),
        ...rangeParams,
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum number of traces to return (default 20).'),
        min_duration: z.string().optional().describe('Minimum trace duration, e.g. "500ms" or "2s".'),
        max_duration: z.string().optional().describe('Maximum trace duration, e.g. "10s".'),
        spans_per_trace: z.number().int().min(1).max(20).default(3).describe('Maximum matched spans shown per trace (spss).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ q, lookback, start, end, limit, min_duration, max_duration, spans_per_trace }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const startSec = Math.floor(range.start);
        const endSec = Math.ceil(range.end);
        const data = (await api.json('api/search', {
          q: q && q.trim() !== '' ? q : undefined,
          start: startSec,
          end: endSec,
          limit,
          minDuration: min_duration,
          maxDuration: max_duration,
          spss: spans_per_trace,
        })) as { traces?: SearchTrace[]; metrics?: Record<string, unknown> };
        const traces = (data.traces ?? []).map(formatSearchTrace);
        return present({
          start: iso(startSec),
          end: iso(endSec),
          total: traces.length,
          limit_reached: traces.length >= limit,
          traces,
          ...(data.metrics ? { metrics: data.metrics } : {}),
        });
      }),
  );

  server.registerTool(
    'get_trace',
    {
      title: 'Fetch full trace details by trace_id',
      description:
        'Fetch one trace by its hex trace_id and return its spans in chronological order with hex span_id/parent_id, service name, ' +
        'kind, duration_ms, status, decoded attributes and grouped resource attributes.',
      inputSchema: {
        trace_id: z.string().min(1).describe('Hex trace ID, e.g. from search_traces.'),
        limit: z.number().int().min(1).max(1000).default(200).describe('Maximum number of spans to return.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ trace_id, limit }) =>
      guard(async () => {
        const clean = trace_id.trim();
        if (!/^[0-9a-f]+$/i.test(clean)) {
          return failure(`trace_id must contain only hex characters, got "${trace_id}".`);
        }
        const raw = (await api.json(`api/traces/${encodeURIComponent(clean)}`)) as OtlpTrace;
        return present(formatTrace(raw, clean.toLowerCase(), limit));
      }),
  );

  // ---- tag discovery ----

  server.registerTool(
    'search_tags',
    {
      title: 'List searchable trace tags by scope',
      description: 'List the tag names available for TraceQL queries in a time range, grouped by scope (intrinsic, resource, span).',
      inputSchema: { ...rangeParams },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const startSec = Math.floor(range.start);
        const endSec = Math.ceil(range.end);
        const data = (await api.json('api/v2/search/tags', { start: startSec, end: endSec })) as { scopes?: TagScope[] };
        const scopes = Object.fromEntries(
          (data.scopes ?? []).filter((scope) => scope.name).map((scope) => [scope.name!, [...(scope.tags ?? [])].sort()]),
        );
        return present({ start: iso(startSec), end: iso(endSec), scopes });
      }),
  );

  server.registerTool(
    'search_tag_values',
    {
      title: 'List values of a searchable trace tag',
      description:
        'List the values observed for a tag within a time range. Accepts scoped names like "resource.service.name", "span.http.status_code", ' +
        '"status", or an unscoped name like "service.name" (automatically resolved against available scopes).',
      inputSchema: {
        tag: z.string().min(1).describe('Tag name, e.g. "resource.service.name", "span.http.status_code", "status", or "service.name".'),
        q: z.string().optional().describe('Optional TraceQL filter to narrow tag values.'),
        ...rangeParams,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ tag, q, lookback, start, end }) =>
      guard(async () => {
        const range = rangeOf({ lookback, start, end });
        const startSec = Math.floor(range.start);
        const endSec = Math.ceil(range.end);
        let resolvedTag = tag.trim();
        // Tempo v2 tag values requires a scope prefix (resource.*, span.*, .*) unless the tag is intrinsic.
        if (!/^(?:resource|span|intrinsic|event|link|instrumentation)\./.test(resolvedTag) && !resolvedTag.startsWith('.')) {
          const discovered = (await api.json('api/v2/search/tags', { start: startSec, end: endSec })) as { scopes?: TagScope[] };
          const scopes = discovered.scopes ?? [];
          const intrinsic = scopes.find((s) => s.name === 'intrinsic')?.tags ?? [];
          if (!intrinsic.includes(resolvedTag)) {
            const owner = scopes.find((s) => s.name !== 'intrinsic' && (s.tags ?? []).includes(resolvedTag));
            if (owner?.name) {
              resolvedTag = `${owner.name}.${resolvedTag}`;
            } else {
              resolvedTag = `.${resolvedTag}`;
            }
          }
        }
        const data = (await api.json(`api/v2/search/tag/${encodeURIComponent(resolvedTag)}/values`, {
          q: q && q.trim() !== '' ? q : undefined,
          start: startSec,
          end: endSec,
        })) as { tagValues?: { type?: string; value?: string }[] };
        const values = (data.tagValues ?? []).map((entry) => entry.value ?? '').filter((v) => v !== '');
        return present({
          tag: resolvedTag,
          start: iso(startSec),
          end: iso(endSec),
          total: values.length,
          values,
        });
      }),
  );

  // ---- server state ----

  server.registerTool(
    'status',
    {
      title: 'Show Tempo server status',
      description: 'Show Tempo build version and readiness (summary), or the plain-text /status runtime table (runtime).',
      inputSchema: {
        section: z.enum(['summary', 'runtime']).optional().describe('summary by default.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ section }) =>
      guard(async () => {
        if (section === 'runtime') {
          const table = await api.text('status');
          return present({ status: clip(table, 20_000) });
        }
        const build = (await api.json('api/status/buildinfo')) as Record<string, string>;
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
          build: {
            version: build.version,
            revision: build.revision,
            branch: build.branch,
            build_date: build.buildDate,
            go_version: build.goVersion,
          },
        });
      }),
  );

  // ---- everything else ----

  server.registerTool(
    'read_request',
    {
      title: 'Send a GET request to the Tempo API',
      description:
        'Send a GET request to any read-only path of the Tempo API and return what it answers, for endpoints the other tools do not cover ' +
        '(such as /api/echo, /api/search/tags, /metrics, or /ready). Side-effecting GETs like /flush are refused.',
      inputSchema: {
        path: z.string().min(1).describe('Path, e.g. "api/echo", "/ready" or "/metrics".'),
        query: z.record(z.string(), z.unknown()).optional().describe('Query parameters; an array becomes a repeated parameter.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ path, query }) =>
      guard(async () => {
        const target = `/${path.replace(/^\/+/, '')}`;
        const normalized = target.split(/[?#]/, 1)[0]!.replace(/\/+$/, '').toLowerCase();
        if (SIDE_EFFECTS.includes(normalized)) {
          return failure(`"${path}" triggers a flush or shutdown on Tempo, which is not a read; it is not available here.`);
        }
        const reply = await api.any(target, queryOf(query));
        return present(reply);
      }),
  );
}
