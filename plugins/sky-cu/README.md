# sky-cu

`sky-cu` 在 macOS 上通过本地 MCP 接入 Codex Sky Computer Use。工具连接与管理连接使用分开的 Unix Socket。`sky-cu` 使用独立的策略、审计日志和 Codex 运行目录。它可与现有 `codex-cu-bridge` 并行部署，两者各自管理进程与配置。

## 平台支持

`sky-cu` 当前仅支持 macOS（`darwin`）。非 macOS 环境启动时返回 `RUNTIME_INCOMPATIBLE`。

- 运行时依赖 macOS 版 Codex CLI、OpenAI 签名的 `unified-computer-use` 插件、`SkyComputerUseService`、Unix Socket 和 macOS 原生观测接口。
- Windows 适配未实现，也未验证。需先在安装 Windows 版 Codex 与 Computer Use 的主机上实测运行时路径、代码签名和 `@oai/sky` 接口后再规划实现。

## 权限与运行边界

- 每次操作都受 `sky-cu` 应用策略、Sky 权限和适用的会话审批共同约束。`list_apps` 只显示已授权且正在运行的应用。
- MCP 提供 `list_apps`、`inspect_app`、`screenshot`、`click`、`type_text`、`press_key`、`scroll`、`batch`、`wait_for`、`release`、`status` 共 11 个工具。
- 用 `ctrl`、`super`（别名 `cmd`、`command`）、`alt` 或 `shift` 作为 `press_key` 的修饰键，例如 `super+f`。
- 守护进程在所有会话间串行执行 Sky 操作。用 `inspect_app` 取得 `snapshotId`。按元素索引操作时，将当前快照 ID 填入 `snapshot_id`。
- `release` 只释放当前连接的会话。结果分别报告协议是否结束、进程是否退出与桌面观测状态。桌面观测有三态，分别是 `clean`、`residual_detected` 和 `unknown`。
  宿主应用（`com.openai.codex` 或 `com.openai.chat`）未运行时，探针读不到 Computer Use 菜单，桌面观测返回 `unknown`，原因为 `menu_host_not_running`。
- `screenshot` 单独检查截图权限。`sky-cu` 在内存中返回原生 MCP 图像。底层 Sky 截图实现曾在系统临时目录写入 JPEG。 [运行时实测记录](docs/spikes/001-runtime-facts.md)
- `sky-cu` 的 Sky 执行路径不调用 Codex 模型。底层 Codex app-server 启动时曾执行 `git ls-remote https://github.com/openai/plugins.git HEAD`。 [运行时实测记录](docs/spikes/001-runtime-facts.md)

## 批量操作

用 `batch` 在同一应用内按顺序执行 1–20 步。守护进程只排队一次。每批只调用一次 `cua_repl.js`。允许的步骤为 `click`、`type_text`、`press_key`、`scroll`、`inspect_app`、`screenshot` 和 `sleep`。在顶层指定 `app_id` 和可选的 `snapshot_id`。整批先校验参数和每个动作的权限。

- 每批至少包含一个桌面动作。每次 `sleep` 等待 10–2000 毫秒。累计等待最多 5000 毫秒。排队、启动、切换会话与执行共用超时预算。
- 每次 `type_text` 最多输入 4000 个字符。每批最多输入 16000 个字符。展开文本分段、换行、制表符和定位点击后，每批最多执行 64 个原生操作。
- 先用 `inspect_app` 取得当前快照。使用 `element_index` 时必须提供 `snapshot_id`。只在计算器按键等静态控件上复用多个索引。遇到弹窗、切页或动态列表时，分批执行并重新读取快照。`verify: true`、`scroll`、`inspect_app` 或 `screenshot` 之后禁止继续使用索引。
- 每批最多执行一次 `inspect_app` 和一次 `screenshot`。批内 `inspect_app` 读取完整辅助功能树（AX），再筛选所请求的文本。批次消耗旧快照。只有整批成功且最后一步是 `inspect_app` 时才返回新 `snapshotId` 和 `generation`。
- 在 `results` 中按顺序查看每步结果。文本结果上限为 64 KiB。发生截断时检查 `truncated`。验证差异 `observedDiff` 会遮盖本批输入的多字符分段。显式请求的 AX 和截图保留真实界面内容。截图通过原生 MCP `image` 块单独返回。单步截图与批量截图共用一个交付槽位。
- **批次没有事务回滚。** 发生异常时立即停止后续步骤。遇到 `OUTCOME_UNKNOWN` 时先检查实际界面，切勿自动重放。旧守护进程返回 `UNSUPPORTED_CAPABILITY` 时，客户端直接报告错误。
- 管理连接撤权时，守护进程取消失去权限的排队和在途任务。交付观察结果前再次核验权限。重新授权不会恢复已取消的任务。单次 REPL 调用中的原生操作可先于撤权生效。撤权无法撤销已生效的操作或收回已发送的数据。

## 临时文件边界

每次启动 app-server 时，`sky-cu` 在隔离的 Codex 主目录下创建独占的 `tmp/run-<uuid>` 目录。`release` 确认本轮进程组退出并核对目录归属后，只清理本轮目录。它保留历史目录和其他实例的目录。清理失败时检查审计事件 `tmp_cleanup_failed`。清理结果不改变 `release` 的五个返回字段。

清理使用私有目录、禁止跟随符号链接的打开方式和设备号、inode、用户身份校验。Node.js 标准库缺少 `openat` 与 `unlinkat`。路径校验和删除之间仍存在竞态窗口。底层 `SkyComputerUseService` 还会在系统 `$TMPDIR/com.openai.sky.CUAService/` 写入临时 JPEG。该共享目录不受 `sky-cu` 管理。`release` 不清理该目录。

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

用 `policy set` 选择 `deny`、`read-only` 或 `interactive`。`read-only` 默认关闭截图。`interactive` 默认开启截图。用 `--screenshot=true` 或 `--screenshot=false` 显式设置截图权限。守护进程在线时，策略命令通过管理连接即时更新排队和在途任务的授权。离线时，策略命令直接读写本地策略。遇到 `POLICY_CORRUPT` 时修复 `policy.json`。确认要从空策略重建时，在 `policy set` 上使用 `--force-reset`。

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
