/** Values as Prometheus (and Loki's metric queries) report them: strings, which may be "NaN", "+Inf" or "-Inf". */
export interface LabelSet {
  [name: string]: string;
}

export interface Series {
  labels: LabelSet;
  values: { time: string; value: string }[];
}

export interface Formatted {
  series: Series[];
  /** True when more series matched than are shown. */
  truncated: boolean;
  /** How many series matched in all. */
  total: number;
  /** True when any series had more values than are shown. */
  pointsTruncated: boolean;
}

export const MAX_SERIES = 1000;
export const MAX_POINTS = 1000;

/** An order for label sets that does not depend on how the server lists them. */
function sortKey(labels: LabelSet): string {
  return JSON.stringify(
    Object.keys(labels)
      .sort()
      .map((name) => [name, labels[name]]),
  );
}

/** Turns a matrix (or an instant query that returns a range vector) into a bounded list of series. */
export function formatMatrix(
  result: { metric: LabelSet; values: [number, string][] }[],
  seriesLimit: number,
  pointsLimit: number,
): Formatted {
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

/** Turns an instant vector into a bounded list of series with one value each. */
export function formatVector(result: { metric: LabelSet; value: [number, string] }[], seriesLimit: number): Formatted {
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

/** A list cut to a length, with the count of what was left out. */
export function cap<T>(items: T[], limit: number): { items: T[]; total: number; truncated: boolean } {
  return { items: items.slice(0, limit), total: items.length, truncated: items.length > limit };
}

/** A label set as one readable line: `job="prometheus", instance="self"`. */
export function labelLine(labels: LabelSet): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}=${JSON.stringify(labels[name])}`)
    .join(', ');
}
