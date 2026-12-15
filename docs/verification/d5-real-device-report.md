# D5 真机端到端验收与 10 项故障注入报告

## 一、验收基线与环境边界

- **验收日期**：2026-12-15
- **最终验收基线 Commit**：`87f68f3`（`dist/sky-cu.mjs` 单文件构建产物 `1,269,147 bytes`）
- **测试主机**：macOS `27.2.1`（Build `26B131`, arm64），Node.js `v26.15.0`
- **本机运行时版本（`dist/sky-cu.mjs doctor --json` 实测）**：
  - `unified-computer-use` 插件：`26.1209.41427`
  - Homebrew `codex-cli`：`0.177.4`
  - Bundled `codex-cli`：`0.177.4`
  - `Codex Computer Use.app` (`skyService`)：`26.1209.1002408`
  - `@oai/cua`：`0.2.9`
  - `@oai/sky`：`0.8.5`
- **安全边界与隔离约束**：
  - 全程仅使用独立临时 `SKY_CU_HOME`（`/tmp/sky-cu-d5-*`），未修改 `~/.config/sky-cu`、`~/.config/codex-cu-bridge`、`~/.local/share/codex-cu-bridge`、`~/.codex/config.toml`。
  - 真机桌面操作仅涉及系统安全测试应用 **计算器（`com.apple.calculator`）** 与 **文本编辑（`com.apple.TextEdit`）**，未触碰企业微信（`com.tencent.WeWorkMac`）或任何业务应用。
  - 未读取、未打印任何 auth / secret / token 文件。
- **复现脚本与实测产物目录**：`/Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/d5-e2e/`（`u7-check.mjs`、`e2e-real.mjs`、`fault-injection.mjs`、`out-e2e-real.json`、`out-fault-injection.json`、`real-e2e-audit.jsonl`）。

---

## 二、D5 真机实测暴露并闭环的 2 项真实缺陷

在 D5 真机执行期间共暴露 2 项仅在真实 `codex-cli 0.177.4` / `cua_repl 26.1209.41427` 下触发的缺陷，均已按流程上报、修复、补回归单测并在最终基线 `87f68f3` 上复验通过：

| 序号 | 缺陷现象 | 根因 | 修复 Commit 与复验结果 |
|---|---|---|---|
| 1 | `SKY_CU_HOME` 位于 macOS 系统别名路径（如 `/tmp/...`、`os.tmpdir()`）时，真实 `codex app-server` 启动报 `RUNTIME_INCOMPATIBLE` | 真实 `codex-cli` 在 `initialize` 中返回 canonicalized 路径 `/private/tmp/...`，`src/codex/app-server.mjs` 未对隔离目录做 `fs.realpathSync` 规范化 | `20cbd26`（`fix(app-server): canonicalize isolated runtime directories for macOS system aliases`）；新增回归单测，真机 `/tmp/sky-cu-d5-u7-symlink` 与 `/tmp/sky-cu-d5-e2e-home` 均通过 |
| 2 | 真实 `cua_repl` 首轮执行并 `release` 后，任意二次 `SessionRuntime.start()` 永久失败报 `RUNTIME_INCOMPATIBLE` (`isolated_config`) | 真实 `cua_repl 26.1209.41427` 首次运行会向隔离 `CODEX_HOME/config.toml` 追加 167 字节 `notify = [".../SkyComputerUseClient", "turn-ended"]`，触发 `app-server.mjs` 的 `stat.size !== 0` 拒绝断言 | `87f68f3`（`fix(app-server): truncate owned isolated config.toml before launch`）；保留 `O_NOFOLLOW`、`isFile`、`uid`、`nlink === 1` 校验后执行 `ftruncateSync(fd, 0)`；新增清零与符号链接/硬链接拒绝回归单测，真机连续多轮 `release` 后重启通过 |

---

## 三、构建与单测基线

执行命令：

```sh
cd /Users/qwang/Documents/Projects/sky-cu && npm run build && npm test
```

实测结果：
- 构建产物：`dist/sky-cu.mjs`（`1,269,147 bytes`）
- 自动化测试：**137/137 通过**（`pass: 137, fail: 0, cancelled: 0, skipped: 0`，耗时 `7,972 ms`）

