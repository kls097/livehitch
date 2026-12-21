# 架构设计

## 目标

在**不开启 `--remote-debugging-port`** 的前提下，让本地 MCP 客户端（AI 助手）操作一个**已登录、已打开**的真实浏览器；**日常操作走浏览器原生 API（无调试黄条）**，需要完整 DevTools 能力时经 `chrome.debugger` 透传 CDP 兜底。

## 双执行层：原生 API（默认）与 CDP（兜底）

### 原生 API 层（无黄条）

| 浏览器 API | 承载能力 |
|-----|-----|
| `chrome.tabs` | 标签页管理、导航（update + onUpdated 等加载完成）、`captureVisibleTab` 截图 |
| `chrome.scripting` | 页面内容提取、DOM 元素扫描、主世界 eval（evaluate_script）、合成点击/填充/按键、console 钩子注入、性能指标采集 |
| `chrome.webRequest` | 网络请求观察（URL/方法/状态/耗时/失败，**无响应体**） |
| `chrome.cookies` | Cookie 读写 |

整页截图：注入脚本滚动分段 `captureVisibleTab`（上限 15 屏），offscreen document 用 OffscreenCanvas 拼接。

console 捕获：向页面主世界注入钩子（包装 `console.*`、`window.onerror`、`unhandledrejection`）→ `postMessage` 跨世界回传隔离世界转发器 → `chrome.runtime.sendMessage` → background → WS `console_event` 事件 → Server 缓存。

已知能力边界（相对 CDP）：eval 受目标页 CSP 限制；合成键盘事件不产生真实文字输入；webRequest 无响应体；无法模拟视口/UA。

### CDP 层（会出黄条）

`chrome.debugger` 扩展 API 是 Chromium 内建的 **CDP 客户端**，可在**当前正在运行的**浏览器内 attach 任意标签页：

| API | 作用 |
|-----|-----|
| `chrome.debugger.attach(target, "1.3")` | attach 到标签页，等价于建立 CDP session |
| `chrome.debugger.sendCommand(target, method, params, cb)` | 调用**任意** CDP 命令（Page/Runtime/Network/DOM/Emulation/Performance/...） |
| `chrome.debugger.onEvent.addListener((source, method, params) => ...)` | 接收**任意** CDP 事件 |
| `chrome.debugger.detach(target)` | 释放会话 |

`cdp_command` 工具透传任意 method，即"CDP 有什么功能就有什么"。`set_device_metrics` 与 `screenshot(clip)` 因无原生等价物也走这一层。CDP 会话意外断开（如用户打开 DevTools）时扩展自动重 attach 并重试一次。

## 组件

### MCP Server (`packages/mcp-server`)
- **入口** `src/index.ts`：解析 `--ws-port`/`--ws-host`/`--ws-allow`（默认 9223）→ 确保 hub daemon 在线（带跨进程启动锁，避免并发拉起）→ 启动 `WsBridge` → 启动 `McpServer`（stdio 传输）→ 把扩展事件喂给 `CdpSession`。**生命周期红线：进程只在 stdin 关闭 / SIGTERM / 父进程消失（ppid=1 连续两次）时退出，不按"空闲时长"自杀**（见下节）。
- **hub** `src/hub.ts`：常驻 daemon。单端口双流量：普通 HTTP（管理页）+ WS upgrade（扩展/中继客户端），两者都过 IP 白名单。还负责：`hub_status` / `extension_status` 控制请求（hub 直接应答，后者用于客户端判断扩展是否在线）、监听地址在线重绑（rebind：停旧监听器→绑新地址，失败回滚，客户端自动重连）、扩展日志（`ext_log` 事件）落地、**中继请求路由**（见下文「请求路由」）。
- **admin** `src/admin.ts`：管理页 HTTP 路由 + 内嵌单页 UI（状态/白名单/日志）。REST 见文件头注释。
- **access-control** `src/access-control.ts`：`~/.livehitch/config.json` 读写 + IP/CIDR 匹配。回环（127.0.0.0/8、::1）永远放行；`ConfigProvider` 按 mtime 热加载，编辑文件即生效。
- **logger** `src/logger.ts`：JSONL 结构化日志（`~/.livehitch/logs/bridge.log`），hub 与 stdio 进程共同 append，超 5MB 截断保留尾部 1MB；每进程另持内存 ring 兜底。扩展侧日志以 role=extension 汇入同一文件。
- **WsBridge** `src/ws-bridge.ts`：作为 client 连到 hub。用自增 `id` 把对扩展的请求包成 Promise，配对响应；支持超时、自动失败 pending（断线时）、CDP/console 事件分发。连接类错误（扩展离线/链路断开）会先等链路恢复（最多 6s），最多重试 2 次；但**回包丢失（`EXT_INFLIGHT_LOST`）绝不重试**——请求可能已被执行，重试会让 click/navigate 执行两次。
- **CdpSession** `src/cdp-session.ts`：维护 CDP 订阅与事件缓存（按 `tabId:event` 分桶，限 500 条/桶），供 MCP 客户端按需 `consume`。
- **工具层** `src/tools/*`：原生层（`tabs/page/evaluate/cookies/network/interaction/diagnostics`，默认无黄条）+ CDP 兜底层（`cdp-raw`、`set_device_metrics`、`screenshot(clip)`）+ 运维（`logs`）。

