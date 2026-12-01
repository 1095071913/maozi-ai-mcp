# loki-mcp-server

本地使用的 Loki MCP server（stdio 传输，只读查询）。Claude Code、ZCode 等 AI 客户端通过它执行 LogQL 日志检索与日志指标聚合、发现标签与日志流、查看索引统计与服务器状态。

## 提供的工具

所有工具均为只读（`readOnlyHint: true`），不会修改 Loki 状态或触发 `/flush`。

| 工具 | 用途 |
|---|---|
| `query` | 在时间范围内执行 LogQL（支持日志流查询和 `rate`/`count_over_time` 等指标查询），默认倒序返回最新 100 行并截断超长单行 |
| `query_instant` | 在单个时间点求值 LogQL 指标表达式（原始日志检索请用 `query`） |
| `labels` | 列出时间范围内的标签名（支持可选流选择器 `query`） |
| `label_values` | 列出单个标签的取值（支持可选流选择器 `query`） |
| `series` | 列出匹配流选择器的日志流标签集合 |
| `index_stats` | 查看指定流选择器在时间范围内的索引统计（streams / chunks / entries / bytes） |
| `status` | 查看 Loki 版本与就绪状态（`summary`），或查看 `config`（YAML 配置）、`rules`、`alerts` |
| `read_request` | 对 Loki 任意只读路径发起 GET（如 `loki/api/v1/format_query`、`/ready`、`/metrics`）；拒绝 `/flush`、`/ingester/flush_shutdown`、`/ingester/shutdown` 及跨源地址 |

## 环境要求

- Node.js ≥ 20.12（在 v24.13.1 上开发和验证）
- 可访问的 Loki（已在 Loki 2.9.3 上验证）

## 安装与构建

```bash
cd /Users/maozi/maozi-cloud/maozi-ai-mcp/loki-mcp-server
npm install
npm run build
```

## 配置连接

项目目录下已生成 `.env`（默认 `http://127.0.0.1:3100`，已加入 `.gitignore`）。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `LOKI_ADDRESS` | `http://127.0.0.1:3100` | Loki 地址，可带反向代理路径前缀 |
| `LOKI_USERNAME` | 不设置 | 可选，Basic Auth 用户名 |
| `LOKI_PASSWORD` | 不设置 | 可选，Basic Auth 密码 |
| `LOKI_TENANT_ID` | 不设置 | 可选，多租户模式请求头 `X-Scope-OrgID` |
| `LOKI_MCP_TIMEOUT_MS` | `30000` | 单次请求超时毫秒数，`0` 表示不限制 |

优先级：**环境变量 > `--env-file` 指定文件（替代默认 `.env`） > 默认值**。

## 验证连接

```bash
npm run check
npm run check -- --env-file /absolute/path/to/other.env
```

## 在 ZCode 中配置

在 `~/.zcode/cli/config.json` 的 `mcp.servers` 下添加（改完后重启会话）：

```json
"loki": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/loki-mcp-server/dist/index.js"
  ]
}
```

也可以通过 `env` 块覆盖配置：

```json
"loki": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/loki-mcp-server/dist/index.js"
  ],
  "env": {
    "LOKI_ADDRESS": "http://127.0.0.1:3100"
  }
}
```

## 在 Claude Code 中配置

```bash
claude mcp add --scope user loki -- /Users/maozi/.nvm/versions/node/v24.13.1/bin/node /Users/maozi/maozi-cloud/maozi-ai-mcp/loki-mcp-server/dist/index.js
```

## 运行端到端测试

```bash
LOKI_ADDRESS=http://127.0.0.1:3100 node test/e2e.mjs
```

## 已知限制

- 仅提供只读查询能力，不包含日志推送（`/loki/api/v1/push`）或规则写入接口。
- 单次查询跨度上限 30 天，默认单行截断 2,000 字符、单次返回 JSON 上限约 100 KB。
- `index_stats` 与 `series` 依赖 Loki 索引已落盘/可见的数据，刚写入 ingester 内存的日志可能暂不计入 `index_stats`。
