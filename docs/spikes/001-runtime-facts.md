# D0 本机 Codex Computer Use 运行时事实验证报告（S1–S8）

- **验证日期**：2026-12-15
- **执行主机**：macOS 27.2.1（arm64），Node.js `v26.15.0`
- **测试边界**：所有动态实测均在独立隔离的 `CODEX_HOME` 与禁模型 provider 下执行，仅操作安全测试应用（计算器 `com.apple.calculator`、文本编辑 `com.apple.TextEdit`）；未读取任何 auth/secret/token 文件；未触碰企业微信或任何真实业务应用；未修改 `~/.config/codex-cu-bridge`、`~/.codex/config.toml` 或既有 `codex-cu-bridge` 安装。
- **复现脚本目录**：`/Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/spikes/`（含 `harness.mjs`、`observe.swift`、`s1_s3.mjs`、`s2.mjs`、`s2_followup.mjs`、`s4.mjs`、`s4_meta_test.mjs`、`s5.mjs`、`s6.mjs`、`s7.mjs`、`s8.mjs` 及对应 `out-*.json` 实测输出）。

---

## 一、本机版本与签名兼容矩阵（S3 静态基线）

以下命令均在 2026-12-15 本机实测通过（`codesign --verify --strict` 返回 0，签名团队均为 OpenAI OpCo, LLC `2DC432GLL2`）：

| 组件 | 实测路径 | 实测版本 | `codesign --verify --strict` | `Identifier` | `TeamIdentifier` |
|---|---|---|---|---|---|
| Homebrew Codex CLI | `/opt/homebrew/bin/codex` → `/opt/homebrew/Caskroom/codex/0.177.4/bin/codex` | `codex-cli 0.177.4` | OK | `codex` | `2DC432GLL2` |
| Bundled Codex CLI | `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` | `codex-cli 0.177.4` | OK | `codex` | `2DC432GLL2` |
| `node_repl` | `/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl` | 随 ChatGPT.app `26.1209.41427` | OK | `node_repl` | `2DC432GLL2` |
| Bundled `node` | `/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node` | 随 ChatGPT.app `26.1209.41427` | OK | `node` | `2DC432GLL2` |
| `unified-computer-use` 插件 | `~/.codex/plugins/cache/openai-bundled/unified-computer-use/26.1209.41427/` | `26.1209.41427` | N/A（JSON 配置） | — | — |
| `Codex Computer Use.app` | `~/.codex/computer-use/Codex Computer Use.app`（进程 `SkyComputerUseService`） | `26.1209.1002408`（build `1002408`） | OK | `com.openai.sky.CUAService` | `2DC432GLL2` |
| `SkyComputerUseClient` | `~/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient` | 随 `26.1209.1002408` | OK | `com.openai.sky.CUAService.cli` | `2DC432GLL2` |
| `@oai/cua` | `/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/cua/package.json` | `0.2.9` | N/A | — | — |
| `@oai/sky` | `/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/sky/package.json` | `0.8.5` | N/A | — | — |
| `ChatGPT.app` | `/Applications/ChatGPT.app` | `26.1209.41427` | — | — | — |
| Sky Native IPC 协议 | `~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/IPC/computeruse.sock`（权限 `srw-------`） | `CodexComputerUseIPC-5` | — | — | — |

---

## 二、S1–S8 逐项实测结果

### S1：隔离启动（`s1_s3.mjs`、`s4_meta_test.mjs`）

**测试方法**：使用隔离的 `CODEX_HOME`（仅含空 `config.toml`）、隔离 `cwd`、隔离 `TMPDIR`、清洗后的最小环境变量、禁用模型 provider（`direct_disabled`）及 `-c features.{apps,plugins,hooks,memories,shell_tool,multi_agent}=false -c plugins={}`，仅通过 `-c mcp_servers={ cua_repl = ... }` 挂载官方 `unified-computer-use` 的 `cua_repl`，分别实测 4 组配置：
- **S1-A**：`app-server` 与 `cua_repl.env.CODEX_HOME` 均指向隔离目录，保留 `SKY_CUA_SERVICE_PATH`。
- **S1-B**：同 S1-A，移除 `SKY_CUA_SERVICE_PATH`。
- **S1-C**：`app-server` 使用隔离目录，`cua_repl.env.CODEX_HOME` 指向宿主 `/Users/qwang/.codex`。
- **S1-D**：同 S1-A，将 `CUA_REPL_ENABLED_SURFACES` 覆写为 `"computer"`（去掉 `browser`）。

