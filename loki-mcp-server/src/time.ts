export interface RangeInput {
  /** How far back from now (or from `end`) to look, such as "15m", "1h" or "2d". */
  lookback?: string;
  /** Start of the range: RFC 3339 time, Unix seconds, "now" or "now-15m". */
  start?: string;
  /** End of the range; defaults to now. */
  end?: string;
}

/** A time range in Unix seconds. */
export interface Range {
  start: number;
  end: number;
}

const DURATION =
  /^(?:(\d+(?:\.\d+)?)y)?(?:(\d+(?:\.\d+)?)w)?(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/;
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 43200, 86400];

/** "30s", "5m", "1h30m", "2d", "1w", "1y". */
export function parseDuration(text: string): number {
  const value = text.trim();
  const match = value === '' ? null : DURATION.exec(value);
  if (!match) {
    throw new Error(`"${text}" is not a duration such as "30s", "5m", "1h" or "2d".`);
  }
  const [years, weeks, days, hours, minutes, seconds] = match.slice(1).map((part) => (part ? Number(part) : 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return ((years * 365 + weeks * 7 + days) * 24 + hours) * 3600 + minutes * 60 + seconds;
}

/** A point in time as Unix seconds: a number (seconds, milliseconds or nanoseconds), RFC 3339, "now", or "now-15m". */
export function parseInstant(value: string, now = Date.now() / 1000): number {
  const text = value.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (Math.abs(number) > 1e14) return number / 1e9;
    return Math.abs(number) > 1e11 ? number / 1000 : number;
  }
  const relative = /^now-(.+)$/.exec(text);
  if (relative?.[1]) return now - parseDuration(relative[1]);
  if (text !== 'now') {
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) return parsed / 1000;
  } else {
    return now;
  }
  throw new Error(`"${value}" is not a time: give RFC 3339 (2026-11-24T10:00:00Z), Unix seconds, "now" or "now-15m".`);
}

/** A duration without trailing zero units: 5400 becomes "1h30m". */
export function toDuration(seconds: number): string {
  const units: [number, string][] = [
    [31536000, 'y'],
    [604800, 'w'],
    [86400, 'd'],
    [3600, 'h'],
    [60, 'm'],
    [1, 's'],
  ];
  let rest = seconds;
  const parts: string[] = [];
  for (const [size, unit] of units) {
    const count = Math.floor(rest / size);
    if (count > 0) {
      parts.push(`${count}${unit}`);
      rest -= count * size;
    }
  }
  return parts.join('') || '0s';
}

/** An ISO time with milliseconds. */
export function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Unix seconds as an exact integer nanosecond string for Loki query parameters. */
export function toNs(seconds: number): string {
  return (BigInt(Math.round(seconds * 1000)) * 1_000_000n).toString();
}

/** A nanosecond Unix timestamp string as ISO 8601. */
export function isoNs(ns: string): string {
  try {
    return new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();
  } catch {
    return ns;
  }
}

/**
 * Works out a time range. Giving both `start` and `end` takes them as they are; anything else
 * ends now and goes back by the lookback (its default when not given).
 */
export function resolveRange(input: RangeInput, defaults: { lookback: string; maxSeconds: number }): Range {
  const now = Date.now() / 1000;
  const end = input.end !== undefined ? parseInstant(input.end, now) : now;
  let start: number;
  if (input.start !== undefined) {
    start = parseInstant(input.start, now);
  } else {
    const lookback = parseDuration(input.lookback ?? defaults.lookback);
    if (lookback <= 0) {
      throw new Error(`lookback must be positive, got "${input.lookback}".`);
    }
    if (lookback > defaults.maxSeconds) {
      throw new Error(`lookback "${input.lookback}" is longer than the ${toDuration(defaults.maxSeconds)} that can be searched at once.`);
    }
    start = end - lookback;
  }
  if (start >= end) {
    throw new Error(`start (${iso(start)}) must be before end (${iso(end)}).`);
  }
  if (end - start > defaults.maxSeconds) {
    throw new Error(
      `the range from ${iso(start)} to ${iso(end)} is longer than the ${toDuration(defaults.maxSeconds)} that can be searched at once.`,
    );
  }
  return { start, end };
}

/** A step in seconds that yields about `points` values over a range, rounded to a common interval. */
export function niceStep(rangeSeconds: number, points: number): number {
  const wanted = rangeSeconds / Math.max(points, 1);
  return STEPS.find((step) => step >= wanted) ?? Math.ceil(wanted / 86400) * 86400;
}
