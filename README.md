# sky-cu

`sky-cu` 在 macOS 上通过本地 MCP 接入 Codex Sky Computer Use。工具连接与管理连接使用分开的 Unix Socket。`sky-cu` 使用独立的策略、审计日志和 Codex 运行目录。它可与现有 `codex-cu-bridge` 并行部署，两者各自管理进程与配置。

## 权限与运行边界

- 每次操作都受 `sky-cu` 应用策略、Sky 权限和适用的会话审批共同约束。`list_apps` 只显示已授权且正在运行的应用。
- MCP 提供 `list_apps`、`inspect_app`、`screenshot`、`click`、`type_text`、`press_key`、`scroll`、`wait_for`、`release`、`status` 共十个原子工具。
- 守护进程在所有会话间串行执行 Sky 操作。用 `inspect_app` 取得 `snapshotId`。按元素索引操作时，将当前快照 ID 填入 `snapshot_id`。
- `release` 只释放当前连接的会话。结果分别报告协议是否结束、进程是否退出与桌面观测状态。桌面观测有三态，分别是 `clean`、`residual_detected` 和 `unknown`。
- `screenshot` 单独检查截图权限。`sky-cu` 在内存中返回原生 MCP 图像。底层 Sky 截图实现曾在系统临时目录写入 JPEG。 [运行时实测记录](docs/spikes/001-runtime-facts.md)
- `sky-cu` 的 Sky 执行路径不调用 Codex 模型。底层 Codex app-server 启动时曾执行 `git ls-remote https://github.com/openai/plugins.git HEAD`。 [运行时实测记录](docs/spikes/001-runtime-facts.md)

## 构建与使用

使用 Node.js 22.5.0 或更高版本构建。构建产物是可执行的 `dist/sky-cu.mjs` 单文件。

```sh
npm run build
./dist/sky-cu.mjs --version
./dist/sky-cu.mjs doctor --json
./dist/sky-cu.mjs policy show
./dist/sky-cu.mjs policy set com.apple.calculator read-only --screenshot=false
./dist/sky-cu.mjs policy remove com.apple.calculator
./dist/sky-cu.mjs status --json
./dist/sky-cu.mjs release --json
./dist/sky-cu.mjs stop --json
```

用 `doctor` 检查运行时兼容性、桌面残留、策略和套接字路径。用 `status` 查看守护进程是否运行。这两条命令均不启动守护进程或 Sky。`mcp` 在首次工具调用时连接或启动守护进程。MCP 的 `status` 保持 Sky 运行时空闲。

用 `policy set` 选择 `deny`、`read-only` 或 `interactive`。`read-only` 默认关闭截图。`interactive` 默认开启截图。用 `--screenshot=true` 或 `--screenshot=false` 显式设置截图权限。守护进程在线时，策略命令通过管理连接即时更新队列授权。离线时，策略命令直接读写本地策略。遇到 `POLICY_CORRUPT` 时修复 `policy.json`。确认要从空策略重建时，在 `policy set` 上使用 `--force-reset`。

在需要释放的 MCP 会话内调用 `release`。CLI 的 `release` 只作用于它自己的工具连接。用 `stop` 停止整个守护进程。重复运行 `stop` 会报告守护进程已停止。

## 接入 MCP 客户端

在 Antigravity 的 MCP 管理页打开 **View raw config**。将 `sky-cu` 条目加入 `mcpServers`，并替换文件的绝对路径。用 `command -v node` 查找 `node` 的绝对路径。 [Antigravity MCP 文档](https://antigravity.google/docs/mcp/)

```json
{
  "mcpServers": {
    "sky-cu": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/sky-cu/dist/sky-cu.mjs", "mcp"]
    }
  }
}
```

在 Claude Code 中注册同一个 MCP 入口。将示例里的两个路径替换成实际的绝对路径。 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)

```sh
claude mcp add --transport stdio sky-cu -- /absolute/path/to/node /absolute/path/to/sky-cu/dist/sky-cu.mjs mcp
```

用客户端的 `sky-cu` 工具列表核对接入结果。真实 Antigravity、Claude Code 与 Sky 会话接入未验证。可在允许使用 Sky 的 macOS 环境中调用 `status`，再对已授权的测试应用调用 `inspect_app` 进行验证。

## 测试

运行 `npm test` 执行测试。D4 集成测试重建单文件产物，并用模拟 app-server 验证工具调用。限制 Unix Socket 监听的沙箱可运行 `node --test tests/mcp-cli.test.mjs` 中的 MCP 握手、工具参数校验与离线 CLI 用例。真实 Unix Socket 用例需要允许本地监听的环境。
