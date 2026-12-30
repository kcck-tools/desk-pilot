# Edge 已有标签页（Playwright Extension）— win-pilot 分支说明

本文件是 `win-pilot/SKILL.md` 的 Edge 已有标签页分支细则。只处理**用户默认 Edge profile 中已有/已授权的标签页**，作为 `win-pilot` 的一个后台操作分支，不新建独立 skill、不改用专用 profile、不降级无头或前台。

## 1. 适用范围与边界

**适用**
- 任务必须在用户当前默认 Edge（已有登录态/已有标签页）中完成，且要求不抢前台、不动光标、不切标签。
- 希望只操作 `win-pilot-edge` 标签组内被授权的标签；未授权标签必须保持不可见、不可操作。

**不适用（走其他入口）**
- 普通无头浏览器、临时 profile、无需登录态的网页：走 `dp.mjs` 的无头浏览器动作。
- Electron/CEF/Chromium 壳桌面应用：走 `cdp-app.mjs`。
- 其他专用 CDP profile 请使用各自工具。
- 本分支只用于默认 Edge 已有/已授权标签页；普通网页抓取请用其他工具。
- 需要用户登录/扫码/绑卡/授权的页面：先交还用户完成身份步骤；不要恢复最小化窗口或用 UIA 硬点。

**已安装的固定组件**
- 扩展目录：`%LOCALAPPDATA%\win-pilot\playwright-extension`
  - name `Playwright Extension`，version `0.7.0`，扩展 ID `mmlmfjhmonkocbjadbfplnigmagldckm`。
  - **不要移动该目录**：Edge unpacked 扩展 ID 由绝对路径哈希决定；移动到新路径会改变 ID，必须删除并重新加载扩展、重新配置 `@playwright/mcp` 和 token。`edge-tabs.mjs setup-check` 会校验该目录不在 TEMP、manifest 名称/版本/ID 正确。
- MCP：`%LOCALAPPDATA%\win-pilot\node_modules\@playwright\mcp\cli.js`，`@playwright/mcp` 固定 `0.0.88`。
- 脚本：`win-pilot/edge-tabs.mjs`；只读桌面探针：`win-pilot/edge-guard.ps1`（ASCII，PowerShell 5.1/7 均可）。

## 2. 首次配置与 token

1. 确认扩展已加载：Edge 地址栏 `edge://extensions` 可见 `Playwright Extension` 0.7.0；若未安装，开发者模式 → 加载解压缩扩展 → 选上面的固定目录（不要移动它）。
2. 打开扩展图标 → `Manage clients` 页面，复制显示为 `PLAYWRIGHT_MCP_EXTENSION_TOKEN` 的值。这只是本地扩展连接凭证，不是网站账号；**不要把它写进仓库、聊天记录或命令行参数**。
3. 二选一配置（二选一即可；不要同时在多处轮换后忘记更新）：
   - 当前会话设置环境变量 `PLAYWRIGHT_MCP_EXTENSION_TOKEN`；
   - 或保存到默认 token 文件 `%LOCALAPPDATA%\win-pilot\edge-extension.token`（建议只允许当前用户读取：`icacls <file> /inheritance:r /grant:r "%USERNAME%:R"`），或运行时 `--token-file <路径>`。
4. 运行只读自检（不会连接/操作浏览器）：
   ```powershell
   node "skills\desk-pilot\edge-tabs.mjs" setup-check --require-token
   ```
   期望 `ok:true`；检查项包含 `extension_version:"0.7.0"`、`extension_id:"mmlmfjhmonkocbjadbfplnigmagldckm"`、`mcp_version:"0.0.88"`、`guard_script_ascii:true`。
   若 `token_missing`：重新复制 token；若 `extension_*` 或 `mcp_version_mismatch`：先修复安装，不要绕过脚本直接裸连。
5. 轮换 token 后旧 token 立即失效；更新环境变量/token 文件并重跑 `setup-check`。

**不要自动重装扩展或修改 Edge 配置**：重新加载/移动扩展、重装 `@playwright/mcp` 属于变更系统/浏览器；先向主人说明并取得同意。

## 3. 会话、标签组与授权

`edge-tabs.mjs` 固定以以下参数启动 `@playwright/mcp`：

```
--extension --browser msedge --background --session-name win-pilot-edge --resume-session
--redact-url-params <敏感参数列表>
```