---

## 四、真实 Sky 端到端链路实测（`dist/sky-cu.mjs mcp` + 计算器 + TextEdit）

执行命令：

```sh
node /Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/d5-e2e/u7-check.mjs
node /Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/d5-e2e/e2e-real.mjs
```

总耗时：`u7-check.mjs` 双路径共 `7,143 ms`（`/tmp` 别名 `3,550 ms`、`/private/tmp` `3,593 ms`）；`e2e-real.mjs` 全量 6 阶段共 `43 s`（退出码 `0`）。

| 验证阶段 | 验证项 | 耗时 | 实测结果 |
|---|---|---|---|
| **D0 U7 音频关闭验证** | `SKY_ENABLE_AUDIO=0` + `NODE_REPL_ENABLE_AUDIO=0` + `CUA_REPL_ENABLED_SURFACES="computer"` 启动真实 `codex app-server` | `3,550 ms` | 通过。真实 `app-server` 正常握手并返回 3 个工具（`js`, `js_reset`, `turn_ended`），`cua.listApps` 返回 30 个应用；`Object.keys(cua)` 为 `["computer","getApp","getState","initialize","listApps","rewriteDocumentation"]`，`Object.keys(cua.computer)` 不含音频接口，`release` 正常退出 |
| **Phase 1：离线 CLI** | `--version --json`、`doctor --json`、`status --json` | `1,742 ms` | 通过。`version: "0.1.0"`；`doctor` 返回 `codexRuntime.compatible: true`、全部 6 个组件版本匹配、`skyResiduals.observation: "unknown"`（`reason: "accessibility_unavailable"`）；`status` 返回 `running: false`，未启动守护进程且未创建 `daemon.sock` |
| **Phase 2：策略与未运行拒绝** | 10 工具清单校验、未配置应用拒绝、损坏 `policy.json` 拒绝（但 `release` 放行）、`--force-reset` 恢复、未运行应用只读拒绝 | `4,394 ms` | 通过。`tools/list` 精确暴露 10 个原子工具（无 `batch_js`）；初始 `status` 为 `executorState: "NEW"`；未配置应用返回 `POLICY_DENIED`；损坏 JSON 返回 `POLICY_CORRUPT` 且 `release` 返回 `not_active_owner`（`isError: false`）；`--force-reset` 后对未运行的计算器调用 `inspect_app` 返回 `APP_NOT_RUNNING`，且 `pgrep -x Calculator` 确认**未后台拉起计算器**；随后 `release` 返回 `{ protocolEnded: true, processExited: true, observation: "unknown", ownershipVerified: false, reason: "accessibility_unavailable" }` |
| **Phase 3：计算器 `read-only`（`screenshot: false`）** | `list_apps`、`inspect_app`、AX 行数上限截断、`screenshot` 拦截、`click` 拦截 | `4,485 ms` | 通过。`list_apps` 仅返回 `[{ id: "com.apple.calculator", displayName: "计算器", isRunning: true }]`（不含 `lastUsedDate`/`useCount`）；`inspect_app` 返回 40 行完整 AX 树与 `snapshotId`；`max_lines: 5` 返回 `lineCount: 5, truncated: true`；`screenshot` 与 `click` 均被硬拦截返回 `POLICY_DENIED` |
| **Phase 4：计算器 `interactive`** | 真实 AX 索引点击 `3 + 5 =`、旧 `snapshot_id` 拒绝、`super+q` 拦截、`screenshot` 原生图像与零落盘、`max_bytes: 65536` 超限拦截、`release` | `3,444 ms` | 通过。按真实 AX 索引（`20: Three`, `21: Add`, `15: Five`, `25: Equals`）依次点击 `3 + 5 =`，`verify: true` 返回增量 AX diff（328 / 434 字符），复查 AX 显示 `Value: 8`；复用点击前 `snapshot_id` 返回 `STALE_SNAPSHOT`；`press_key` `super+q` 返回 `FORBIDDEN_SHORTCUT` 且计算器持续运行；`screenshot` 返回原生 MCP `image` block（`mimeType: "image/jpeg"`, `65,580 bytes`, JPEG 魔数 `ffd8ffe0`）及 `disclosure: "sky_runtime_may_write_tmp_jpeg"`；对同一计算器窗口传 `max_bytes: 65536` 被拒（`INVALID_PARAMS` / `screenshot_too_large`）；`SKY_CU_HOME` 下新增截图文件数 `0` |
| **Phase 5：TextEdit 中文+ASCII 与审计脱敏** | 中文+ASCII 多行 `type_text`、D0 U5 剪贴板哈希核对、`audit.jsonl` 零泄露全量校验 | `7,874 ms` | 通过。定位真实 AX 元素 `2 文本输入区 (settable) First Text View`，输入 `测试SkyCU_Hello123\nAsciiLine456`（同时覆盖中文 `paste` 与纯 ASCII `typeText` 分支），TextEdit 实测完整收到两行文本；`verify: true` 返回的 `observedDiff` 已脱敏，不含输入原文；操作前后 `pbpaste` SHA-256 哈希一致（D0 **U5 闭环**）；97 条审计日志全量校验零原文、零 UI 标题/AX 文本、零 stderr、零 base64 图像数据，所有字段严格落在白名单内 |
| **Phase 6：双 MCP 客户端并发接入同一 daemon** | A（计算器）与 B（TextEdit）并发操作、跨会话切换重置、非活跃 `release`/断连隔离、排队热撤权、`stdout` 纯净 JSON-RPC | `10,462 ms` | 通过。跨会话切换触发 `js_reset`（`generation: 3 → 4`），A 旧快照报 `STALE_SNAPSHOT`；A/B 并发执行期间 `status` 观测到 `queueDepth: 1, executorState: "EXECUTING"`，计算器结果 `7` 与 TextEdit 文本 `B_ONLY_并发无交叉` 零交叉；非活跃方调用 `release` 返回 `not_active_owner` 不干扰活跃方，A 关闭后 B 继续正常操作；3 个客户端（A 41 行、B 15 行、A2 3 行）`stdout` 全部为合法 JSON-RPC 2.0，**0 行杂散输出** |

