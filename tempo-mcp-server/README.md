# tempo-mcp-server

本地使用的 Tempo MCP server（stdio 传输，只读查询）。Claude Code、ZCode 等 AI 客户端通过它使用 TraceQL 检索链路、查看完整 Span 调用详情、发现可用标签与取值。

## 提供的工具

所有工具均为只读（`readOnlyHint: true`），不会修改 Tempo 状态或触发 `/flush`。

| 工具 | 用途 |
|---|---|
| `search_traces` | 使用 TraceQL 搜索链路（不传 `q` 则列出时间范围内最近链路），支持 `min_duration`/`max_duration`/`spans_per_trace`，单次跨度上限 168h（7 天） |
| `get_trace` | 按十六进制 `trace_id` 获取完整链路：自动将 OTLP base64 `spanId`/`parentSpanId` 解码为十六进制，按时间排序，展开属性与错误状态 |
| `search_tags` | 按作用域（`intrinsic` / `resource` / `span`）列出时间范围内可搜索的标签名 |
| `search_tag_values` | 列出指定标签的取值（自动补充 `start`/`end`，传未带前缀的标签名如 `service.name` 时会自动解析其作用域） |
| `status` | 查看 Tempo 版本与就绪状态（`summary`），或查看 `/status` 运行时文本表（`runtime`） |
| `read_request` | 对 Tempo 任意只读路径发起 GET（如 `/api/echo`、`/ready`、`/metrics`）；拒绝 `/flush`、`/ingester/flush_shutdown`、`/ingester/shutdown` 及跨源地址 |

## 环境要求

- Node.js ≥ 20.12（在 v24.13.1 上开发和验证）
- 可访问的 Tempo（已在 Tempo 2.4.1 上验证）

## 安装与构建

```bash
cd /Users/maozi/maozi-cloud/maozi-ai-mcp/tempo-mcp-server
npm install
npm run build
```

## 配置连接

项目目录下已生成 `.env`（默认 `http://127.0.0.1:3200`，已加入 `.gitignore`）。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `TEMPO_ADDRESS` | `http://127.0.0.1:3200` | Tempo HTTP 查询地址，可带反向代理路径前缀 |
| `TEMPO_USERNAME` | 不设置 | 可选，Basic Auth 用户名 |
| `TEMPO_PASSWORD` | 不设置 | 可选，Basic Auth 密码 |
| `TEMPO_TENANT_ID` | 不设置 | 可选，多租户模式请求头 `X-Scope-OrgID` |
| `TEMPO_MCP_TIMEOUT_MS` | `30000` | 单次请求超时毫秒数，`0` 表示不限制 |

优先级：**环境变量 > `--env-file` 指定文件（替代默认 `.env`） > 默认值**。

## 验证连接

```bash
npm run check
npm run check -- --env-file /absolute/path/to/other.env
```

## 在 ZCode 中配置

在 `~/.zcode/cli/config.json` 的 `mcp.servers` 下添加（改完后重启会话）：

```json
"tempo": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/tempo-mcp-server/dist/index.js"
  ]
}
```

也可以通过 `env` 块覆盖配置：

```json
"tempo": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/tempo-mcp-server/dist/index.js"
  ],
  "env": {
    "TEMPO_ADDRESS": "http://127.0.0.1:3200"
  }
}
```

## 在 Claude Code 中配置

```bash
claude mcp add --scope user tempo -- /Users/maozi/.nvm/versions/node/v24.13.1/bin/node /Users/maozi/maozi-cloud/maozi-ai-mcp/tempo-mcp-server/dist/index.js
```

## 运行端到端测试

```bash
TEMPO_ADDRESS=http://127.0.0.1:3200 node test/e2e.mjs
```

## 已知限制

- 仅提供只读查询能力，不包含 OTLP 写入接口。
- Tempo 搜索接口单次时间窗口上限 168 小时（7 天）；新上报的链路通常有数秒延迟后才可检索。
- `get_trace` 默认最多返回 200 个 span（上限 1,000），单次返回 JSON 上限约 100 KB。