- `--background` 让扩展不激活受控标签、不聚焦 Edge 窗口、后台新标签不抢焦点；`--resume-session` 只在存在唯一同名灰色标签组时恢复，否则新建空白组。多次命令之间标签组保留为灰色，不需要常驻 Node 进程。
- 显式 `ensure`（别名 `open`）用于自动准备受控标签：已有受控标签时复用且不重复新建；空会话（`session-state.json` 的 `empty:true`）时跳过 `browser_tabs list`，在 `--background` 模式下显式调用 `browser_tabs new` 创建后台受控标签并成为 MCP 当前标签，随后清除空标记；要求当前无活跃租约。普通 `list`/`claim`/动作在已知空会话下仍以 `no_current_tab` 拒绝且不启动 MCP，避免 `ensureTab()` 的 `newTab()` 隐式新建。若受控标签被主人手动关掉（未经 `close`），`session-state.json` 仍保留上次指纹；下一次普通 `list`/`ensure`/动作若看到只剩一个当前 `about:blank` 且与上次指纹全不匹配（或旧格式状态没有 `fingerprints` 字段，保守判定），会报 `unexpected_new_tab` 并把会话标回空（动作路径同时释放租约），提示清理空白标签后重新 `ensure`。已知边界：若上次受控标签本身就是 `about:blank`，新旧标签标题+URL 指纹相同（MCP `browser_tabs list` 不提供稳定 tab 标识），无法区分，不会报错。
- 扩展按标签组隔离：只有 `win-pilot-edge` 组内标签对本会话可见。用户把目标标签拖入组即授予该标签访问权；未拖入的标签不会出现在 `list` 中，对其操作会被拒（映射为 `tab_not_owned_or_missing`）。
- 不要为了绕过拒绝而拖入未授权标签、改用裸 CDP、UIA、`dp.mjs` 或 `browser_activate`。
- 若 Edge 未运行，MCP 连接失败：停手报告，**不要**用 `Start-Process msedge.exe` / restore 把 Edge 拉起来或拉到前台。

## 4. 租约锁（同一时间只允许一个写入者）

状态目录默认 `%LOCALAPPDATA%\win-pilot\edge-tabs`（`lease.json` + `session-state.json` + 短暂 `lease.lock`），所有认领/续租/释放/更新指纹/会话空标记都走 `lease.lock` 原子锁（`fs.openSync(...,'wx')`，超时 3 秒 fail-closed，过期 5 秒的残留锁才清理）。`session-state.json` 记录是否刚关闭了本会话最后一个受控标签：`close` 移除最后一个标签后置 `empty:true`，下一次 `list`/`claim`/动作在启动 MCP 之前就以 `no_current_tab` 拒绝，避免 `browser_tabs` 的 `ensureTab()` 走 `newTab()` 隐式新建标签；此时用显式 `ensure`/`open` 自动新建后台受控标签，或由主人把一个标签拖入 `win-pilot-edge` 组并点成当前标签后用一次 `list --reattach --confirm-reattach` 重连。

- `claim --index <n>`：
  - 先 `list` 解析该 index 的标题/URL 指纹（sha256 前 12 位，不打印原文）；
  - 若有其他 AI 持有未过期租约：默认立即退出 3，`error_code:"tab_leased"`，返回 holder 的 owner/expires，但不返回 holder 的 lease id；
  - 带 `--wait <ms>` 则轮询等待占用方释放/过期（上限 600000ms），超时 `tab_lease_timeout`；
  - 成功返回 `lease_id`（形如 `lease-<24hex>`）、`tab_index`、`fingerprint`、`expires_at`、`ttl_ms`；默认 TTL 300000ms，可 `--ttl <ms>`（5000–1800000）。
  - `--owner <label>` 只是显示标识（默认环境变量 `WIN_PILOT_OWNER` 或用户名），不能代替 `lease_id`；授权凭据是 `lease_id`。
