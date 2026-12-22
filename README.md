# Livehitch

让本地 **AI 助手（任何支持 MCP 的客户端）直连你正在用的真实浏览器**（Edge、Chrome 等 Chromium 系），无需 `--remote-debugging-port=9222`，无需重启浏览器、无需新开实例、无需搬运 Cookie。

**默认走浏览器原生 API**（chrome.tabs / chrome.scripting / chrome.webRequest）：导航、截图、读页面、执行 JS、点击/填充、console 捕获、网络捕获、性能指标等日常操作**不触发调试黄条**。需要完整 DevTools 能力时（任意 CDP domain、事件订阅、视口模拟等），`cdp_command` 等透传工具经 `chrome.debugger` 兜底。CDP 能做什么，AI 助手就能做什么。

| 方案 | 需要调试端口 | 复用真实登录态 | 日常操作黄条 |
|------|:---:|:---:|:---:|
| `chrome-devtools-mcp` / Playwright | ✅ 要 `--remote-debugging-port` 开新实例 | ❌ | — |
| 截图类插件 | ❌ | ✅ | — |
| **本工具（原生模式）** | ❌ | ✅ | **无** |
| **本工具（CDP 兜底）** | ❌ 用 `chrome.debugger` | ✅ | 有（仅使用 cdp_* 工具时） |

## 为什么用它

| 方案 | 需要调试端口 | 复用真实登录态 | 日常操作黄条 | CDP 完整性 |
|------|:---:|:---:|:---:|:---:|
| `chrome-devtools-mcp` / Playwright | ✅ 要 `--remote-debugging-port` 开新实例 | ❌ | — | ✅ |
| 截图类插件 | ❌ | ✅ | — | ❌ 仅截图 |
| **本工具（原生模式）** | ❌ | ✅ | **无** | — |
| **本工具（CDP 兜底）** | ❌ 用 `chrome.debugger` | ✅ | 有（仅 cdp_* 工具） | ✅ 全 domain 透传 |

- **原生层（默认）**：`chrome.tabs` / `chrome.scripting` / `chrome.webRequest` / `chrome.cookies`，覆盖日常自动化，无黄条。
- **CDP 层（兜底）**：`chrome.debugger.attach` + `sendCommand(任意 method)` + `onEvent(任意事件)` = 等价于 9222 的全部 CDP 能力，但作用在**你已登录、已打开**的真实浏览器会话上。

## 系统架构

```
┌──────────┐ stdio(MCP) ┌─────────────┐  WebSocket   ┌──────────────────┐ 原生API/CDP ┌────────────┐
│ AI 助手  │◄──────────►│ MCP Server  │◄────────────►│ 浏览器扩展       │◄───────────►│ 真实标签页 │
│          │            │ + hub daemon│  <host>:9223  │ background(SW)   │             │ (含登录态) │
└──────────┘            └──────┬──────┘              └──────────────────┘             └────────────┘
                               │ HTTP（同端口）
                        浏览器打开管理页：日志 / IP 白名单
```

- **MCP Server + hub daemon**：hub 常驻持有端口（扩展连接不断线），同端口内置管理页 HTTP 服务；MCP stdio 进程把工具调用转成 JSON-RPC 请求。
- **浏览器扩展**：background service worker 执行操作——默认浏览器原生 API，`cdp_*` 请求走 `chrome.debugger`；事件回推给 Server。

## 快速开始

### 1. 安装 MCP Server

MCP server 已发布到 npm，包名 `livehitch-mcp`，直接运行即可，无需克隆仓库：

```bash
npx livehitch-mcp        # MCP server 以 stdio 方式运行，通常由 MCP 客户端拉起
```

也可以从源码构建：

```bash
git clone https://github.com/kls097/livehitch.git livehitch && cd livehitch
npm install
npm run build          # 产出 packages/mcp-server/dist/index.js
```

### 2. 安装浏览器扩展

Edge Add-ons 商店的版本已提交审核，通过后可以直接从商店安装；在此之前按下面的步骤从源码加载。

1. 打开浏览器的扩展管理页（Edge：`edge://extensions/`，Chrome：`chrome://extensions/`）。
2. 开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择 `packages/extension` 文件夹。
4. 扩展会自动连接 `ws://127.0.0.1:9223`（首次连接失败正常，Server 启动后自动重连）。