**实测事实**：
1. **MCP 服务器与配置隔离生效**：S1-A/B/C 下 `initialize` 返回的 `codexHome` 均为隔离目录；`mcpServerStatus/list` 仅返回唯一服务器 `cua_repl`（无任何用户 `~/.codex/config.toml` 中的其他 MCP 服务器或插件被加载）。
2. **`cua_repl` 进程树结构（实测 10 个进程）**：每个隔离 `codex app-server` 在首次执行 `cua_repl.js` 时拉起以下子进程树：
   - `codex app-server`（Homebrew `/opt/homebrew/bin/codex`）
   - └ `node_repl --require-browser-access`
     - └ `codex sandbox ... -- node --experimental-vm-modules <isolatedTmp>/.tmp*/kernel.js`（`network.enabled = false`；用户 JS 在此受限沙箱运行，`typeof process === "undefined"`、`typeof require === "undefined"`）
     - └ `codex sandbox ... -- node --experimental-vm-modules <isolatedTmp>/.tmp*/trusted-worker.js`（承载 `@oai/sky/service` 与 native pipe）
     - └ **`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server --listen stdio://`**（由 `node_repl` 读取 `CODEX_CLI_PATH` 内部拉起）
       - └ `git -c safe.bareRepository=explicit ls-remote https://github.com/openai/plugins.git HEAD`（S1-A/B）或 `git ls-remote https://github.com/qwang07/plugins.git HEAD`（S1-C，读取了用户 `~/.codex` 中的插件源！）
3. **`cua_repl.env.CODEX_HOME` 的实际差异**：
   - S1-A/B（`cua_repl.env.CODEX_HOME = isolatedDir`）：`cua.listApps({ emit: false })` 正常返回 31 个应用；`node_repl/events.jsonl` 写入隔离目录，不碰用户 `~/.codex` 下的用户插件源。
   - S1-C（`cua_repl.env.CODEX_HOME = ~/.codex`）：`node_repl` 的 `events.jsonl` 与内部 `codex app-server` 会落向 `~/.codex`，并触发对用户个人 plugin marketplace 的 `git ls-remote`。
4. **宿主依赖边界**：
   - 依赖系统级后台常驻服务 `SkyComputerUseService`（本机 PID `12041`，由 Codex 桌面端于 2026-12-13 启动），通过固定路径 `~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/IPC/computeruse.sock` 通信。
   - 在 `SkyComputerUseService` 已运行时，S1-B 移除 `SKY_CUA_SERVICE_PATH` 仍能正常连接并执行 `listApps`；代码检查（`@oai/sky/.../native-pipe.js`）确认仅在 pipe 不可达时才通过 `launchServices.openApplication` 按 `SKY_CUA_SERVICE_PATH` → `CODEX_HOME/computer-use/Codex Computer Use.app` → `bundleIdentifier: com.openai.sky.CUAService` 启动服务。
   - 浏览器能力（`cua.listBrowsers()`）在未提供宿主 `BROWSER_USE_ACCESS_PIPE_PATH` 时报错：`"Cannot verify browser access without the current turn"`。
   - **S1-D 实测**：将 `CUA_REPL_ENABLED_SURFACES` 设为 `"computer"` 后，`Object.keys(cua)` 收缩为 `["rewriteDocumentation","getState","computer","listApps","getApp","initialize"]`，`hasBrowsers: false`、`hasComputer: true`，浏览器 surface 被彻底移除。

---

### S2：授权边界（`s2.mjs`、`s2_followup.mjs`）

**测试方法**：在计算器与文本编辑均未运行（`runningTestApps: []`）的基线下，实测：
1. 本地拒绝（未放行前不派发）与 elicitation 回调分别返回 `cancel`、`decline`、`accept (once)`、`accept (persist: "session")`、`accept (persist: "always")`；
2. 抓包记录完整 `mcpServer/elicitation/request` 报文；
3. 检验跨进程/跨 `CODEX_HOME` 的持久授权落盘位置与绕过行为。

**实测事实**：
1. **完整 `mcpServer/elicitation/request` 实测报文**：
   ```json
   {
     "method": "mcpServer/elicitation/request",
     "id": 0,
     "params": {
       "threadId": "01a278aa-c3c4-7d43-8720-75bbbb18bf7d",
       "turnId": null,
       "serverName": "cua_repl",
       "environmentId": null,
       "mode": "form",
       "_meta": {
         "codex_approval_kind": "mcp_tool_call",
         "connector_id": "computer-use",
         "connector_name": "Computer Use",
         "persist": ["session", "always"],
         "riskLevel": "low",
         "tool_name": "get_app_state",
         "tool_params": { "app": "com.apple.calculator" },
         "tool_params_display": [
           { "display_name": "App", "name": "app", "value": "Calculator" }
         ]
       },
       "message": "Allow Computer Use to use \"Calculator\"?",
       "requestedSchema": { "type": "object", "properties": {} }
     }
   }
   ```
   关键字段实测确认：
   - `turnId` 在直接调 `mcpServer/tool/call` 时为 `null`（与官方协议及 Astra P1-3 一致）；
   - `requestedSchema` 为 `{ "type": "object", "properties": {} }`（空属性对象，`mode: "form"`）；
   - 目标应用 bundleId 位于 `params._meta.tool_params.app`（精确 bundleId 如 `com.apple.calculator`、`com.apple.TextEdit`），操作名位于 `params._meta.tool_name`，风险等级位于 `params._meta.riskLevel`。