- 每次需要操作标签的命令都必须带 `--lease <id>`。每个动作开始前会校验租约未过期且活动标签指纹未变，并要求租约标签就是 MCP 当前标签（`current`）；若不满足直接 `tab_not_current` 停手，**绝不自动调用 `browser_tabs select`**（其内部 `Page.bringToFront`，会触发前台切换）。请主人在 Edge 中手动点目标标签后重试。动作成功后自动续租并把指纹更新为新标题/URL 指纹；`close` 成功后自动释放。`navigate` 额外前置拒绝回环地址（`127.0.0.0/8`、`localhost`、`*.localhost`、`[::1]`、`0.0.0.0`、IPv4 映射 IPv6），返回 `loopback_blocked`：实测非活动后台受控标签导航回环地址会触发 `foreground_window_changed`；局域网 IP 尚未实测，默认视为可能触发，不得擅自做防火墙/监听测试。
- `status [--lease <id>]` 只读查看占用状态（不输出 lease id 本体）；`release --lease <id>` 释放；错误 id 返回 `lease_not_owner`，过期返回 `lease_expired`，已被占用/过期后要重新 `claim`。
- 如果租约期间用户手动改了目标标签的标题/URL，动作会以 `lease_tab_changed` 拒绝；`release` 后重新 `list`/`claim`，不要绕过指纹检查。

完整的租约流程（序列示例，一次命令一次调用）：

```powershell
$ET = "skills\desk-pilot\edge-tabs.mjs"
node $ET list
# 记下返回的 index（例如 1）与 fingerprint；claim 返回 lease_id
node $ET claim --index 1 --owner main-agent --ttl 300000
node $ET snapshot --lease <lease_id> --depth 3
node $ET navigate --lease <lease_id> --url "https://example.internal/page"
node $ET eval --lease <lease_id> --function "() => document.title"
node $ET click --lease <lease_id> --target "@e3" --element "提交按钮"
node $ET type --lease <lease_id> --target "#search" --text "关键词" --submit
node $ET release --lease <lease_id>
```

## 5. 命令清单与参数

所有命令输出单行 JSON；退出码：`0` 成功、`1` 命令/连接失败、`2` 用法错误、`3` 前置条件/拒绝/守卫中止。

| 命令 | 说明 | 关键参数 / MCP 工具 |
|---|---|---|
| `setup-check` | 只读环境自检；校验扩展固定目录/manifest 0.7.0/ID、MCP 0.0.88、guard 脚本 ASCII、state 目录可写、token 是否存在 | `--require-token`、`--token-file`；不连接 Edge |
| `ensure` / `open` | 自动准备受控标签：已有则复用；空会话/无受控标签时在 background 模式显式 `browser_tabs new` 新建后台受控标签；要求无活跃租约 | `--token-file`、`--poll-count`、`--poll-interval`、`--timeout` |
| `list` | 列出本会话标签组内可见标签；URL 查询串/片段脱敏；空会话标记下拒绝，`--reattach --confirm-reattach` 显式重连（非空会话拒绝 reattach） | `--reattach`、`--confirm-reattach`、`--token-file`、`--poll-count`、`--poll-interval`；`browser_tabs list` |
| `claim` | 取得整会话租约锁并绑定目标 index 指纹 | `--index`（必填）、`--owner`、`--wait`、`--ttl` |
| `status` | 查看租约是否活跃（不泄露 lease_id） | `--lease` 可选，仅返回匹配布尔 |
| `release` | 释放租约 | `--lease`（必填） |
| `snapshot` | 页面可访问性快照（只读） | `--lease`、`--depth` 1–50；`browser_snapshot` |
| `navigate` | 在租约标签内导航；只允许 http/https、URL 不得内嵌账号密码，且前置拒绝回环地址（`loopback_blocked`） | `--lease`、`--url`；`browser_navigate` |
| `eval` | 只读 DOM JS 查询 | `--lease`、`--function <js|@file>`；`browser_evaluate` |
| `click` | 点击页面元素 | `--lease`、`--target <ref|selector>`、`--element`、`--double`；`browser_click` |
| `type` | 向可编辑元素输入文本 | `--lease`、`--target`、`--text <text|@file>`、`--element`、`--submit`；`browser_type` |
| `close` | 仅通过 MCP 关闭本会话租约标签（不通过 UIA/dp）；必须 `--confirm`；自动释放租约 | `--lease <id> --confirm`；`browser_tabs close` |

通用选项：`--poll-count`（动作完成后单独等待的尾部采样下限 20，默认 24，小于 20 直接报 `invalid_poll_count`；动作期间另有采样，不抵扣尾部）、`--poll-interval`（10–500ms，默认 50）、`--timeout`（5000–120000ms，默认 60000，MCP 请求超时）。`--selftest` 离线自测；`--help`/`--version`。