### 3. 在 MCP 客户端里配置

以 Claude Desktop 为例（其他 MCP 客户端同理），编辑 `~/Library/Application Support/Claude/claude_desktop_config.json`（macOS）：

```json
{
  "mcpServers": {
    "livehitch": {
      "command": "npx",
      "args": ["livehitch-mcp", "--ws-port", "9223"]
    }
  }
}
```

重启 Claude Desktop，即可在对话中调用浏览器工具。

> 从源码运行时，把 `command` / `args` 换成 `node` 与 `/绝对路径/livehitch/packages/mcp-server/dist/index.js`。

### 4. 试试

在 AI 助手里说：「列出我的浏览器标签页」→ 调用 `list_tabs`；「对当前页截图」→ `screenshot`；「读取页面所有可点击元素」→ `get_interactive_elements`。

## 提供的工具

分两层：**原生 API 层**（默认，无黄条）+ **CDP 透传层**（兜底，任意 CDP 能力）。

### 原生 API 层（默认，无调试黄条）
| 工具 | 说明 |
|------|------|
| `list_tabs` / `close_tabs` | 标签页管理（`list_tabs` 标记哪些标签页在后台专属窗口） |
| `open_tab` | **静默打开新页面**：后台专属窗口（不抢屏幕/焦点），创建即挂 debugger 防休眠 |
| `bring_tab_to_front` | 把后台窗口的标签页移回用户可见窗口（仅用户要求查看时用） |
| `navigate` | 导航并等待加载（chrome.tabs）。用户正在浏览的 active 标签页默认拒绝导航（`force=true` 放行），防止 agent 把用户页面换掉 |
| `screenshot` | 默认 CDP 静默截图（不激活标签页/不聚焦窗口，后台标签页可用；fullPage 用 `captureBeyondViewport` 一次取整页）。`focus=true` 才走"激活+聚焦"的可视区截图 |
| `get_page_content` | 提取 HTML 或文本（chrome.scripting） |
| `get_interactive_elements` | 扫描可交互元素 |
| `evaluate_script` | 页面主世界执行任意 JS（chrome.scripting，受页面 CSP 限制） |
| `click_element` / `fill_input` / `press_key` | 合成事件交互（chrome.scripting） |
| `network_capture_start` / `network_capture_stop` | 网络抓包（chrome.webRequest，**不含响应体**） |
| `get_cookies` / `set_cookie` / `clear_cookies` | Cookie 读写 |
| `console_capture_start` / `console_capture_stop` | console 日志捕获（页面注入钩子） |
| `performance_trace` | 性能指标（页面 performance API） |

> **静默策略**：agent 操作默认不打扰用户——开新页一律 `open_tab`（后台窗口）；
> 截图默认 CDP 静默；冻结标签页不再"激活+聚焦"自动唤醒（报错并引导改用后台窗口）；
> 用户 active 标签页禁止直接导航。唯一会切屏幕的是 `bring_tab_to_front`（用户主动要求查看）。

### CDP 透传层（走 chrome.debugger，会出黄条）
- `cdp_command` — 透传任意 CDP 命令（method + params）
- `cdp_subscribe_event` / `cdp_unsubscribe_event` / `cdp_consume_events` — 订阅/拉取任意 CDP 事件
- `cdp_detach` — 释放某标签页的调试会话
- `set_device_metrics` — 视口/UA 模拟（无原生等价物）
- `screenshot` 的 `clip` 参数 — 区域裁剪

### 运维
| 工具 | 说明 |
|------|------|
| `get_logs` / `clear_logs` | 查看/清空插件运行日志（服务端 + 扩展侧） |
| `get_access_status` | IP 白名单与连接状态 |

完整参数见 [docs/TOOLS.md](docs/TOOLS.md)。

## 管理页（推荐）

浏览器打开 **http://127.0.0.1:9223/** 即可管理一切（hub 同端口内置 HTTP 服务，与 WS 共用 IP 白名单）：