2. **拒绝与放行效果**：
   - 返回 `{ action: "cancel" }` 或 `{ action: "decline" }`：`cua_repl.js` 返回 `isError: true`，文本 `"Computer Use was not approved to use Calculator"`；且计算器**未被拉起**（`afterCancelRunningTestApps: []`）。
   - 返回 `{ action: "accept", content: {} }`（单次 `once`）：`cua.getApp("com.apple.calculator")` 成功，且**在后台自动拉起了原本未运行的计算器**（`runningTestApps: [] -> ["com.apple.calculator"]`，证实 Astra P1-4：`getApp` 对未运行应用有启动副作用）。
   - 紧接着第二次调用 `getAXState()`：`once` 模式下再次触发 elicitation（`elicitedOnFollowupAfterOnce: true`）。
   - 在无 `x-codex-turn-metadata` / `turnId: null` 场景下，返回 `{ action: "accept", content: {}, _meta: { persist: "session" } }` 后，下一次同线程 `getAXState()` **仍然**再次触发 elicitation（`elicitedAfterSession: true`），且隔离 `CODEX_HOME` 下未生成 `computer-use/sessions/*.toml`。
3. **关键发现：全局持久授权绕过 `CODEX_HOME` 隔离与 Elicitation**：
   - 实测返回 `{ action: "accept", content: {}, _meta: { persist: "always" } }` 时，隔离 `CODEX_HOME` 下零新增授权文件（`newFilesAfterAlways: []`），而是由 `SkyComputerUseService` 直接写入**全局 per-user macOS Group Container 文件**：
     `~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/Library/Application Support/Software/ComputerUseAppApprovals.json`（键为 `approvedBundleIdentifiers` 数组）。
   - 一旦某应用出现在全局 `ComputerUseAppApprovals.json` 中，即使后续启动**全新、空白的隔离 `CODEX_HOME`** 且 elicitation 回调无条件返回 `cancel`，对应该应用的 `cua.getApp` / `get_app_state` 也会**完全跳过 `mcpServer/elicitation/request`** 直接放行到 Sky 执行层。
   - *实验副作用透明记录*：在 S2 实测验证 `persist: "always"` 存储位置时，通过隔离 `CODEX_HOME` 发送的该测试响应被全局服务落盘，导致 `ComputerUseAppApprovals.json` 末尾追加了两个安全测试应用条目（`com.apple.TextEdit`、`com.apple.calculator`）。遵循「禁止篡改 Codex 授权存储」原则，本次未手工编辑该文件；用户可在 Codex Computer Use 设置中随时撤销这两个测试应用。
4. **实测观察到 `userStoppedSession` 错误文本**：
   - 在 S2 测试 `com.apple.TextEdit` 时，Sky 返回了 `isError: true` 且消息为：
     `"This application session has been explicitly stopped by the user for this turn. Stop your work and send a final message noting they stopped the session and you're ready to continue if they want you to. Computer Use can be used again in the next assistant turn."`
   - 证实用户主动停止状态会以明确错误文本经 `cua_repl.js` 返回。

---

### S3：协议兼容（`s1_s3.mjs`、`s4_meta_test.mjs`）

**实测核心 JSON-RPC 报文与行为**：
1. **`initialize`**（入参 `clientInfo`, `capabilities: { experimentalApi: true }`）：
   - 返回：`{ userAgent: "sky-cu-spike/0.177.4 (Mac OS 27.2.1; arm64) dumb (sky-cu-spike; 0.0.1)", codexHome: "<isolated>", platformFamily: "unix", platformOs: "macos" }`。
   - 随后客户端发送 `initialized` notification。
2. **`thread/start`**（入参 `ephemeral: true`, `cwd`, `approvalPolicy.granular` 仅 `mcp_elicitations: true`）：
   - 返回：`thread.id`（UUIDv7）、`thread.ephemeral: true`、`model: "direct-disabled"`、`modelProvider: "direct_disabled"`、`approvalPolicy`、`cwd` 等 14 个顶层键。
   - 同时发出异步通知：`remoteControl/status/changed`、`thread/started`、`mcpServer/startupStatus/updated`（`status: "starting"` → `status: "ready"`, 实测 `durationMs: 211–227`）。