**`eval` 限制**：仅允许只读 DOM 查询；脚本会直接拒绝包含 `document.cookie`、`localStorage`、`sessionStorage`、`indexedDB`、`navigator.credentials`、`window.open`、`fetch(`、`XMLHttpRequest`、`WebSocket`、`sendBeacon` 的源码（`eval_forbidden`）。不要在 `eval` 中提交表单、写状态或读取秘密；操作后用 `snapshot`/`eval`/页面状态读回核对。

**`close` 注意**：`close` 只在 MCP 侧发 `browser_tabs close`，但仍受前台/活动标签守卫监控。若关闭的恰是 Edge 当前活动标签，系统自然会切换活动标签，guard 会以 `guard_changed` 中止并报告（迁移已发生，不会回滚）；因此只在明确需要且目标不是用户活动标签时使用，绝不改用 UIA/dp 去关标签或窗口。若 `browser_tabs close` 工具调用已完成（`action_diag` 出现 `tool_call_done`）后 guard 才报 `guard_changed`，脚本仍会释放租约并写入会话空标记/剩余指纹，错误附 `close_state_finalized:true` 与 `lease_released`；若工具调用前或执行中就中止，则租约与状态保持不变，需按报错人工核对。若关闭的是本会话最后一个受控标签，脚本会写 `session-state.json` 的 `empty:true`；之后普通 `list`/`claim`/动作会以 `no_current_tab` 拒绝且不启动 MCP，可用显式 `ensure`/`open` 自动新建后台受控标签，或由主人拖入一个标签并手动点成当前标签后用一次 `list --reattach --confirm-reattach` 重连。

## 6. 后台操作 guard（edge-guard.ps1）

每次涉及 MCP 的操作（包括 `list`、`claim` 里的 `list`、以及所有动作）都会：

1. 启动一次 `edge-guard.ps1 -Action watch` 只读探针（Windows PowerShell 5.1，`-NoProfile -NonInteractive`）。
2. 启动阶段的采样只用于确认探针可用。动作开始前调用 `markActionStart()`：丢弃标记前收到的样本（记为 `samples_discarded_before_mark`），**等待并取标记之后新到的一帧作为动作基线**；等待有超时（`guard_baseline_timeout`），探针提前退出会报 `guard_probe_exited`/`guard_probe_failed`。该基线帧本身不计入 `samples_after_mark`/`polls`；基线就绪后才开始 MCP 操作。动作成功返回后调用 `markActionComplete()`，**另行等待并单独采满 `pollCount` 个尾部采样**（`--poll-count` 硬下限 20、默认 24）；动作期间的采样计入 `polls` 但不得抵扣尾部采样，动作耗时再长也要在返回后重新采满尾部。
3. 动作期间到尾部轮询，每一帧都只和**最近一次已接受的基线**比较（按相邻采样归因，不是和动作开始前旧基线比较）：
   - 仅 `last_input_tick` 变化 → 接受，更新基线，原因 `input_activity`。
   - 光标位置变化 → `last_input_tick` 同时变化才接受（`cursor_position_changed`）；无 tick 变化报 `guard_changed`（防 `SetCursorPos` 等非输入移动）。
   - 前台 hwnd 变化，无论 Edge→非 Edge、非 Edge→Edge、还是 Edge 窗口 A→Edge 窗口 B → 有 tick 变化才接受（`foreground_window_changed`）；无 tick 变化报 `guard_changed`。
   - Edge 窗口 caption（去掉「和另外 N 个页面」计数后缀）变化 → **只检查采样前后处于前台的 Edge 窗口**（`hwnd === fgBefore || hwnd === fgAfter`）：有 tick 变化接受 `active_tab_caption_changed`；无 tick 时，若本次命令是可能改变页面标题的 `navigate`/`click`/`type`，接受 `expected_page_title_change`（受控标签是活动当前标签时导航/点击/提交改标题不再误报）；其他命令无 tick 仍报 `guard_changed`（`active_tab_caption_changed`）。**后台 Edge 窗口 caption 变化不参与判定**，只在诊断字段 `ignored_background_caption_hwnds` 记录，不触发违规（避免无关 Edge 窗口动态标题误报，也允许后台 Edge 窗口中活动受控标签的标题变化通过；代价是后台窗口内活动标签切换无法仅靠 caption 检出，依赖租约/current 校验与禁止 `browser_tabs select` 兜底）。`expected_page_title_change` 只能证明前台 Edge 窗口 caption 变了，无法区分页面标题自然变化与同一窗口内的前台标签切换；后者在没有 tick 时同样会被放行，这是已接受的安全边界。
   - 同一帧同时发生多个变化（如前台切换 + 前台 Edge caption 变化）→ 所有硬性变化都必须能用本次 tick 或操作预期解释才整体接受；任一不能解释就整帧拒绝并报 `guard_changed`，不更新基线。`expected_page_title_change` 只能解释前台 Edge caption 变化，不能豁免无 tick 的前台 hwnd 变化或光标变化。
