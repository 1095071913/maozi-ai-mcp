import {isoNs} from './time.js';

export interface LabelSet {
  [name: string]: string;
}

export interface Series {
  labels: LabelSet;
  values: { time: string; value: string }[];
}

export interface FormattedMatrix {
  series: Series[];
  truncated: boolean;
  total: number;
  pointsTruncated: boolean;
}

export interface RawStream {
  stream: LabelSet;
  values: [string, string][];
}

export interface FormattedStreams {
  streams: {
    labels: LabelSet;
    entries: { time: string; line: string }[];
  }[];
  stream_count: number;
  line_count: number;
  lines_clipped: number;
}

export const MAX_SERIES = 1000;
export const MAX_POINTS = 1000;

function sortKey(labels: LabelSet): string {
  return JSON.stringify(
    Object.keys(labels)
      .sort()
      .map((name) => [name, labels[name]]),
  );
}

/** Turns a metric matrix into a bounded list of series. */
export function formatMatrix(
  result: { metric: LabelSet; values: [number, string][] }[],
  seriesLimit: number,
  pointsLimit: number,
): FormattedMatrix {
  const sorted = [...result].sort((a, b) => (sortKey(a.metric) < sortKey(b.metric) ? -1 : sortKey(a.metric) > sortKey(b.metric) ? 1 : 0));
  const shown = sorted.slice(0, seriesLimit);
  const series = shown.map((item) => ({
    labels: item.metric,
    values: item.values.slice(0, pointsLimit).map(([time, value]) => ({ time: new Date(time * 1000).toISOString(), value })),
  }));
  return {
    series,
    truncated: sorted.length > seriesLimit,
    total: sorted.length,
    pointsTruncated: shown.some((item) => item.values.length > pointsLimit),
  };
}

/** Turns an instant metric vector into a bounded list of series with one value each. */
export function formatVector(result: { metric: LabelSet; value: [number, string] }[], seriesLimit: number): FormattedMatrix {
  const sorted = [...result].sort((a, b) => (sortKey(a.metric) < sortKey(b.metric) ? -1 : sortKey(a.metric) > sortKey(b.metric) ? 1 : 0));
  const shown = sorted.slice(0, seriesLimit);
  return {
    series: shown.map((item) => ({
      labels: item.metric,
      values: [{ time: new Date(item.value[0] * 1000).toISOString(), value: item.value[1] ?? '' }],
    })),
    truncated: sorted.length > seriesLimit,
    total: sorted.length,
    pointsTruncated: false,
  };
}

/** Formats Loki log streams with ISO timestamps and clips overly long log lines. */
export function formatStreams(result: RawStream[], maxLineChars: number): FormattedStreams {
  let lineCount = 0;
  let clipped = 0;
  const streams = result.map((item) => {
    const labels = Object.fromEntries(Object.entries(item.stream ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    const entries = (item.values ?? []).map(([ts, rawLine]) => {
      lineCount++;
      let line = rawLine;
      if (line.length > maxLineChars) {
        clipped++;
        line = `${line.slice(0, maxLineChars)}…[${line.length - maxLineChars} more chars]`;
      }
      return { time: isoNs(ts), line };
    });
    return { labels, entries };
  });
  return { streams, stream_count: streams.length, line_count: lineCount, lines_clipped: clipped };
}

/** A list cut to a length, with the count of what was left out. */
export function cap<T>(items: T[], limit: number): { items: T[]; total: number; truncated: boolean } {
  return { items: items.slice(0, limit), total: items.length, truncated: items.length > limit };
}

/** A label set as one readable line: `job="app", level="error"`. */
export function labelLine(labels: LabelSet): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}=${JSON.stringify(labels[name])}`)
    .join(', ');
}