**真机观测补充说明（非 `sky-cu` 缺陷）**：在中文输入法激活状态下，对纯 ASCII 含下划线字符串（如 `BEFORE_HOT_REVOKE`）走底层 Sky `app.typeText` 路径时，macOS 输入法会吞掉 `_` 字符（实测显示为 `BEFOREHOTREVOKE`）；含中文字符的文本（如 `测试SkyCU_Hello123`、`B_ONLY_并发无交叉`、`FI2_REAL_B_中文OK`）经 `sky-cu` 自动路由至 `app.paste` 路径后全部字符完整无损送达。

---

## 五、10 项故障注入场景核验表

执行命令：

```sh
node /Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/d5-e2e/e2e-real.mjs
node /Users/qwang/.gemini/antigravity/brain/033c2b23-8615-440f-8e4f-128e73c3b79b/scratch/d5-e2e/fault-injection.mjs
```

| 编号 | 故障注入场景 | 验证方式 | 耗时 | 实测结果与证据 |
|---|---|---|---|---|
| **1** | A/B 同时操作不同应用（计算器 & TextEdit）无交叉输入 | **真机实测**（`e2e-real.mjs` Phase 6） | 含于 Phase 6 (`10,462 ms`) | **通过**。A 并发点击计算器 `7`、B 并发向 TextEdit 输入 `B_ONLY_并发无交叉` 并查 `status`（观测到 `queueDepth: 1`）。完成后 TextEdit 仅含 `B_ONLY_并发无交叉`，计算器仅显示 `7`，无交叉输入 |
| **2** | A 发操作后突退（EOF），B 不接收迟到操作 | **真机实测 + 自动化故障注入双验证**（`fault-injection.mjs` FI-2a / FI-2b） | 自动化 `1,276 ms`；真机 `12,193 ms` | **通过**。① 自动化故障注入：A 发挂起写操作并派生 600ms 迟到写入子进程后对 A 发 `SIGKILL`（EOF），守护进程在启动 B 前强杀原进程组（`childCount: 2`），等待 800ms 后迟到标记文件未生成（`lateWriteFileCreated: false`），B 正常完成；② 真机实测：A 在真实计算器 `screenshot` 在途 80ms 时被 `SIGKILL`，B 立即在真实 TextEdit 完成 `inspect_app` + `type_text`（`FI2_REAL_B_中文OK`），B `stdout` 零非 JSON-RPC 输出 |
| **3** | 写操作超时/响应丢失返回 `OUTCOME_UNKNOWN` 不重放 | **自动化故障注入**（`fault-injection.mjs` FI-3，经打包 `dist/sky-cu.mjs mcp`） | `1,885 ms` | **通过**。注入 `hang_and_late_write`（daemon `timeoutMs: 450`），MCP 返回 `error.code: "OUTCOME_UNKNOWN"`, `retryable: false`；拦截统计 `clickDispatchCount: 1`（零重放），等待 1,100ms 后 900ms 迟到写子进程未落盘（`lateWriteCreated: false`） |
| **4** | 用户主动停止不自动恢复 | **自动化故障注入已验证**（`fault-injection.mjs` FI-4）；**真机人工点击菜单栏停止项未验证**（见第七节） | `259 ms` | **自动化故障注入通过**。注入 D0 S2 实测捕获的 Sky `userStoppedSession` 响应文本，在途调用与同会话排队调用均立即返回 `USER_INTERRUPTED`（`clearsQueue: true, retryable: false`）；`status` 返回 `interrupted: true, executorState: "CLOSED"`；后续同会话新调用直接返回 `USER_INTERRUPTED`，`runtimeStartCount` 保持 `1`（零自动恢复/重连） |
| **5** | 排队期间经 `policy set deny` 热撤销权限立即拦截 | **真机实测**（`e2e-real.mjs` Phase 6） | 含于 Phase 6 (`10,462 ms`) | **通过**。A2 在真实计算器占用执行器（同时验证并发第二张截图被限流返回 `QUEUE_FULL`），B 排队提交 TextEdit `type_text`（`被拦截文本999`），期间通过 CLI 执行 `dist/sky-cu.mjs policy set com.apple.TextEdit deny --json`：B 排队请求立即返回 `POLICY_DENIED`，`audit.jsonl` 记录 `policyVersion: 169, reason: "app_denied"`，复查 TextEdit 仍保持 `撤销前基线文本123` |
| **6** | REPL 重置/跨会话切换使旧快照失效 | **真机实测**（`e2e-real.mjs` Phase 6） | 含于 Phase 6 (`10,462 ms`) | **通过**。A 对计算器 `inspect_app` 获 `generation: 3` 快照，B 对 TextEdit `inspect_app` 触发 `js_reset` 后递增至 `generation: 4`，A 随后携带旧 `snapshot_id` 点击计算器立即返回 `STALE_SNAPSHOT` |
| **7** | 不误释外部原生控制会话（仅协议释放，不盲点菜单栏） | **真机实测（协议与非活跃隔离）**；**与真实并发 Codex 原生会话共存未验证**（见第七节） | 含于 Phase 4 / 6 | **协议侧通过**。① 活跃会话 `release` 仅执行 `turn_ended` + 终止自有 `codex app-server` 进程组，返回 `ownershipVerified: false`，代码与运行时均不点击菜单栏；② 非活跃连接调用 `release` 返回 `{ protocolEnded: false, processExited: false, observation: "unknown", ownershipVerified: true, reason: "not_active_owner" }`，不干扰活跃会话 |
| **8** | 无辅助功能权限时释放结果明确返回 `observation: "unknown"` | **真机实测**（`e2e-real.mjs` Phase 2 & Phase 4） | 含于 Phase 2 (`4,394 ms`) | **通过**。本机 `AXIsProcessTrusted() == false` 且无 Software Cursor 时，`release` 精确返回 `{ protocolEnded: true, processExited: true, observation: "unknown", ownershipVerified: false, reason: "accessibility_unavailable" }` |
| **9** | 截图与大 AX 输出内存有界且 `sky-cu` 自身零落盘 | **真机实测 + 自动化边界补充**（`e2e-real.mjs` Phase 3/4/5 + `fault-injection.mjs` FI-9b） | FI-9b `193 ms` | **通过**。① AX 有界：`inspect_app` 传 `max_lines: 5` 返回 `lineCount: 5, truncated: true`；② 截图内存有界：真机计算器 65,580 字节截图在 `max_bytes: 65536` 下被拒，自动化 92,160 字节负载在 `max_bytes: 65536` 下被拒，均返回 `INVALID_PARAMS` / `screenshot_too_large`；单图在途并发第二张截图返回 `QUEUE_FULL`；③ 落盘核查：`SKY_CU_HOME` 下截图文件数为 **0**（`skyCuHomeScreenshotFiles: []`）；底层 `SkyComputerUseService` 期间在系统 `$TMPDIR/com.openai.sky.CUAService/` 写入 35 个临时 JPEG（与 D0 S6 及 `disclosure: "sky_runtime_may_write_tmp_jpeg"` 披露一致） |
| **10** | 插件版本不兼容时停机拒绝（`RUNTIME_INCOMPATIBLE`） | **真机打包产物 + 隔离假 `HOME` 实测**（`fault-injection.mjs` FI-10） | `1,166 ms` | **通过**。在临时隔离 `HOME` 中放置伪造插件版本 `99.0.0`：`dist/sky-cu.mjs doctor --json` 返回 `codexRuntime.compatible: false, error: { code: "RUNTIME_INCOMPATIBLE", message: "unifiedComputerUsePlugin" }`；`dist/sky-cu.mjs mcp` 调用 `list_apps` 直接停机拒绝返回 `RUNTIME_INCOMPATIBLE`（未拉起 `codex app-server`） |

