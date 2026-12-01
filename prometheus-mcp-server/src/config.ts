import {readFileSync} from 'node:fs';
import path from 'node:path';
import {parseEnv} from 'node:util';
import {fileURLToPath} from 'node:url';

/** Project root: dist/ sits one level below it. */
export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every setting this server reads, i.e. every name allowed in a settings file. */
const SETTINGS = ['PROMETHEUS_ADDRESS', 'PROMETHEUS_USERNAME', 'PROMETHEUS_PASSWORD', 'PROMETHEUS_MCP_TIMEOUT_MS'];
const KEY_VALUE_LINE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/;

export interface Config {
  /** Base URL without a trailing slash, e.g. http://127.0.0.1:9090. */
  address: string;
  /** For a Prometheus behind a proxy with basic authentication; undefined sends no credentials. */
  username?: string;
  password?: string;
  /** Upper bound on how long one request may take; 0 disables it. */
  timeoutMs: number;
  /** The settings file that was read, if there was one. */
  envFile?: string;
}

export interface EnvFiles {
  /** File named with --env-file, if any. A relative path resolves against the working directory. */
  envFile?: string;
  /** File read when none is named; tests point this at a scratch file. */
  defaultEnvFile?: string;
}

/**
 * Parses the body of a .env file. A line that is not KEY=VALUE, or a name this server does not
 * know, is an error: falling back to a default silently could send queries to another server.
 */
export function parseEnvSource(source: string, origin: string): Record<string, string | undefined> {
  // A quoted value may span lines or contain "#", so quoted text is blanked before the line check.
  const lines = source.replace(/"[^"]*"|'[^']*'/g, '""').split(/\r?\n/);
  const junk = lines.find((line) => line.trim() !== '' && !line.trimStart().startsWith('#') && !KEY_VALUE_LINE.test(line));
  if (junk) {
    throw new Error(`${origin}: this line is not KEY=VALUE (quote values that contain spaces or #): ${junk.trim()}`);
  }
  const values = parseEnv(source);
  const unknown = Object.keys(values).filter((key) => !SETTINGS.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${origin}: unknown setting ${unknown.join(', ')}. Known settings: ${SETTINGS.join(', ')}.`);
  }
  return values;
}

/** Accepts "http://host:9090/prometheus" as well as "host:9090", and drops trailing slashes. */
function normalizeAddress(raw: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`PROMETHEUS_ADDRESS is not a valid address: "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`PROMETHEUS_ADDRESS must start with http:// or https://, got "${raw}"`);
  }
  if (url.search || url.hash) {
    throw new Error(`PROMETHEUS_ADDRESS holds a base address only, without a query string: "${raw}"`);
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

function intSetting(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function readEnvFile(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Resolves the connection settings: environment first, then the settings file, then the
 * defaults. A file named with --env-file replaces <project>/.env rather than adding to it, so
 * that pointing the server at one Prometheus never mixes in the settings of another.
 */
export function loadConfig({ envFile, defaultEnvFile = path.join(projectRoot, '.env') }: EnvFiles = {}): Config {
  const file = envFile === undefined ? defaultEnvFile : path.resolve(envFile);
  const source = readEnvFile(file);
  if (source === undefined && envFile !== undefined) {
    throw new Error(`${file} does not exist (it was named with --env-file)`);
  }
  const fromFile = source === undefined ? {} : parseEnvSource(source, file);
  // Variables already set in the environment win, so an `env` block in the client's MCP
  // config or a shell export always takes effect.
  const setting = (name: string): string | undefined => process.env[name] ?? fromFile[name];

  const username = setting('PROMETHEUS_USERNAME') || undefined;
  return {
    address: normalizeAddress(setting('PROMETHEUS_ADDRESS') ?? 'http://127.0.0.1:9090'),
    username,
    password: setting('PROMETHEUS_PASSWORD') || undefined,
    timeoutMs: intSetting('PROMETHEUS_MCP_TIMEOUT_MS', setting('PROMETHEUS_MCP_TIMEOUT_MS'), 30_000, 0, 2_147_483_647),
    envFile: source === undefined ? undefined : file,
  };
}
