import {isoNs} from './time.js';

export interface OtlpValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  bytesValue?: string;
  arrayValue?: { values?: OtlpValue[] };
  kvlistValue?: { values?: OtlpAttribute[] };
}

export interface OtlpAttribute {
  key: string;
  value?: OtlpValue;
}

export interface OtlpSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: string | number;
  startTimeUnixNano?: string;
  endTimeUnixNano?: string;
  attributes?: OtlpAttribute[];
  status?: { code?: string | number; message?: string };
  events?: { timeUnixNano?: string; name?: string; attributes?: OtlpAttribute[] }[];
}

export interface OtlpTrace {
  batches?: {
    resource?: { attributes?: OtlpAttribute[] };
    scopeSpans?: {
      scope?: { name?: string; version?: string };
      spans?: OtlpSpan[];
    }[];
  }[];
}

export interface SearchTrace {
  traceID?: string;
  rootServiceName?: string;
  rootTraceName?: string;
  startTimeUnixNano?: string;
  durationMs?: number;
  spanSet?: {
    matched?: number;
    spans?: { spanID?: string; startTimeUnixNano?: string; durationNanos?: string; attributes?: OtlpAttribute[] }[];
  };
  spanSets?: {
    matched?: number;
    spans?: { spanID?: string; startTimeUnixNano?: string; durationNanos?: string; attributes?: OtlpAttribute[] }[];
  }[];
}

/** Converts an OTLP protobuf-JSON id (base64) or already-hex id into lowercase hex. */
export function toHexId(raw: string | undefined, expectedBytes: number): string {
  if (!raw) return '';
  if (raw.length === expectedBytes * 2 && /^[0-9a-f]+$/i.test(raw)) return raw.toLowerCase();
  const buf = Buffer.from(raw, 'base64');
  return buf.length === expectedBytes ? buf.toString('hex') : raw;
}

export function decodeOtlpValue(value: OtlpValue | undefined): unknown {
  if (!value) return null;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) {
    const n = Number(value.intValue);
    return Number.isSafeInteger(n) ? n : String(value.intValue);
  }
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.bytesValue !== undefined) return value.bytesValue;
  if (value.arrayValue) return (value.arrayValue.values ?? []).map(decodeOtlpValue);
  if (value.kvlistValue) return decodeAttributes(value.kvlistValue.values);
  return null;
}

export function decodeAttributes(attrs: OtlpAttribute[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const attr of attrs ?? []) {
    if (attr.key) out[attr.key] = decodeOtlpValue(attr.value);
  }
  return out;
}

function spanKind(kind: string | number | undefined): string {
  if (typeof kind === 'number') {
    return ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'][kind] ?? String(kind);
  }
  if (!kind) return 'unspecified';
  return kind.replace(/^SPAN_KIND_/i, '').toLowerCase();
}

function spanStatus(status: { code?: string | number; message?: string } | undefined): { code: string; message?: string } {
  let code = 'unset';
  if (typeof status?.code === 'number') {
    code = ['unset', 'ok', 'error'][status.code] ?? String(status.code);
  } else if (typeof status?.code === 'string') {
    code = status.code.replace(/^STATUS_CODE_/i, '').toLowerCase();
  }
  return status?.message ? { code, message: status.message } : { code };
}

function diffMs(startNs: string | undefined, endNs: string | undefined): number | undefined {
  if (!startNs || !endNs) return undefined;
  try {
    const diff = BigInt(endNs) - BigInt(startNs);
    return Math.round(Number(diff) / 1000) / 1000;
  } catch {
    return undefined;
  }
}

export function formatSearchTrace(item: SearchTrace): Record<string, unknown> {
  const matchedSet = item.spanSet ?? item.spanSets?.[0];
  const matchedSpans = (matchedSet?.spans ?? []).map((span) => {
    const attrs = decodeAttributes(span.attributes);
    return {
      span_id: toHexId(span.spanID, 8),
      start_time: isoNs(span.startTimeUnixNano),
      duration_ms: span.durationNanos ? Math.round(Number(BigInt(span.durationNanos)) / 1000) / 1000 : undefined,
      ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
    };
  });
  return {
    trace_id: item.traceID ?? '',
    root_service: item.rootServiceName ?? '',
    root_name: item.rootTraceName ?? '',
    start_time: isoNs(item.startTimeUnixNano),
    duration_ms: item.durationMs ?? 0,
    ...(matchedSet?.matched !== undefined ? { matched_spans: matchedSet.matched } : {}),
    ...(matchedSpans.length > 0 ? { spans: matchedSpans } : {}),
  };
}

