import {isUtf8} from 'node:buffer';
import type {Config} from './config.js';

/** Query parameters; an array becomes a repeated parameter, which is how `match[]` takes a list. */
export type Query = Record<string, string | number | readonly string[] | undefined>;

export type FailureKind = 'connection' | 'auth' | 'api';

export class Failure extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    /** HTTP status when the server answered, 0 otherwise. */
    readonly status = 0,
  ) {
    super(message);
    this.name = 'Failure';
  }
}

export interface Reply {
  status: number;
  contentType: string;
  body: Buffer;
}

/** Calls Loki over HTTP with GET only: this server is queried, not operated. */
export class Http {
  constructor(
    readonly config: Config,
    private readonly service: string,
  ) {}

  async get(path: string, query: Query = {}): Promise<Reply> {
    const base = new URL(`${this.config.address}/`);
    const url = new URL(path.replace(/^\/+/, ''), base);
    if (url.origin !== base.origin) {
      throw new Failure(`Refusing to send a request outside ${this.config.address}: "${path}".`, 'api');
    }
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    const headers: Record<string, string> = { Accept: '*/*' };
    if (this.config.username) {
      const credentials = `${this.config.username}:${this.config.password ?? ''}`;
      headers.Authorization = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
    }
    if (this.config.tenantId) {
      headers['X-Scope-OrgID'] = this.config.tenantId;
    }
    const init: RequestInit = { method: 'GET', headers };
    if (this.config.timeoutMs > 0) init.signal = AbortSignal.timeout(this.config.timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      const why = reason(error, this.config.timeoutMs);
      throw new Failure(
        `Cannot reach ${this.service} at ${this.config.address}: ${why}. Is ${this.service} running, and is the address right?`,
        'connection',
      );
    }
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', body };
  }
}

/** Walks the chain of causes: the fetch API wraps the real reason two levels deep and does not always expose its code. */
function reason(error: unknown, timeoutMs: number): string {
  const messages: string[] = [];
  for (let at = error; at !== null && at !== undefined && messages.length < 6; at = (at as { cause?: unknown }).cause) {
    const { code, name, message } = at as { code?: unknown; name?: unknown; message?: unknown };
    const text = `${String(code ?? '')} ${String(name ?? '')} ${String(message ?? '')}`;
    if (/ECONNREFUSED|ECONNRESET|EPIPE|socket hang up/i.test(text)) return 'connection refused';
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return 'the host name cannot be resolved';
    if (/CERT|SSL|TLS|self[- ]signed/i.test(text)) return 'its TLS certificate was not accepted';
    if (/ETIMEDOUT|TimeoutError|timed? ?out/i.test(text)) return `no answer within ${timeoutMs} ms`;
    messages.push(message ? String(message) : String(at));
  }
  return messages.join(': ');
}

/** Whitespace collapsed, so that an error fits into one line. */
export function plain(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The longest text handed back before it is cut off. */
const MAX_TEXT_CHARS = 60_000;

/** Makes a reply JSON-ready: JSON stays JSON, text is kept as it is (cut when huge), binary becomes base64. */
export function decode(reply: Reply): unknown {
  const text = reply.body.toString('utf8');
  const archive =
    reply.body.length > 4 && ((reply.body[0] === 0x50 && reply.body[1] === 0x4b) || (reply.body[0] === 0x1f && reply.body[1] === 0x8b));
  if (archive || (reply.body.length > 0 && !isUtf8(reply.body))) {
    const shown = reply.body.subarray(0, 45_000);
    const hidden = reply.body.length - shown.length;
    return {
      base64: shown.toString('base64') + (hidden > 0 ? `…[${hidden} more bytes]` : ''),
      bytes: reply.body.length,
      content_type: reply.contentType,
    };
  }
  if (/json/i.test(reply.contentType)) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Not JSON after all: returned as text below.
    }
  }
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…[${text.length - MAX_TEXT_CHARS} more chars]` : text;
}

/**
 * Turns an error answer into a Failure. Loki reports query mistakes in plain text on a 400,
 * and answers unknown paths with a bare "404 page not found".
 */
export function failureOf(reply: Reply, path: string, service: string, message?: string): Failure {
  const raw = plain(reply.body.toString('utf8'));
  const text = message ?? raw;
  if (reply.status === 401 || reply.status === 403) {
    return new Failure(
      `The ${service} at that address did not accept the request (${text}). ${/auth|password|unauthori[sz]ed|org id|tenant/i.test(raw) ? 'Check the credentials or LOKI_TENANT_ID.' : 'The account may not be allowed to read this.'}`,
      'auth',
      reply.status,
    );
  }
  if (/^404 page not found/i.test(raw)) {
    return new Failure(
      `${service} has no API at "${path}" (HTTP 404). Check the path; if nothing works, the address may be missing the path prefix that a proxy puts in front of ${service}.`,
      'api',
      reply.status,
    );
  }
  if (reply.status === 404) {
    return new Failure(`${service} did not find that (${text || 'HTTP 404'}).`, 'api', reply.status);
  }
  return new Failure(`${service} answered HTTP ${reply.status}: ${text}`, 'api', reply.status);
}
