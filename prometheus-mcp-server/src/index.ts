import {createRequire} from 'node:module';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {loadConfig} from './config.js';
import {Api, describeError, INSTRUCTIONS, registerTools} from './tools.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

interface Switches {
  /** `--check`: connect once, report, and exit instead of serving. */
  check: boolean;
  /** `--env-file <path>`: the settings file to read instead of <project>/.env. */
  envFile?: string;
}

/** The switches this server understands; anything else is a typo worth stopping for. */
function parseArguments(argv: string[]): Switches {
  const switches: Switches = { check: false };
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i] ?? '';
    if (argument === '--check') {
      switches.check = true;
    } else if (argument === '--env-file' || argument.startsWith('--env-file=')) {
      // The path may be a separate argument, which the loop then has to step over.
      const value = argument === '--env-file' ? argv[++i] : argument.slice('--env-file='.length);
      // Another switch where the path should be is a forgotten path, not a file name.
      if (!value || value.startsWith('-')) throw new Error('--env-file needs a path: --env-file /path/to/.env');
      if (switches.envFile !== undefined) throw new Error('--env-file may only be given once');
      switches.envFile = value;
    } else {
      throw new Error(`unknown option "${argument}". Supported: --env-file <path>, --check`);
    }
  }
  return switches;
}

/**
 * `node dist/index.js --check`: connects with the resolved settings and reports what it found,
 * so connection problems show up in the terminal instead of inside the MCP client.
 */
async function check(config: ReturnType<typeof loadConfig>, api: Api): Promise<boolean> {
  const settingsLine = `  配置文件: ${config.envFile ?? '（未找到 .env，使用环境变量和默认值）'}`;
  try {
    const build = (await api.get('status/buildinfo')).data as { version?: string };
    const targets = (await api.get('targets', { state: 'active' })).data as { activeTargets?: { health?: string }[] };
    const alerts = (await api.get('alerts')).data as { alerts?: { state?: string }[] };
    const active = targets.activeTargets ?? [];
    const up = active.filter((target) => target.health === 'up').length;
    const down = active.filter((target) => target.health === 'down').length;
    const firing = (alerts.alerts ?? []).filter((alert) => alert.state === 'firing').length;
    console.log(`✔ 已连接 Prometheus ${build.version ?? '?'}  ${config.address}`);
    console.log(settingsLine);
    console.log(`  账号: ${config.username ?? '未配置'}`);
    console.log(`  抓取目标: ${active.length} 个（正常 ${up}，异常 ${down}）`);
    console.log(`  触发中告警: ${firing} 条`);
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

  // stdout carries the MCP protocol, so diagnostics go to stderr (clients log it).
  const settings = config.envFile ? ` (settings: ${config.envFile})` : '';
  console.error(`[prometheus-mcp-server] ${config.address}${config.username ? ` as ${config.username}` : ''}${settings}`);

  process.on('unhandledRejection', (error) => console.error('[prometheus-mcp-server] unhandled rejection:', error));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
  // The client closing stdin means it is done with us.
  process.stdin.on('end', () => process.exit(0));

  const server = new McpServer({ name: 'prometheus-mcp-server', version }, { instructions: INSTRUCTIONS });
  registerTools(server, { api });
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(`[prometheus-mcp-server] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