/** Flattens an OTLP trace into chronological spans with hex IDs, decoded attributes and summary metadata. */
export function formatTrace(raw: OtlpTrace, traceIdHint: string, spanLimit: number): Record<string, unknown> {
  interface FlatSpan {
    startNs: bigint;
    endNs: bigint;
    service: string;
    span_id: string;
    parent_id?: string;
    name: string;
    kind: string;
    start_time?: string;
    duration_ms?: number;
    status: string;
    status_message?: string;
    scope?: string;
    attributes?: Record<string, unknown>;
    events?: { time?: string; name: string; attributes?: Record<string, unknown> }[];
  }

  const spans: FlatSpan[] = [];
  const resourcesByService: Record<string, Record<string, unknown>> = {};
  let detectedTraceId = traceIdHint;

  for (const batch of raw.batches ?? []) {
    const resourceAttrs = decodeAttributes(batch.resource?.attributes);
    const service = String(resourceAttrs['service.name'] ?? 'unknown');
    if (Object.keys(resourceAttrs).length > 0 && !resourcesByService[service]) {
      resourcesByService[service] = resourceAttrs;
    }
    for (const scopeSpan of batch.scopeSpans ?? []) {
      const scopeName = scopeSpan.scope?.name;
      for (const span of scopeSpan.spans ?? []) {
        const tid = toHexId(span.traceId, 16);
        if (tid) detectedTraceId = tid;
        const parentId = toHexId(span.parentSpanId, 8);
        const st = spanStatus(span.status);
        const attrs = decodeAttributes(span.attributes);
        const events = (span.events ?? []).map((ev) => {
          const evAttrs = decodeAttributes(ev.attributes);
          return {
            time: isoNs(ev.timeUnixNano),
            name: ev.name ?? '',
            ...(Object.keys(evAttrs).length > 0 ? { attributes: evAttrs } : {}),
          };
        });
        let startNs = 0n;
        let endNs = 0n;
        try {
          if (span.startTimeUnixNano) startNs = BigInt(span.startTimeUnixNano);
          if (span.endTimeUnixNano) endNs = BigInt(span.endTimeUnixNano);
        } catch {
          // leave 0n
        }
        spans.push({
          startNs,
          endNs,
          service,
          span_id: toHexId(span.spanId, 8),
          ...(parentId ? { parent_id: parentId } : {}),
          name: span.name ?? '',
          kind: spanKind(span.kind),
          start_time: isoNs(span.startTimeUnixNano),
          duration_ms: diffMs(span.startTimeUnixNano, span.endTimeUnixNano),
          status: st.code,
          ...(st.message ? { status_message: st.message } : {}),
          ...(scopeName ? { scope: scopeName } : {}),
          ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
          ...(events.length > 0 ? { events } : {}),
        });
      }
    }
  }

  spans.sort((a, b) => (a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0));

  let minStart = spans[0]?.startNs ?? 0n;
  let maxEnd = spans[0]?.endNs ?? 0n;
  for (const s of spans) {
    if (s.startNs > 0n && (minStart === 0n || s.startNs < minStart)) minStart = s.startNs;
    if (s.endNs > maxEnd) maxEnd = s.endNs;
  }
  const root = spans.find((s) => !s.parent_id) ?? spans[0];
  const errorCount = spans.filter((s) => s.status === 'error').length;
  const shown = spans.slice(0, spanLimit).map(({ startNs: _s, endNs: _e, ...rest }) => rest);

  return {
    trace_id: detectedTraceId,
    root_service: root?.service ?? '',
    root_name: root?.name ?? '',
    start_time: minStart > 0n ? isoNs(minStart.toString()) : undefined,
    duration_ms: maxEnd > minStart && minStart > 0n ? Math.round(Number(maxEnd - minStart) / 1000) / 1000 : undefined,
    span_count: spans.length,
    error_span_count: errorCount,
    services: Object.keys(resourcesByService).sort(),
    resources: resourcesByService,
    truncated: spans.length > spanLimit,
    spans: shown,
  };
}