### 浏览器扩展 (`packages/extension`)
- **background.js** (service worker)：
  - WS 客户端，断线 3s 重连，地址/端口可由 popup 修改（存 `chrome.storage.local` 的 `wsHost`/`wsPort`，支持远程 hub）。
  - **原生执行层**：navigate/screenshot/page_content/interactive_elements/eval_script/click/fill/press/console 钩子/webRequest 网络捕获/perf 指标，全部经 `chrome.scripting`/`chrome.tabs`/`chrome.webRequest`。
  - **CDP 兜底层**：`cdp_command` 等 → `ensureAttached` + `sendCommand`；断连自愈（识别 "Detached..." 后重 attach 重试一次）。
  - **请求级日志**：每个请求记 type/tabId/method/耗时（成功 debug、失败 warn 带完整上下文），10s 内重复聚合计数；本地 storage 缓冲 + `ext_log` 事件推给 hub 落地。
  - 生命周期：`tabs.onRemoved`/`debugger.onDetach` 自动清理；console 捕获中的 tab 导航后自动重注入钩子。
- **offscreen.js**：持久持有 WS（MV3 worker 会被回收）；连接生命周期日志；**断线发送缓冲**（socket 非 OPEN 时消息入 outbox，重连后 20s 内补发，避免"请求已执行但回包丢失"）；整页截图拼接（OffscreenCanvas）。
- **popup**：连接状态、服务器地址/端口配置、attach 列表、订阅计数、运行日志面板（含上下文与聚合计数，可清空）。

## 连接生命周期与请求路由（断连治理红线）

历史事故里"插件断连"反复修不好，根因不在心跳参数，而在**三个组件各自以错误的理由杀自己/杀别人**。以下四条是红线，改代码前先读：

1. **MCP stdio 进程不得按空闲自杀。**
   MCP 客户端的连接是长连接，会话半小时不碰浏览器是完全正常的。旧实现"10 分钟没有 MCP 请求就退出"让客户端每次都按 `connection lost; reconnecting` 重连——8 天里发生 1166 次，其中 1104 次客户端还活着并立刻重连，这就是用户看到的"断连"。
   现在的退出条件只有：stdin 关闭（MCP 客户端主动断开）、SIGINT/SIGTERM/SIGHUP、或父进程消失（`ppid === 1` 连续两次，兜底真僵尸）。

2. **hub 不得在扩展在线时自退。**
   hub 持有扩展的 WS。旧实现"5 分钟没有 stdio 客户端就退出"，扩展随即被断开并开始每 3 秒撞死端口；下次用浏览器时工具报"扩展未连接"。现在：扩展在线 → 永不因空闲退出；扩展离线且无客户端持续 30 分钟 → 才退出。

3. **响应必须按 cid 路由，禁止广播。**
   每个 stdio 进程的请求 id 都从 1 开始。旧实现把扩展的响应广播给所有客户端，两个会话同时有 id=1 的请求时必然串包（A 的请求被 B 的结果 resolve），表现为"随机报错/结果不对/工具失效"。现在 hub 给每个转发请求分配全局唯一 id（`routeByRelayId`），响应还原原始 id 后只回发起方。

4. **请求可分两类，重试策略不同。**
   - 未送达扩展（hub 直接回 `EXT_OFFLINE`）：安全，客户端等链路恢复后重试；
   - 已送达但回包丢失（`EXT_INFLIGHT_LOST`，如扩展 socket 中断/心跳超时）：**不重试**，否则非幂等操作（click/navigate）会执行两次。