3. **`mcpServerStatus/list`**（工具发现与 schema）：
   - `cua_repl` 暴露且仅暴露 3 个工具，均声明 `additionalProperties: false`：
     - `js`：必填 `code: string`；可选 `title: string (1..80)`、`timeout_ms: integer (>=1, default 30000)`。
     - `js_reset`：空对象 `{}`。
     - `turn_ended`：必填 `hook_event_name: string (>=1)`、`session_id: string (>=1)`、`turn_id: string (>=1)`；带 `annotations: { idempotentHint: true }`。
4. **`mcpServer/tool/call` 实测行为**：
   - **首次 `js` 调用**：`content` 返回两段文本，第 1 段为 20,903 字符的引导文档，第 2 段为 `nodeRepl.write(...)` 输出；响应 `_meta` 含 `codex/nodeReplExecutionDurationMs` 与 `codex/toolSurface: { app, kind: "computerUse" }`。
   - **后续 `js` 调用**：不再重复输出引导文档；同一会话全局 JS 变量持久保留（实测 `__spikeMarker = "v1"` 在第 2 次调用仍为 `"v1"`）。
   - **异常返回**：JS 抛出 `new Error("spike_intentional_error")` 时，RPC 仍正常返回 result，其中 `isError: true`、`content: [{ type: "text", text: "spike_intentional_error" }]`。
   - **原生 AX diff**：`s4.mjs` 实测点击计算器按钮后，`getAXState()` 返回以 `"The following is a diff from the previous accessibility tree for Window: \"计算器\"..."` 开头的增量差异（长度 375 字符 vs 全量 1469 字符）。
   - **`_meta` 透传**：`mcpServer/tool/call` 参数中的 `_meta: { "x-codex-turn-metadata": { session_id, turn_id, thread_id } }` 会被 `codex app-server` 原样透传至 `cua_repl` 内 `nodeRepl.requestMeta["x-codex-turn-metadata"]`（`s4_meta_test.mjs` 实测证实）。
   - **`js_reset`**：返回 `{ isError: false, content: [{ type: "text", text: "js kernel reset" }] }`；彻底清空所有 JS 变量绑定（`__spikeMarker` 变为 `null`），并使下一次 `js` 调用重新输出 20,903 字符引导文档。
   - **`turn_ended`**：返回 `{ isError: false, content: [{ type: "text", text: "{}" }] }`。

---

### S4：释放机制与可观测性（`s4.mjs`、`s4_meta_test.mjs`、`observe.swift`）

**测试方法**：在计算器未运行且基线 `softwareCursorCount: 0` 的状态下，启动隔离 `app-server` 并点击计算器按钮 `"5"` 激活 Sky 控制（产生由 PID `12041` `ChatGPT Computer Use` 拥有的 `126×126` layer-0 Software Cursor 窗口）。分别在**不带**和**携带** `_meta["x-codex-turn-metadata"]` 两种条件下，按顺序执行并采样：
1. 单独调用 `cua_repl.turn_ended`；
2. 调用官方 `SkyComputerUseClient turn-ended '{"type":"agent-turn-complete","thread-id":"<our-threadId>","turn-id":"<our-turnId>"}'`；
3. 正常关闭隔离 `codex app-server`（`stdin.end()` + `SIGTERM`）；
4. 退出计算器应用。

**实测结果汇总（`out-s4.json`、`out-s4-meta.json`）**：

| 阶段 | 协议/进程状态 | Software Cursor 窗口观测（`CGWindowList`） | 菜单栏控制项观测（`AXExtrasMenuBar`） |
|---|---|---|---|
| 基线（`t0`） | 无测试进程 | `0` 个窗口 | `axTrusted: false` → `menuAccessible: false` |
| 点击计算器 `"5"` 后（`t1`） | `clicked: true` | **出现 1 个窗口**（`126×126`, `layer: 0`, `alpha: 1`, `owner: "ChatGPT Computer Use"`, `pid: 12041`, `x: 1092, y: 570`） | 不可观测（`axTrusted: false`） |
| 单独调用 `cua_repl.turn_ended`（`t2`，+300ms / +1000ms / +2500ms） | 返回 `{}`，`isError: false`；且之后仍可继续 `getAXState()` | **未清除**（`s4` 与 `s4_meta` 均持续保持 `alpha: 1`，同 `windowNumber`） | 不可观测 |
| 调用 `SkyComputerUseClient turn-ended`（`t3`，+300ms / +1000ms / +2500ms） | 进程退出码 `0`，stdout/stderr 均为空 | **未持续清除**（`s4` 出现一次 +500ms=0 / +2000ms=1 同窗口号重现；`s4_meta` 携带匹配 `thread_id`/`turn_id` 时 +300ms/+1000ms/+2500ms 全程保持 `alpha: 1`） | 不可观测 |
| 关闭隔离 `codex app-server`（`t4`，+300ms / +1000ms / +2500ms） | 退出码 `0`，0 残留子进程 | **未持续清除**（`s4` 出现一次 +500ms=0 / +2500ms=1 同 `windowNumber: 93464, alpha: 1` 重现；`s4_meta` 在 +300ms/+1000ms/+2500ms 全程保持同 `windowNumber: 93513, alpha: 1`） | 不可观测 |
| 退出计算器（`t5`） | 计算器进程退出 | 窗口 `alpha` 立即降至 `0`（`s4_meta` +500ms 捕获到 `isOnscreen: true, alpha: 0`），随后彻底从窗口列表消失（`s4` +1500ms 观测为 `0` 个窗口） | 不可观测 |