4. 任一无法解释的变化都会立即杀掉当前 MCP 子进程并退出 3，`error_code:"guard_changed"`。`guard` 诊断包含 `reasons`/`violation_reasons`、`accepted_reasons`、`input_tick_changed`、`ignored_background_caption_hwnds`、`before/after`（前景进程名和窗口标题、可见 msedge 窗口标题、hwnd/光标/last_input_tick/标题哈希，截断到 300 字符）、`sample_seq`、`baseline_seq`、`accepted_user_changes`、`last_accepted_reasons`、`accepted_reason_totals`、`samples_discarded_before_mark`。成功返回的 `guard` 包含 `polls`（动作基线后总计）、`tail_polls`（动作完成后单独采满的尾部采样数，至少 `pollCount`）、`min_polls`、`interval_ms`、`baseline_seq`、`samples_discarded_before_mark`、`accepted_user_changes`、`last_accepted_reasons`、`accepted_reason_totals`、`ignored_background_caption_hwnds`（累计去重排序的后台 caption 变化 hwnd）、`violation:null`，不再写死 `foreground_unchanged` 等布尔字段。

计数口径：`accepted_user_changes` 按**接受事件**计，每个被接受的采样计 1 次；同一采样同时有多个原因（例如前景切换和前台 caption 变化）仍只计 1 次，所有原因放在 `last_accepted_reasons` 数组里；`accepted_reason_totals` 按原因分别累计（含 `expected_page_title_change`）。`polls`/`samples_after_mark` 统计动作基线之后总计（动作期间+尾部轮询），不包含基线帧；`tail_polls`/`samples_after_action` 只统计动作成功返回后单独等待的尾部采样，硬性下限为 `pollCount`，动作期间的采样不得抵扣。`ignored_background_caption_hwnds` 累计动作期间及尾部被忽略的后台 Edge caption 变化 hwnd（去重排序），正常结果和违规诊断都返回。`samples_discarded_before_mark` 累计从探针启动到调用 `markActionStart()` 之前收到的有效采样数（含启动首帧），标记时保留不清零；正常结果和违规诊断都返回该值。

**正常使用与恢复**

- 主人在前台移动鼠标、打字、切换应用/Edge 标签（有 `last_input_tick` 变化可解释）会被 guard 接受并更新基线，**不会打断后台任务**；受控标签是活动当前标签时，`navigate`/`click`/`type` 引起的页面标题变化按 `expected_page_title_change` 接受；不需要主人停止使用电脑。
- `guard_changed` 只表示出现了无法用输入 tick 或本次操作预期解释的前台/光标/前台标签变化，即疑似 agent 侧的副作用；应立即停手报告，**不自动重试**，也不要求主人让出鼠标。若反复出现，检查是否误用了 `ShowWindow`/`SetForegroundWindow`/`SetCursorPos`/`browser_tabs select` 等被禁操作并报告。

**局限与固有边界**