---

## 六、`audit.jsonl` 脱敏实测样例与现场零残留核查

### 6.1 `audit.jsonl` 实测样例（摘自 `real-e2e-audit.jsonl`，共 201 行）

经自动化断言核验：全部 201 条记录仅含白名单字段（`ts`, `event`, `sessionId`, `clientName`, `clientPid`, `appId`, `tool`, `policyVersion`, `decision`, `reason`, `errorCode`, `durationMs`, `releaseSummary`），零输入原文、零窗口标题/AX 文本、零 stderr、零截图数据：

```json
{"ts":"2026-12-15T10:39:24.108Z","event":"rejected","sessionId":"9988dfc6-7946-4497-8ae0-0a41d0283816","clientName":"d5-client-a","clientPid":20081,"appId":"com.apple.calculator","tool":"inspect_app","policyVersion":1,"reason":"not_configured","errorCode":"POLICY_DENIED"}
{"ts":"2026-12-15T10:39:24.118Z","event":"rejected","sessionId":"9988dfc6-7946-4497-8ae0-0a41d0283816","clientName":"d5-client-a","clientPid":20081,"tool":"list_apps","policyVersion":3,"reason":"policy_corrupt","errorCode":"POLICY_CORRUPT"}
{"ts":"2026-12-15T10:39:40.857Z","event":"execute","sessionId":"9988dfc6-7946-4497-8ae0-0a41d0283816","clientName":"d5-client-a","clientPid":20081,"appId":"com.apple.TextEdit","tool":"type_text","policyVersion":79}
{"ts":"2026-12-15T10:39:43.481Z","event":"executed","sessionId":"9988dfc6-7946-4497-8ae0-0a41d0283816","clientName":"d5-client-a","clientPid":20081,"appId":"com.apple.TextEdit","tool":"type_text","policyVersion":79,"durationMs":2623.203458}
{"ts":"2026-12-15T10:39:53.135Z","event":"rejected","sessionId":"f9099a9a-5368-428c-a898-d6a0f1a69baa","clientName":"d5-client-b","clientPid":20354,"appId":"com.apple.TextEdit","tool":"type_text","policyVersion":169,"reason":"app_denied","errorCode":"POLICY_DENIED"}
{"ts":"2026-12-15T10:39:53.752Z","event":"executed","sessionId":"f9099a9a-5368-428c-a898-d6a0f1a69baa","clientName":"d5-client-b","clientPid":20354,"reason":"js_reset","durationMs":16.37616700000217}
{"ts":"2026-12-15T10:39:54.958Z","event":"release","sessionId":"f9099a9a-5368-428c-a898-d6a0f1a69baa","clientName":"d5-client-b","clientPid":20354,"releaseSummary":{"protocolEnded":true,"processExited":true,"observation":"unknown","ownershipVerified":false,"reason":"accessibility_unavailable"}}
```