**可观测性实测结论**：
1. **无辅助功能权限时（`AXIsProcessTrusted() == false`）**：当前进程无法读取 `com.openai.codex` 的 `AXExtrasMenuBar`（`menuAccessible: false`、`stopItems: []`），无法枚举菜单栏中的「停止使用 <App>」项。
2. **无录屏权限时（`CGPreflightScreenCaptureAccess() == false`）**：`CGWindowListCopyWindowInfo` 仍可看到 `SkyComputerUseService`（`owner: "ChatGPT Computer Use"`）的窗口尺寸与位置，但 `kCGWindowName` 恒为空串 `""`，只能按 `layer == 0 && 126×126` 启发式识别，且无法归属到具体会话或应用。
3. **淡出假阳性陷阱**：窗口淡出阶段会出现 `isOnscreen: true` 但 `alpha: 0`（见 `s4_meta` `t5`），残留检测必须同时要求 `alpha > 0`。

---

### S5：多实例隔离（`s5.mjs`）

**测试方法**：同时启动 2 个隔离 `codex app-server` 实例 A（`pid 95044`）与 B（`pid 95045`），各自拥有独立 `CODEX_HOME` 与 `cwd`，并发初始化 `cua_repl`、读写 JS 全局变量、并发访问计算器 `getApp` / `getAXState`，随后对 A 执行 `js_reset`、`turn_ended` 并退出，检验 B 是否受影响。

**实测事实**：
1. **连接共存**：A 与 B 并发启动均成功，获得互异 `threadId`，均能同时连接 `SkyComputerUseService` 并并发完成 `cua.getApp("com.apple.calculator")`（A `axLen=1329`，B `axLen=1368`，均 `isError: false`）。
2. **JS 上下文完全隔离**：A 的 `globalThis.__instTag="INSTANCE_A", __counter=101` 与 B 的 `"INSTANCE_B", 201` 互不干扰；A 调用 `js_reset` 后，B 的变量与 `calcB` 绑定完好无损。
3. **A 释放与退出不影响 B**：A 调用 `turn_ended` 并正常退出（`code: 0`，0 残留子进程）后，B 仍存活且成功执行 `calcB.getAXState({ disableDiffing: true })`（`axLen=1343`，`isError: false`）。
4. **共享桌面层边界（结合 S4）**：尽管进程与 JS 上下文隔离，但 A/B 底层共享同一个 `SkyComputerUseService` 守护进程（`pid 12041`）、同一个系统剪贴板、键盘焦点与软件光标；且协议释放不能清除共享服务层的光标控制状态。

---

### S6：截图路径与落盘核查（`s6.mjs`）

**测试方法**：对计算器依次调用 `cua.computer.get_app_state({ app: "com.apple.calculator", disableDiff: true })`、`app.getScreenshot({ emit: false })`、`app.getScreenshot()`，并在调用前、调用中、关闭 `app-server` 后对隔离 `TMPDIR`、系统 `os.tmpdir()`、`/tmp` 及 Sky Group Container 做文件系统全量快照比对。

**实测事实**：
1. **底层返回本地 `file://` URL（非 `data:` 内存 URL）**：
   - `raw.screenshot.url` 实测 `urlScheme: "file:"`，前缀为 `file:///var/folders/5m/pfrq2m_j2r946vgxzvyy2zpc0000gn/T/com.openai.sky.CUAService/...`（长度 156 字符）。
   - `@oai/cua` 的 `screenshot_bytes.js` 通过 `fs.readFile(fileURLToPath(url))` 读取该文件为 JPEG 字节（魔数 `ffd8ffe000104a4649460001`，49,404 字节），再由 `nodeRepl.emitImage` 编码为 MCP/JSON-RPC `image` block（`mimeType: "image/jpeg"`，base64 长度 65,892 字符）返回。