## 通信协议（WebSocket JSON）

定义在 `packages/mcp-server/src/protocol.ts`，扩展侧（原生 JS）与 Server 侧（TS）共享同一份语义。

**请求 (Server → Extension)**
```json
{ "id": 42, "type": "cdp_command", "tabId": 123,
  "method": "Page.navigate", "params": { "url": "https://x" } }
```

**响应 (Extension → Server)**
```json
{ "id": 42, "ok": true, "result": { "frameId": "..." } }
```
错误：`{ "id": 42, "ok": false, "error": "...", "code": "EXT_ERROR" }`

**事件 (Extension → Server → MCP 客户端)**
```json
{ "type": "cdp_event", "tabId": 123,
  "method": "Network.responseReceived", "params": { ... } }
```

Server 用 `id` 做 Promise 配对；默认超时 30s（截图等长操作可单独调大）。

## attach 生命周期

- `chrome.debugger` 要求先 `attach` 才能 `sendCommand`。扩展维护 `attachedTabs: Map<tabId, true>`，`ensureAttached` 保证幂等：已 attach 则跳过；"Another debugger/already attached" 报错视为成功。
- attach 后浏览器顶部出现黄条（Chromium 安全提示，不可去除）。
- `cdp_detach` 主动释放；标签页关闭 / 用户手动取消调试 / 扩展重载时自动清理。

## 事件订阅模型

CDP 事件量大（如 `Network.dataReceived` 高频），无差别全量回传会刷爆。因此采用**显式订阅**：

1. 高层工具（如 `network_capture_start`）调用 `cdp.subscribe(tabId, event)`；
2. 扩展把 `tabId:event` 加入白名单，`onEvent` 只回传白名单内事件；
3. Server 的 `CdpSession` 缓存到内存桶；
4. MCP 客户端用 `cdp_consume_events` 拉取并清空。

> 注意：很多 CDP domain 需先 `enable`（如 `Network.enable`）才会派发事件，这由高层工具负责调用，通用层不替用户决策。

## 安全与访问控制

- **默认仅本机**：hub 只监听 `127.0.0.1`；本机回环（127.0.0.0/8、::1）连接永远放行，无需配置。**管理页 HTTP 与 WS 共用同一端口、同一套白名单**，不存在绕过面。
- **IP 白名单**：需要局域网/远程访问时，在管理页或 `~/.livehitch/config.json` 把 `listenHost` 改为 `0.0.0.0` 并配置 `allowedIps`（精确 IP 或 IPv4/IPv6 CIDR）。hub 在每个新连接（HTTP 请求与 WS upgrade）校验来源 IP：不在白名单 → HTTP 403 / upgrade 前直接拒绝，并记日志。配置按 mtime 热加载；`listenHost` 变更经管理页「重绑生效」在线完成（hub 进程不重启，扩展/客户端几秒内自动重连，失败自动回滚旧地址）。CLI `--host`/`--allow` 优先于配置文件。
- **审计**：所有连接（含被拒 IP）都写入运行日志，`get_access_status` 工具与管理页可实时查看白名单、连接数与拒绝统计。
- 扩展权限较高（debugger/cookies/webRequest），仅在可信环境使用。

## 运行日志

- 统一 JSONL 文件 `~/.livehitch/logs/bridge.log`，hub / stdio / 扩展（ext_log 推送）三路汇入；每行 `{ ts, level, role, event, data }`。
- 服务端记录：hub 启停、重绑、扩展/中继客户端连接与断开（含 IP）、IP 拒绝、心跳失败、配置热加载、桥接重连等。
- 扩展侧记录（结构化、带上下文）：每个请求的 `type/tabId/method/时长`（成功 debug、失败 warn 附错误原因），CDP 断连自愈事件，连接/重连事件。10 秒内重复同文案自动聚合计数，避免刷屏。
- 超过 5MB 自动截断保留尾部 1MB；`get_logs` / 管理页支持 level/keyword/since/limit 过滤，`clear_logs` / 管理页可清空。

## 已知限制

- MV3 service worker 30s 空闲回收：唤醒后自动重连 WS，但回收期间到达的 CDP 事件会丢失（持续操作不受影响）。
- 黄条无法去除。
- 多浏览器实例：一个 MCP Server 进程对应一个扩展连接（新连接会顶替旧的）。