### 6.2 现场零残留与宿主零污染核查

全部测试结束后执行终态检查：
- **残留进程**：`ps aux | grep -E '(sky-cu|node_repl|codex app-server|Calculator\.app|TextEdit\.app)'` → **0 个残留进程**（`ZERO_TEST_PROCESSES`）。
- **守护进程幂等停止**：`dist/sky-cu.mjs stop --json` 首次返回 `{ stopped: true, wasRunning: true }`，第二次返回 `{ stopped: true, wasRunning: false }`。
- **桌面窗口与光标残留**：`observeSkyResiduals()` 返回 `{ observation: "unknown", ownershipVerified: false, softwareCursorCount: 0, reason: "accessibility_unavailable" }`（`softwareCursorCount === 0`），计算器与 TextEdit 均已关闭，临时文档 `/tmp/sky-cu-d5*` 已清空。
- **宿主配置零修改核对（测试前 vs 测试后 `stat -f '%Sm %N'` 完全一致）**：
  - `~/.config/sky-cu`：不存在（未创建）
  - `~/.config/codex-cu-bridge`：`Dec 15 15:55:06 2026`（未变更）
  - `~/.local/share/codex-cu-bridge`：`Dec 15 15:55:06 2026`（未变更）
  - `~/.codex/config.toml`：`Dec 15 15:58:08 2026`（未变更）

