export interface RangeInput {
  lookback?: string;
  start?: string;
  end?: string;
}

export interface Range {
  start: number;
  end: number;
}

const DURATION =
  /^(?:(\d+(?:\.\d+)?)y)?(?:(\d+(?:\.\d+)?)w)?(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/;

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

export function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

export function isoNs(ns: string | number | undefined): string | undefined {
  if (ns === undefined || ns === '') return undefined;
  try {
    return new Date(Number(BigInt(String(ns)) / 1_000_000n)).toISOString();
  } catch {
    return String(ns);
  }
}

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
