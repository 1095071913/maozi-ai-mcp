# prometheus-mcp-server

本地使用的 Prometheus MCP server（stdio 传输，只读查询）。Claude Code、ZCode 等 AI 客户端通过它执行 PromQL 即时/范围查询、发现指标与标签、查看抓取目标、告警、规则与服务器状态。

## 提供的工具

所有工具均为只读（`readOnlyHint: true`），不会修改 Prometheus 配置或触发 reload/quit。

| 工具 | 用途 |
|---|---|
| `query` | 执行 PromQL 即时查询（返回 vector / matrix / scalar / string，保留 `"NaN"`、`"+Inf"` 原始字符串） |
| `query_range` | 执行 PromQL 范围查询，自动按 `points` 选择合适步长，支持显式 `step`，超 11,000 点提前拦截 |
| `series` | 按标签选择器列出匹配的时间序列 |
| `labels` | 列出时间范围内的标签名 |
| `label_values` | 列出单个标签的取值（查指标名传 `label: "__name__"`） |
| `metadata` | 查询指标的类型、说明与单位（支持精确名称或子串过滤） |
| `targets` | 列出抓取目标及其健康状态、最近抓取耗时与错误信息，带 up/down 汇总 |
| `alerts` | 列出 firing / pending 状态的告警 |
| `rules` | 列出记录规则与告警规则分组及其求值状态 |
| `status` | 查看 Prometheus 版本、运行时长、保留期与 TSDB 基数，或查看 `config` / `flags` / `tsdb` / `walreplay` / `runtime` |
| `read_request` | 对 Prometheus 任意只读路径发起 GET（如 `api/v1/query_exemplars`、`api/v1/targets/metadata`、`/-/ready`、`/metrics`）；拒绝 `/-/reload`、`/-/quit` 及跨源地址 |

## 环境要求

- Node.js ≥ 20.12（在 v24.13.1 上开发和验证）
- 可访问的 Prometheus（已在 Prometheus 2.51.2 上验证）

## 安装与构建

```bash
cd /Users/maozi/maozi-cloud/maozi-ai-mcp/prometheus-mcp-server
npm install
npm run build
```

## 配置连接

项目目录下已生成 `.env`（默认 `http://127.0.0.1:9090`，已加入 `.gitignore`）。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PROMETHEUS_ADDRESS` | `http://127.0.0.1:9090` | Prometheus 地址，可带反向代理路径前缀 |
| `PROMETHEUS_USERNAME` | 不设置 | 可选，Basic Auth 用户名 |
| `PROMETHEUS_PASSWORD` | 不设置 | 可选，Basic Auth 密码 |
| `PROMETHEUS_MCP_TIMEOUT_MS` | `30000` | 单次请求超时毫秒数，`0` 表示不限制 |

优先级：**环境变量 > `--env-file` 指定文件（替代默认 `.env`） > 默认值**。

## 验证连接

```bash
npm run check
npm run check -- --env-file /absolute/path/to/other.env
```

## 在 ZCode 中配置

在 `~/.zcode/cli/config.json` 的 `mcp.servers` 下添加（改完后重启会话）：

```json
"prometheus": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/prometheus-mcp-server/dist/index.js"
  ]
}
```

也可以通过 `--env-file` 或 `env` 块覆盖配置：

```json
"prometheus": {
  "type": "stdio",
  "command": "/Users/maozi/.nvm/versions/node/v24.13.1/bin/node",
  "args": [
    "/Users/maozi/maozi-cloud/maozi-ai-mcp/prometheus-mcp-server/dist/index.js"
  ],
  "env": {
    "PROMETHEUS_ADDRESS": "http://127.0.0.1:9090"
  }
}
```

## 在 Claude Code 中配置

```bash
claude mcp add --scope user prometheus -- /Users/maozi/.nvm/versions/node/v24.13.1/bin/node /Users/maozi/maozi-cloud/maozi-ai-mcp/prometheus-mcp-server/dist/index.js
```

## 运行端到端测试

```bash
PROMETHEUS_ADDRESS=http://127.0.0.1:9090 node test/e2e.mjs
```

## 已知限制

- 仅提供只读查询能力，不包含管理接口（如 reload、TSDB snapshot/delete）。
- 单次范围查询跨度上限 30 天、单序列最多 11,000 点，单次返回 JSON 上限约 100 KB，超出时会返回缩小查询范围的提示。