- `last_input_tick` 是**全系统最后一次输入**的 tick，不说明输入发生在哪个窗口。同一 50ms 采样区间内“用户先动鼠标、随后 agent 抢前台/切标签”会被归因为用户操作；用户连续移动鼠标时更明显。这是已知漏判边界，不承诺能区分同区间内的先后；租约、当前标签校验和硬禁操作仍是补充防线。
- 活动标签代理只覆盖**采样前后处于前台的 Edge 窗口**：后台 Edge 窗口（包括用户其他 Edge 窗口和后台受控窗口）的标题变化不参与判定，因此无关后台窗口动态标题（未读计数、定时器）不会误报；代价是后台 Edge 窗口的活动标签切换无法靠 caption 检出，须依赖禁止 `browser_tabs select`、租约指纹与动作后 `current` 校验。前台非标题变更命令（如 `snapshot`/`eval`）期间若前台 Edge 页面标题自行变化且无输入 tick，仍可能触发 `guard_changed`。`expected_page_title_change` 只能证明前台 Edge 窗口 caption 变了，无法区分页面标题自然变化与同一窗口内前台标签切换；后者无 tick 时也会被放行（已接受的安全边界）。不同标签标题相同时无法仅靠标题区分；MCP 每次连接都会短暂新增/关闭 `connect.html` tab，计数后缀变化不算 caption 变化。
- **最小化窗口边界**：普通窗口已实测 `ensure/list/claim/navigate/snapshot/eval`（含前台活动受控标签 idle 与用户正常操作）；最小化窗口已实测 `list/claim/snapshot/eval/navigate/type/click/close/ensure/open/guard/release`（含用户正常移动鼠标/键盘时；`ensure/open` 覆盖复用已有受控标签与空会话显式新建后台标签）。
- 不要用 `--poll-count` 绕过 20 次硬下限；不要关闭/替换 guard 脚本后继续。允许的基线来源只有 `edge-guard.ps1` 自身；`guard_script_ascii` 由 setup-check 强制校验。

## 7. 硬禁清单（任何子命令都不能绕过）

- 禁止 CDP/扩展调用：`Page.bringToFront`、`Target.activateTarget`、`Browser.setWindowBounds`。
- 禁止 MCP `browser_tabs select`（`@playwright/mcp` 0.0.88 的 `selectTab()` 内部调用 `page.bringToFront()`）；租约标签不是 `current` 时必须 `tab_not_current` 停手，等主人手动点目标标签。`browser_tabs new` 只允许显式 `ensure`/`open` 在 `--background` 模式与 guard 下于空会话/无受控标签时调用；普通 `list`/`claim`/动作不主动新建标签，已知空会话由 `session-state.json` 空标记在启动 MCP 前拦住；手动关标签时 MCP `ensureTab()` 仍可能先隐式新建 `about:blank`，脚本随后报 `unexpected_new_tab` 并标空（动作路径同时释放租约）；`about:blank` 旧标签新旧指纹相同属已知边界。恢复可走显式 `ensure`/`open` 或主人手动点中标签后的 `list --reattach --confirm-reattach`。
- 禁止 `navigate` 到回环地址：`127.0.0.0/8`、`localhost`、`*.localhost`、`[::1]`、`0.0.0.0`、IPv4 映射 IPv6 等一律由适配器前置拒绝（`loopback_blocked`）。实测非活动后台受控标签导航回环地址会触发 `foreground_window_changed`，不得绕过；局域网 IP 未实测，默认视为可能触发，出现 `guard_changed` 立即停手报告，不得擅自做防火墙/监听测试。
- 禁止 Win32/UI 操作：`ShowWindow`、`SetForegroundWindow`、`SetCursorPos`、`Start-Process msedge.exe` / restore 默认 Edge、把 Edge 窗口置顶或最小化/移动。
- 禁止用 UIA 或 `dp.mjs` 关闭 Edge 标签/窗口；关闭只走 `edge-tabs.mjs close --lease <id> --confirm`（MCP `browser_tabs close`）。
- 禁止降级：专用 profile、无头、前台 Edge、裸 CDP、`omni_device_use`、`browser_activate`、`browser_request`、直接调用未列出的 MCP 工具（如 `browser_run_code_unsafe`、cookie/storage 工具、`browser_resize`）。
- 禁止输出秘密：脚本从不打印 token/argv；列表和结果 URL 的查询串/片段脱敏；MCP 带 `--redact-url-params`；`eval` 拒绝 cookie/storage/网络 API；日志/stderr 若出现 token 会替换为 `[redacted-token]`。
- 本地边界：脚本只用 stdio 与本机 `@playwright/mcp` 通信，不开放公网监听；上游扩展桥仅在回环地址本地连接；任何本地测试服务（如以后 PoC）必须只绑定 `127.0.0.1`，脚本本身不创建网络监听。

## 8. 失败出口与错误码