- **运行状态**：监听地址、扩展连接（含来源 IP）、客户端数、接受/拒绝计数
- **IP 白名单**：查看/添加/删除规则（保存即热生效）、切换监听地址（在线重绑，无需重启进程）
- **运行日志**：按级别/关键字过滤、自动刷新、清空；**扩展侧日志也汇入这里**（每个请求的类型/tabId/方法/耗时，失败原因带完整上下文，10 秒内重复日志自动聚合）

## 查看日志

三个入口，数据同源（JSONL 文件 `~/.livehitch/logs/bridge.log`）：

1. **管理页**（推荐）：`http://127.0.0.1:9223/` → 「运行日志」，支持级别/关键字过滤、自动刷新、清空。
2. **AI 助手里调用 `get_logs`**：支持 `level`/`keyword`/`since`/`limit` 过滤，适合排障会话。
3. **直接看文件** 或 **扩展 popup → 「运行日志」**。

日志内容分两路，均已结构化：

- **服务端（hub/stdio）**：连接建立/断开（含来源 IP）、白名单拒绝、心跳失败、重绑、配置热加载等。
- **扩展侧（汇入同一文件）**：每个请求的 `type/tabId/method/耗时`（成功为 debug 级），失败必带完整上下文（哪个 tab 的哪个操作、错误原因、耗时）；10 秒内重复的同类失败自动聚合计数，不再刷屏。CDP 会话意外断开（如用户打开 DevTools）会自动重连重试并记录。

## IP 访问控制（白名单）

默认 hub 只监听 `127.0.0.1`，仅本机可连，**无需任何配置**（本机回环地址永远放行）。要让局域网/远程机器的浏览器连进来时：

1. 最简单：管理页 `http://127.0.0.1:9223/` → 「IP 白名单」→ 切换监听地址为 `0.0.0.0`、添加对方 IP → 保存 → 点「重绑生效」（在线换绑，不重启进程、扩展自动重连）。
2. 或直接编辑 `~/.livehitch/config.json`：

```json
{
  "listenHost": "0.0.0.0",
  "allowedIps": ["192.168.1.50", "10.0.0.0/24"]
}
```

3. `allowedIps` 支持精确 IP 与 IPv4/IPv6 CIDR。**保存即热生效**（无需重启）；不在白名单内的连接（WS 和 HTTP 管理页都一样）会被拒绝并记入日志。
4. `listenHost` 变化需要重新绑定监听：管理页「重绑生效」按钮，或 `curl -X POST http://127.0.0.1:9223/api/hub/rebind`（在线完成，几秒内扩展/客户端自动重连）。
5. 远程浏览器扩展端：在扩展 popup 把「服务器」从 `127.0.0.1` 改成 hub 机器的 IP。
6. 在 AI 助手里调用 `get_access_status` 可随时查看监听地址、白名单、当前连接与被拒绝统计。

也可用 CLI 一次性指定（优先于配置文件）：`node dist/hub.js 9223 --host 0.0.0.0 --allow 192.168.1.50 --allow 10.0.0.0/24`，或在 MCP 客户端的启动参数里透传 `--ws-host 0.0.0.0 --ws-allow 192.168.1.50`。

## 重要说明

- **调试黄条**：使用 `cdp_command` 等 CDP 透传工具时出现（`chrome.debugger` 的 Chromium 安全机制，无法去除）。**`screenshot` 默认也走 CDP（静默截图需要）**，被截图的标签页会出现黄条；后台专属窗口里的标签页黄条用户不可见。导航/交互/console/网络捕获等原生工具不出黄条。调用 `cdp_detach` 可消除黄条。
- **默认仅本机**：WebSocket 默认只监听 `127.0.0.1`；如需开放给局域网，见上文「IP 访问控制」，务必配置白名单。
- **原生模式的已知差异**：`evaluate_script` 受目标页面 CSP 限制（严格站点可能拒绝 eval，会返回明确错误）；`press_key` 是合成事件（只触发页面监听器，不产生真实文字输入，输入请用 `fill_input`）；`network_capture` 不含响应体（需要时走 CDP Network domain）；静默整页截图用 `captureBeyondViewport` 一次取整页（超长页失败时自动降级为视口截图）；`focus=true` 模式的整页截图仍是滚动拼接（固定头部会重复、懒加载内容可能截不到，超 15 屏截断）。
- **静默策略边界**：后台专属窗口尽量置于屏幕外，个别平台可能把窗口拉回可视区（不抢焦点，只叠在其他窗口后面）；挂着 debugger 的标签页不会被 Edge 休眠冻结，但用户自己窗口里的后台标签页仍可能休眠——此时注入/CDP 会超时报错（不再自动唤醒抢焦点），改在后台窗口打开即可。
- **权限**：扩展需 `debugger`/`tabs`/`cookies`/`webRequest` 等权限，请仅在你信任的环境使用。每项权限的用途与数据处理说明见 [PRIVACY.md](PRIVACY.md)。
- **MV3 service worker 寿命**：长时间无活动 service worker 可能被回收，下次有请求时会自动唤醒并重连 WebSocket；WS 长连接由 offscreen document 持有，不受 SW 回收影响。

