# Electron / Chromium 桌面应用：CDP 页面内操作（win-pilot 分支说明）

> 本文件由 `SKILL.md` 拆出（2026-12-26）；触发、准入优先级与失败出口以 `SKILL.md` 为准。

**适用与准入**：Electron/CEF/Chromium 壳桌面应用，且 UIA 只剩 `Chrome Legacy Window`/树很浅，或 dp 后台坐标点击被拒/失败。此分支不是新默认：dp UIA 永远优先，CDP 只作 UIA 空壳时的替代；不是普通网页自动化，也不拿 `dp.mjs launch_app` 去启动 `msedge/chrome/chromium`（dp 会把它们强制成无头浏览器；Electron 自己的 exe 不受影响）。

**启动 / 重启边界**：
- 重启前先确认应用没有未保存内容、未发送输入或正在生成的任务；重启应用是 CDP 方式唯一可能抢焦点处，需提前告知用户。
- 单实例应用必须彻底退出主进程后再带调试参数启动；先跑 `topmost-guard.ps1 -Action snapshot`，结束后 `-Action check`；若启动时应用自抢前台，如实报告，不许置顶/恢复最小化窗口。
- 用 `cdp-app.mjs launch` / `restart --confirm`（内部走 `dp.mjs launch_app`），调试端口用临时高位端口、只监听 `127.0.0.1`；参数只加必要的 `--remote-debugging-port=<端口>`，若 WebSocket 握手被拒再追加 `--remote-allow-origins=*`。
- `restart` 内部用 `Stop-Process -Force` 强杀主进程（非优雅关窗），**可能丢失应用内部草稿/会话状态**；只在确认无未保存内容/生成任务后带 `--confirm` 使用。debug 重启会等旧进程退出、旧端口释放后再启动。
- `restart --mode normal --confirm` 按 exe 无调试参数重启，用于收工清掉调试端口；若原应用依赖启动器参数，参数可能丢失，须告知用户可自行重开。

**最小化/后台窗口**：CDP 可直接操作最小化或后台的 Electron 页面，不需要恢复/激活窗口。窗口最小化或 occluded 时 `document.visibilityState` 可能为 `hidden`，CSS transition/轮播动画会暂停或停在中间；若切页/展开依赖动画，先在当前目标临时启用 `Emulation.setFocusEmulationEnabled {enabled:true}`（不要用 `Page.bringToFront`，不要抢焦点），等过渡完成后再操作，连接关闭后失效。2026-12-27 已在 QwenWork 任务中心 iframe 轮播实测。

**操作（脚本在同目录 `cdp-app.mjs`，每次调用完自动关 WebSocket，不留常驻进程）**：
```powershell
$CDP = "skills\desk-pilot\cdp-app.mjs"
$port = <临时高位端口>   # 仅示例，按现场分配
node $CDP pages --port $port
node $CDP eval --port $port --target "<page标题或URL片段>" --expr "document.body.innerText"
node $CDP click --port $port --target "<page标题>" --frame "<iframe src片段>" --text "<按钮文字>"
node $CDP type --port $port --target "<page标题>" --selector "[contenteditable=true]" --text "中文内容"
node $CDP wait --port $port --target "<page标题>" --text "<等待文本>" --timeout 15000
node $CDP screenshot --port $port --target "<page标题>" --out "$env:TEMP\shot.jpg"
```
- 目标按 `page` 的标题/URL 或 target id 匹配；`--target` 多匹配会报错并列候选，不会默默选第一个。
- **iframe 坐标**：`Input.dispatchMouseEvent` 的坐标按顶层视口 CSS 像素算；脚本对 iframe 目标先取内部元素坐标，再加父级 iframe 的 `getBoundingClientRect + clientLeft/clientTop` 偏移，最后从顶层 page 派发。不要直接拿 iframe 内坐标点主页面。
- **`--frame` 能力边界**：只支持作为独立 CDP target（`type:"iframe"`，通常是跨源 OOPIF）的 iframe；同源内嵌 iframe 可能没有独立 target，会报 `frame_not_found`。遇到此错误不要硬拿 iframe 内坐标点主页面，停手报告。
- `click` 前自动 `scrollIntoView`；默认 `--via input` 发真实鼠标事件，`--via dom` 仅在明确需要 `element.click()` 时用。`--via dom`、`click --x/--y`、`eval @文件` 未纳入本轮实测，首次使用先小步核对结果。
- `eval` 只做只读查询，不拿它改状态/提交；每步操作后用 `eval` 读回正文或 `screenshot` 截图核对变化。最小化窗口下 PNG 截图可能超时，改用 `.jpg`；正文读回不受影响。只操作真实客户端界面，不调后端接口、不写完成记录；日志与输出不打印 cookie/token。
- 普通 CDP 命令默认 10 秒超时；`launch`/`restart` 等启动和端口就绪默认 25 秒，可 `--timeout <ms>` 调整。

**失败出口与收尾**：应用不认调试参数、单实例接管、端口打不开、`/json/list` 无 page、端口属于别的进程或 iframe 父页面找不到 → 立即停手报告；**不得自动降级到 `wp.mjs strategy:"event"` / `activate_window` / `omni_device_use`**。收工确认无活跃任务后 `restart --mode normal --confirm` 清掉调试端口，检查无监听端口、无残留 Node 进程、临时截图已删除。