| error_code（示例） | 含义 | 处理 |
|---|---|---|
| `setup_failed` | setup-check 有静态错误（扩展/manifest/ID/MCP/guard/state） | 看 errors 修复安装，不绕过 |
| `token_missing` | 环境/文件都没有 token | 按第 2 节配置 token |
| `tab_leased` / `tab_lease_timeout` | 其他 AI 持有租约且未等待/等待超时 | 停手等占用方 release，或带 `--wait` 重试 |
| `lease_invalid` / `lease_expired` / `lease_not_owner` | 租约不存在、过期、ID 不匹配 | 重新 `list`/`claim`，不要猜 ID |
| `tab_not_owned_or_missing` | 标签不在可见组内/不存在/被扩展拒绝（`Tab N not found`） | 报告，不把未授权标签拖进来、不用 UIA/dp 绕 |
| `lease_tab_changed` | 租约期间标签标题/URL 被改或顺序变了 | `release` 后重新 `list`/`claim` |
| `tab_not_current` | 租约标签不是 MCP 当前标签（`pre_current_index` / `action_diag` 给出诊断） | 停手，请主人在 Edge 里手动点该标签后再试；不自动 select、不绕过 |
| `no_current_tab` | 上次已关闭最后一个受控标签，空会话 `list`/`claim`/动作被拦截以避免隐式 `newTab` | 用显式 `ensure`/`open` 新建后台受控标签；或请主人拖一个标签进 `win-pilot-edge` 组并点成当前标签后执行 `list --reattach --confirm-reattach` |
| `unexpected_new_tab` | 受控标签被手动关闭后，MCP `ensureTab()` 隐式新建 `about:blank`；普通 `list`/`ensure`/动作检测到后已把会话标空（动作路径同时尝试释放租约，错误含 `lease_released`，文案按释放成功/失败区分；失败时提示先手动 `release --lease <id>`）；旧格式无指纹状态保守判定；`about:blank` 旧标签同指纹属已知边界 | 关闭该空白标签，重新 `ensure`；若 `lease_released:false` 先手动释放租约；`reattach` 只返回空白标签时同样拒绝，先手动点中真实标签 |
| `confirm_reattach_required` / `reattach_not_needed` | `list --reattach` 缺 `--confirm-reattach`，或会话非空仍请求 reattach | 先手动点中目标标签再带 `--confirm-reattach`；非空会话直接普通 `list`/`ensure` |
| `loopback_blocked` | `navigate` 目标是回环地址（`127.0.0.0/8`、`localhost`、`*.localhost`、`[::1]`、`0.0.0.0` 等） | 停手，改 navigation 目标或交还用户；非活动后台受控标签导航回环地址会触发前台切换，不得绕过 |
| `active_tab_changed_in_session` | 动作后 MCP 当前标签不是租约标签 | 停手检查是否被用户/其他客户端干扰；错误含 `action_diag`（预/后 current index、是否用过 select、阶段时间线） |
| `guard_changed` | 无法用操作预期或用户输入解释的前台/光标/前台标签变化（疑似 agent 抢前台、切标签或非输入光标移动）；主人的正常鼠标/键盘/切应用不会触发；后台 Edge 窗口 caption 变化不触发；错误含 `action_diag` 与 `guard` 诊断（`reasons`/`accepted_reasons`、`ignored_background_caption_hwnds`、`before/after`、`baseline_seq`/`sample_seq`、`accepted_user_changes`、`last_accepted_reasons`、`accepted_reason_totals`、`input_tick_changed` 及 `action_diag` 的 `current` 计数/阶段时间线） | 立即停手，检查被禁操作并报告，不自动重试；不需要主人停止使用电脑 |
| `extension_unavailable` / `mcp_connection_failed` | 扩展缺失/Edge 未运行/连接失败/退出 | 报告；不启动 Edge、不换 profile/无头/前台 |
| `eval_forbidden` / `invalid_url_scheme` / `confirm_required` | 参数或操作被拒 | 按提示修正；关闭必须 `--confirm` |

**失败即停原则**：不自动重试有副作用动作、不切换其他通道、不伪装成功；先报告错误码、哪一步、guard 采样数/是否违规及诊断（`guard.reasons`、`accepted_user_changes`、`last_accepted_reasons`、`baseline_seq` 等），再等主人指示。

## 9. 离线自测与实测前检查