## 连接稳定性（断连治理）

"插件老断连"的根因不是心跳参数，而是三个组件曾各自**按空闲杀自己**。现已按以下契约收敛（详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#连接生命周期与请求路由断连治理红线)）：

| 组件 | 退出条件 | 说明 |
|------|----------|------|
| MCP stdio 进程 | stdin 关闭 / 信号 / 父进程消失 | **不再**"10 分钟无请求就退出"（历史断连主因，8 天发生 1166 次） |
| hub daemon | 扩展离线 **且** 无客户端 30 分钟 | 扩展在线时永不退出，浏览器链路不再被主动拆掉 |
| 扩展 WS | 3s 重连 + 断线 outbox | 断线期间的回包先入队，重连后 20s 内补发 |

另外：hub 转发请求时会分配全局唯一 id 并按 cid 回包（多会话不再串包）；扩展离线时请求立即回 `EXT_OFFLINE`，由客户端等链路恢复后重试；而**已送达但回包丢失**（`EXT_INFLIGHT_LOST`）不重试，避免 click/navigate 执行两次。

回归测试：`node scripts/e2e-connection.mjs`（隔离目录 + 独立端口，覆盖上述四条契约）。

## 项目结构

```
livehitch/
├── packages/
│   ├── mcp-server/        # MCP 服务端（MCP 客户端的子进程）
│   │   └── src/
│   │       ├── index.ts           # 入口
│   │       ├── mcp-server.ts      # 工具注册
│   │       ├── ws-bridge.ts       # WebSocket 桥接
│   │       ├── hub.ts             # 常驻 daemon：端口 + 白名单 + 管理页 HTTP + hub_status
│   │       ├── admin.ts           # 管理页（REST + 内嵌 UI）
│   │       ├── cdp-session.ts     # CDP 会话/事件缓存
│   │       ├── protocol.ts        # WS 协议类型（原生 + CDP 两层）
│   │       ├── logger.ts          # JSONL 运行日志（文件 + 内存 ring）
│   │       ├── access-control.ts  # 配置文件 + IP/CIDR 白名单匹配（热加载）
│   │       └── tools/             # 各工具实现
│   └── extension/         # 浏览器扩展（MV3，Edge / Chrome 等 Chromium 系）
│       ├── manifest.json
│       ├── background.js          # service worker：原生 API 执行 + CDP 兜底 + 请求级日志
│       ├── offscreen.{html,js}    # WS 持有者（支持远程 hub 地址）
│       ├── popup.{html,js,css}    # 状态面板 + 运行日志查看
│       └── icons/
├── scripts/gen-icons.mjs  # 图标生成
├── smoke-access-log.mjs   # 白名单/日志冒烟测试
├── smoke-logs-tools.mjs   # 日志工具冒烟测试
└── docs/                  # 架构与工具文档
```

## 开发

```bash
npm install
npm run build          # 编译 TS
npm run typecheck      # 类型检查
npm run dev            # 用 tsx 直跑（无需编译）
```

生成图标：`node scripts/gen-icons.mjs`

## 致谢

架构思路参考了开源项目 [unagi-cq/cdp-bridge-mcp](https://github.com/Unagi-cq/cdp-bridge-mcp)（扩展主动连本地 WS）与 [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome)（工具分层），本项目聚焦于**轻量的完整 CDP 透传**。

## License

MIT