---

## 七、未验证项与手动验证步骤

以下项目因无人值守自动化环境或本机权限边界未在本次真机实测中直接执行，列明原因与人工复核步骤：

| 编号 | 未验证项 | 未验证原因 | 手动验证步骤 |
|---|---|---|---|
| **M1** | 真机人工点击 macOS 菜单栏 Computer Use「停止使用 <App>」按钮触发 `USER_INTERRUPTED` 并确认不自动恢复（故障注入 #4 人工侧） | 无人值守测试无法人工点击系统菜单栏停止控件；已通过自动化故障注入验证状态机与清队列逻辑 | 1. 用独立 `SKY_CU_HOME` 授权计算器为 `interactive` 并经 MCP 发起一次 `click` 激活控制；2. 人工点击 macOS 顶部菜单栏 Computer Use 菜单中的「停止使用 计算器」；3. 在同一 MCP 会话再次调用 `click` 或 `inspect_app`，确认返回 `USER_INTERRUPTED` 且 `status` 显示 `interrupted: true`，无自动重启或重连 |
| **M2** | 已授予辅助功能权限（`AXIsProcessTrusted() == true`）时的 `observation: "clean"` 与 `stop_item_visible` 观测（沿用 D0 U1） | 本机执行终端进程未获授辅助功能权限（`axTrusted: false`） | 在已开启「系统设置 → 隐私与安全性 → 辅助功能」授权的终端中运行 `SKY_CU_HOME=/tmp/sky-cu-manual ./dist/sky-cu.mjs doctor --json`，确认无控制残留时 `skyResiduals.observation === "clean"`；激活计算器控制后复测确认 `residual_detected` |
| **M3** | 存在活跃外部 Codex 桌面端原生 Computer Use 会话时调用 `sky-cu release` 的共存验证（故障注入 #7 外部原生会话共存侧） | 验收期间未人工开启外部 Codex 桌面端原生 Computer Use 控制会话 | 1. 在 Codex 桌面端启动一个针对安全测试应用（如 TextEdit）的原生 Computer Use 会话；2. 在独立 `SKY_CU_HOME` 启动 `sky-cu` 并对计算器执行操作后调用 `release`；3. 确认 Codex 桌面端原生控制会话与菜单栏状态未被中断 |
| **M4** | 真实 Antigravity / Claude Code 客户端配置文件挂载 `dist/sky-cu.mjs mcp` 后的 UI 工具发现与调用 | 遵循红线未修改宿主 MCP 客户端配置文件 | 按 `README.md` 中的绝对路径模板将 `sky-cu` 加入 Antigravity Raw Config 或执行 `claude mcp add --transport stdio sky-cu -- ...`，在客户端内先调用 `status`，再对授权的测试应用调用 `inspect_app` 验证 |