```powershell
node "skills\desk-pilot\edge-tabs.mjs" --selftest
```

`--selftest` 不启动 Edge、不连接扩展、不修改任何 Edge 配置；使用临时目录的 fake MCP/fake guard 验证：
- 六项硬禁常量、轮询下限（<20 报错）、URL/token 脱敏、回环地址前置拒绝（`loopback_blocked`，含 `127.0.0.0/8`、`localhost`、`*.localhost`、`[::1]`、`0.0.0.0`、IPv4 映射 IPv6、十进制 IP）；
- tab 解析、eval 禁词、navigate scheme 校验；
- guard 归因与基线：用户光标/输入/前台切换/前台标签切换按 tick 接受并更新基线；无 tick 的前台/光标/前台 caption 变化与同帧组合拒绝；后台 Edge 窗口 caption 变化被忽略并累计进正常/违规结果的 `ignored_background_caption_hwnds`；`navigate`/`click`/`type` 的前台 Edge caption 无 tick 变化按 `expected_page_title_change` 接受（`snapshot`/`list` 等仍拒绝），预期标题豁免不豁免前台 hwnd/光标违规，并用独立用例固定“同 hwnd、无 tick、开预期豁免→接受”的已接受安全边界（无法区分自然标题变化与同窗口前台标签切换）；零用户输入（静态 tick）的正常 `list`/`snapshot`/`navigate` 路径通过；`markActionStart()` 等待标记后新采样作为基线（含超时与探针退出处理，且基线帧不计入轮询）；`markActionComplete()` 后单独采满 `pollCount` 个 `tail_polls`，慢动作（动作时长超过 pollCount×interval）仍不抵扣尾部；用户输入期间动作通过且 `accepted_user_changes`/`last_accepted_reasons` 真实记录；预标记用户输入不污染基线；
- 租约原子锁、第二个 claim 被拒且不泄露 lease id、过期租约 takeover、残留锁/活跃锁超时、错误 release 拒绝；
- `setup-check` 真实扩展目录/版本/ID、MCP 版本、guard ASCII、缺扩展失败、缺 token 报错；
- 真实只读 `edge-guard.ps1 -Action snap` 与 20 次 watch 采样；
- fake MCP 的 argv/env 契约（`--extension --browser msedge --background --session-name win-pilot-edge --resume-session --redact-url-params`）、`ensure`/`open` 空会话显式 `new` 与已有标签复用（不隐式 `newTab`）、list/claim snapshot/click/type/navigate/close、未授权/不存在标签拒绝、**非当前租约标签 `tab_not_current` 拒绝且普通路径 0 次 `browser_tabs select`**、**关闭最后一个标签后普通 `list` 不启动 MCP 直接 `no_current_tab`、`list --reattach --confirm-reattach` 恢复**、手动关标签后隐式 `about:blank` 报 `unexpected_new_tab` 并标空（普通 list/ensure/动作路径）、旧格式无指纹保守判定、`close` 仅保留剩余标签指纹、动作路径释放租约后 `ensure` 可立即成功（含租约释放成功/失败文案区分）、`close` 工具完成后晚到 `guard_changed` 仍释放租约并落盘会话状态、`ensure` guard 中止时 `new_calls`/`new_called` 真实计数、`reattach` 缺确认/非空/仅空白标签拒绝、租约指纹更新、guard 变化中止及 `guard_changed.action_diag` 真实计数诊断。

**每次真实操作 Edge 前需主人另行授权**（必须在当前对话中取得明确许可，按当次授权范围执行；新对话/新任务重新确认；`setup-check`/`--selftest` 不连接 Edge；本分支默认不触 Edge GUI）：确认 Edge 已运行、默认 profile 已加载扩展 0.7.0；先 `setup-check --require-token`，需要自动准备受控标签时先 `ensure`/`open`（空会话显式新建后台标签，已有则复用），再 `claim`/动作流程；要操作主人已打开的具体标签时，请主人把该标签拖入 `win-pilot-edge` 标签组点成当前标签后用 `list --reattach --confirm-reattach`。由于非活动后台受控标签导航回环地址会触发前台切换，`navigate` 已前置拒绝回环地址，不得绕过；若出现任何 `guard_changed` 立即停手汇报，不重新运行规避。测试不要使用含敏感登录态的页面做点击/输入，不要打印 cookie/token。