2. **文件系统落盘对比**：
   - **隔离 `TMPDIR` 与 `/tmp`**：`added: []`、`modified: []`（`sky-cu` 侧自身零落盘）。
   - **macOS 系统 `$TMPDIR/com.openai.sky.CUAService/`**：一次 S6 测试（含 `get_app_state` + 两次 `getApp`/`getScreenshot`）**新建了 5 个 `.jpeg` 临时截图文件**（包括根目录下与 `1/`、`2/` 子目录内，单文件 ~49 KB）。
   - **关闭 `app-server` 后**：这 5 个 `.jpeg` 文件**全部继续留在磁盘上**（`fsDiffAfterStop.sysTmp.added` 仍含全部 5 个文件）；同时该目录中存在更早日期留存的非本次测试 JPEG 文件。Sky 底层自动清理这些临时截图的触发条件与时间点**未验证**（见「三、未验证项」U6）。
   - **Group Container**：`Analytics.db` 的 `mtimeMs` 在每次调用时更新。

---

### S7：异常中断与迟到写入（`s7.mjs`）

**测试方法**：设计 4 组故障注入：
1. **客户端超时（300ms）且不杀 `app-server`**，远端 JS 休眠 1500ms 后改写 `globalThis.__lateWrite = "LATE_EXECUTED"`；
2. **使用 `cua_repl.js` 原生 `timeout_ms: 250`** 执行 1200ms 休眠与状态写入；
3. **在途 JS（4000ms）期间对 `codex app-server` 发 `SIGTERM`**；
4. **在途 JS（4000ms）期间对 `codex app-server` 发 `SIGKILL`**。

**实测事实**：
1. **Case 1（客户端超时不杀进程）**：
   - 客户端在 300ms 超时（`rpcId: 4`），但远端 JS **继续执行完毕**；
   - 约 1.5s 后 stdout 收到 **迟到 JSON-RPC 响应**（`id: 4, isError: false, lastText: "FINISHED_LATE"`）；
   - 后续调用确认 `globalThis.__lateWrite === "LATE_EXECUTED"`（迟到副作用真实发生）。
2. **Case 2（原生 `timeout_ms: 250`）**：
   - 375ms 返回 `isError: true`，文本：`"js execution timed out; kernel reset, rerun your request"`；
   - `cua_repl` 内部自动重置了 JS 内核：等待 1500ms 后检查，`__nativeLate` 为 `UNDEFINED_OR_RESET`（迟到赋值未生效），且下一次 `js` 调用重新吐出 20,903 字符引导文档。
3. **Case 3（在途 `SIGTERM`）**：
   - `codex app-server` 优雅退出（`code: 0`）；+500ms 与 +1500ms 检查，全部 **9 个子孙进程均自动退出**（`aliveDescendants: []`）。
4. **Case 4（在途 `SIGKILL`）**：
   - `codex app-server` 立即终止（`signal: "SIGKILL"`），但**全部 9 个子孙进程（`node_repl`、`kernel.js`、`trusted-worker.js`、内部 `codex app-server` 等）在 +500ms 与 +1500ms 均继续存活成为孤儿进程**（直到测试 harness 逐一清理才退出）。

---

### S8：零模型调用验证（`s8.mjs`）

**测试方法**：在 `127.0.0.1:<ephemeralPort>` 启动本地 HTTP 陷阱服务器作为 `model_providers.direct_disabled.base_url`，进行 3 组实验：
1. **正对照（正常 CUA 生命周期）**：`initialize` → `thread/start` → `mcpServerStatus/list` → `cua_repl.js (listApps)` → `js_reset` → `turn_ended` → `stop`；
2. **负对照 A（显式发送 `turn/start` 指向本地 trap）**：验证禁模型 provider 配置确实生效且不会绕道 OpenAI 云端；
3. **负对照 B（显式发送 `turn/start` 指向 `http://127.0.0.1:9/v1`）**：验证默认禁模型配置在误触发时的失败行为。

**实测事实**：
1. **正对照**：本地 HTTP trap 收到 **0 个请求**（`httpRequestsHitTrap: 0`）；`turn/*`、`item/*` 事件计数为 **0**；全部通知仅为 `remoteControl/status/changed`、`thread/started`、`mcpServer/startupStatus/updated`。
2. **负对照 A**：误发 `turn/start` 时，请求确实命中本地 trap（`POST /v1/responses`，35,867 bytes），同时触发 `turn/started`、`item/started`、`item/completed`、`turn/completed`（证实 `model_providers.direct_disabled` 严格劫持了模型出站端点，不访问 OpenAI 云端）。
3. **负对照 B**：`http://127.0.0.1:9/v1` 在误发 `turn/start` 时立刻本地连接失败（`Connection failed: error sending request`）并发出 `turn/started`、`item/*`、`error` 通知，可被事件断路器捕获。
4. **精确口径边界**：已证实「**零模型推理 / 零模型 token 消耗**」，但**不等于进程树完全零外网请求**（见 S1：`node_repl` 内部 `codex app-server` 启动时会发起 `git ls-remote https://github.com/openai/plugins.git HEAD`）。

