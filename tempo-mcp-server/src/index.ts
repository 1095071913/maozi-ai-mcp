import {createRequire} from 'node:module';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {loadConfig} from './config.js';
import {Api, describeError, INSTRUCTIONS, registerTools} from './tools.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

interface Switches {
  check: boolean;
  envFile?: string;
}

function parseArguments(argv: string[]): Switches {
  const switches: Switches = { check: false };
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i] ?? '';
    if (argument === '--check') {
      switches.check = true;
    } else if (argument === '--env-file' || argument.startsWith('--env-file=')) {
      const value = argument === '--env-file' ? argv[++i] : argument.slice('--env-file='.length);
      if (!value || value.startsWith('-')) throw new Error('--env-file needs a path: --env-file /path/to/.env');
      if (switches.envFile !== undefined) throw new Error('--env-file may only be given once');
      switches.envFile = value;
    } else {
      throw new Error(`unknown option "${argument}". Supported: --env-file <path>, --check`);
    }
  }
  return switches;
}

async function check(config: ReturnType<typeof loadConfig>, api: Api): Promise<boolean> {
  const settingsLine = `  配置文件: ${config.envFile ?? '（未找到 .env，使用环境变量和默认值）'}`;
  try {
    const build = (await api.json('api/status/buildinfo')) as { version?: string };
    const ready = (await api.text('ready')).trim();
    const now = Math.floor(Date.now() / 1000);
    const recent = (await api.json('api/search', { start: now - 3600, end: now, limit: 10 })) as { traces?: unknown[] };
    console.log(`✔ 已连接 Tempo ${build.version ?? '?'}  ${config.address}  （${ready}）`);
    console.log(settingsLine);
    console.log(`  账号: ${config.username ?? '未配置'}${config.tenantId ? `，租户: ${config.tenantId}` : ''}`);
    console.log(`  近 1 小时可查链路: ${Array.isArray(recent.traces) ? recent.traces.length : 0} 条（最多采样 10 条）`);
    console.log(`  单次请求超时: ${config.timeoutMs > 0 ? `${config.timeoutMs} ms` : '不限制'}`);
    return true;
  } catch (error) {
    console.error(`✘ 连接失败: ${describeError(error)}`);
    console.error(settingsLine);
    return false;
  }
}

async function main(): Promise<void> {
  const switches = parseArguments(process.argv.slice(2));
  const config = loadConfig(switches);
  const api = new Api(config);

  if (switches.check) {
    const healthy = await check(config, api);
    process.exit(healthy ? 0 : 1);
  }

  const settings = config.envFile ? ` (settings: ${config.envFile})` : '';
  console.error(
    `[tempo-mcp-server] ${config.address}${config.username ? ` as ${config.username}` : ''}${config.tenantId ? ` tenant ${config.tenantId}` : ''}${settings}`,
  );

  process.on('unhandledRejection', (error) => console.error('[tempo-mcp-server] unhandled rejection:', error));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
  process.stdin.on('end', () => process.exit(0));

  const server = new McpServer({ name: 'tempo-mcp-server', version }, { instructions: INSTRUCTIONS });
  registerTools(server, { api });
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(`[tempo-mcp-server] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