---

## 三、未验证项与后续验证方法

| 编号 | 未验证项 | 未验证原因 | 后续验证方法 |
|---|---|---|---|
| U1 | 本机具备 macOS 辅助功能权限（`AXIsProcessTrusted() == true`）时 `AXExtrasMenuBar` 对「停止使用 <App>」项的实时可见性与 `turn_ended` 后的菜单项变化 | 当前执行终端/代理进程未获授辅助功能权限（实测 `axTrusted: false`） | 在已授辅助功能权限的终端（或 D5 由用户授权的宿主）中运行 `observe`，在计算器激活与调用 `turn_ended` / 退出后比对 `menu.stopItems` |
| U2 | `SkyComputerUseService` 未运行时的冷启动行为与耗时 | 实测期间系统已有常驻 `SkyComputerUseService`（PID `12041`，由用户 Codex 桌面端启动），遵循红线未停止用户常驻服务 | 在退出 Codex 桌面端与 `SkyComputerUseService` 的干净测试环境中，测试无 `SKY_CUA_SERVICE_PATH` 与有 `SKY_CUA_SERVICE_PATH` 两种冷启动耗时 |
| U3 | `SkyComputerUseService` 在客户端退出后、目标应用不退出时，Software Cursor 的自然空闲回收超时时长 | S4 仅采样至 +2500ms，未做长达数分钟的等待（但基线前一次残留窗口在 ~2–3 分钟后已自然消失） | 激活计算器后关闭 `app-server` 并保持计算器打开，每 5s 轮询 `observe` 直到 `windows` 为空，记录精确回收秒数 |
| U4 | 携带 `_meta["x-codex-turn-metadata"]` 时 `persist: "session"` 是否会在同线程内免除第二次 elicitation | S2 在首次测试 `persist: "always"` 后目标测试应用已被全局持久化跳过 elicitation；未在另一未授权安全测试应用上复测带 `x-codex-turn-metadata` 的 `persist: "session"` | 撤销测试应用全局持久授权后，携带 `x-codex-turn-metadata` 连续发起两次 `get_app_state` 并在第一次返回 `_meta: { persist: "session" }` 观察第二次是否仍触发 elicitation |
| U5 | 真实中文字段 `paste` 与用户剪贴板并发保护行为 | 属于 D3/D5 交互功能验证范围，D0 聚焦底层运行时边界 | 在 D5 使用 TextEdit 写入中文并校验操作前后 `pbpaste` 内容一致 |
| U6 | `SkyComputerUseService` 自动清理 `$TMPDIR/com.openai.sky.CUAService/` 临时 JPEG 的触发条件与时机 | `s6.mjs` 仅在 `app-server` 退出后做了快照对比（5 个文件仍在磁盘），未在退出计算器后及多时间点做对照快照 | 在 `app-server` 退出后、退出目标应用后及间隔 1/5/15 分钟分别快照 `$TMPDIR/com.openai.sky.CUAService/`，记录文件保留规律 |
| U7 | 关闭 `SKY_ENABLE_AUDIO` / `NODE_REPL_ENABLE_AUDIO` 对 `cua_repl` 启动与音频能力移除的实际效果 | D0 仅实测了 `CUA_REPL_ENABLED_SURFACES="computer"`（S1-D），未在 spike 脚本中覆写这两个音频环境变量 | 在 D2 启动测试中移除或置 `"0"` `SKY_ENABLE_AUDIO` 与 `NODE_REPL_ENABLE_AUDIO`，验证 `cua_repl` 正常启动且 `start_audio_recording` 不可用或被拒 |

---

## 四、对 D1–D3 架构的锁死结论与停机条件裁决

逐项对照 Astra 审查报告中设定的 D0 停机条件与架构收敛要求，给出最终工程裁决：

| 停机/收敛议题 | D0 实测依据 | D1–D3 锁死结论 |
|---|---|---|
| **1. 权限模型（P0-2）** | S2 证实全局 `ComputerUseAppApprovals.json` 中的应用会完全绕过 `mcpServer/elicitation/request`，且 `_meta.persist="always"` 会穿透隔离 `CODEX_HOME` 污染全局文件 | **锁死权限交集与前置拦截**：① 所有工具派发前必须在 `sky-cu` 本地策略引擎按精确 `bundleId` 校验（未配置默认 `deny`）；② `sky-cu` 的 elicitation 处理器**严禁**返回 `persist: "always"`，只允许返回单次 `accept`（`{ action: "accept", content: {} }`）或拒绝 `cancel`；③ `cua_repl.env.CODEX_HOME` 与 `app-server` 同样指向隔离目录，避免读取用户 `~/.codex` 插件源。 |
| **2. 只读边界（P1-4）** | S2 证实 `cua.getApp()` 会后台拉起未运行应用；S1 证实 `listApps()` 返回含 `lastUsedDate`/`useCount`/`isRunning` 的全部 31 个应用；S1-D 证实 `CUA_REPL_ENABLED_SURFACES="computer"` 移除 browser surface | **锁死只读无副作用约束**：① `list_apps` 在 `sky-cu` 侧过滤掉未授权与敏感统计字段，默认仅返运行中应用；② `inspect_app` / `screenshot` 调用 `getApp()` 前必须先通过 `listApps({ emit: false })` 校验目标 `bundleId` 的 `isRunning === true`，未运行直接拒绝，绝不隐式拉起；③ 启动 `cua_repl` 时将 `CUA_REPL_ENABLED_SURFACES` 锁死为 `"computer"`（关闭 browser surface，S1-D 已证实）；关闭 `SKY_ENABLE_AUDIO` / `NODE_REPL_ENABLE_AUDIO` 作为 D2 启动验证项落实（见 U7）。 |
| **3. 释放能力与并发执行器（P0-4 / P0-6 / 停机条件）** | S4 证实 `cua_repl.turn_ended`、`SkyComputerUseClient turn-ended`、以及关闭隔离 `app-server` 均不能在 +2.5s 内清除 `SkyComputerUseService` 的 Software Cursor；无辅助功能权限时 `AXExtrasMenuBar` 不可读 | **触发停机条件——禁止并行桌面控制，锁死单活跃执行器**：① 一期 D2/D3 锁死「多 MCP 客户端可同时连入 daemon + 全局单一活跃桌面执行器 + 全局串行桌面操作队列」，不实现多执行器并发写；② `release` 严格执行协议释放（`turn_ended` + 关闭子进程）并返回三态观测结构 `{ protocolEnded, processExited, observation: "clean" \| "residual_detected" \| "unknown", ownershipVerified, reason }`；无辅助功能权限时如实报 `unknown`（或仅在 `alpha > 0` 窗口可见时附带 `residual_detected` 且 `ownershipVerified: false`），不盲点菜单栏。 |
| **4. 截图零落盘口径（P1-6 / 停机条件）** | S6 证实 `SkyComputerUseService` 每次 `get_app_state` 均向 `$TMPDIR/com.openai.sky.CUAService/` 写入 JPEG 文件且不随 `app-server` 退出清理；`sky-cu` 侧临时目录零写入 | **触发停机条件——收缩产品承诺**：严禁对外或文档宣称「端到端零落盘」；拆分为两条可验证口径：① **`sky-cu` 自身零落盘（强制红线，D3/D5 验收）**；② **底层 `SkyComputerUseService 26.1209.1002408` 存在系统临时目录 JPEG 落盘行为（已实测记录，文档明确披露）**。同时限制单图与在途图像内存上限。 |
| **5. 异常中止、内核重置与进程树清理（P0-5 / P1-5）** | S7 证实：客户端超时不杀进程会产生迟到写入与迟到响应；原生 `timeout_ms` 会重置 JS 内核；`SIGKILL` 仅杀父进程会遗留全部 9 个子孙孤儿进程 | **锁死 D2 执行器强约束**：① 每次 `cua_repl.js` 必传原生 `timeout_ms`（小于外层 RPC 超时）；② 任何超时/取消/EOF 立刻进入 `DRAINING`，丢弃旧 `generation` 迟到响应，写操作超时必返 `OUTCOME_UNKNOWN` 且禁止重试；③ 内核超时或 `js_reset` 后立即递增 `generation` 并使全部旧 `snapshotId` 失效；④ `spawn` 必须使用 `detached: true` 建立独立进程组，强杀时对整个进程组发送 `SIGTERM` → `SIGKILL`（`process.kill(-pid, ...)`），杜绝 9 个孤儿进程残留。 |
| **6. 零模型调用与版本门禁（P1-1 / P1-2）** | S8 证实禁模型 provider + RPC 白名单实现 0 模型调用与 0 `turn/*`/`item/*` 事件；S1 证实内部 `codex app-server` 会触发 `git ls-remote`；S3 固化了完整版本与 `2DC432GLL2` 签名矩阵 | **锁死 D2 启动门禁**：① 精确声明「零 Codex 模型调用 / 零 token 消耗」，不宣称「全运行时离线」；② 强制出站 RPC 白名单（仅允许 `initialize`、`initialized`、`thread/start`、`mcpServerStatus/list`、`mcpServer/tool/call`）+ 禁模型 provider + `turn/*`/`item/*` 断路器 + 禁止回退 `~/.codex`；③ 启动前校验二进制 `codesign --verify --strict`、`TeamIdentifier == 2DC432GLL2`、工具 schema（`js`/`js_reset`/`turn_ended`）与兼容版本矩阵，不匹配直接停机拒绝启动。 |
