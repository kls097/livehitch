# Livehitch 隐私政策

生效日期：2026-12-21

Livehitch 由两个本地组件组成：一个浏览器扩展，以及一个在本机运行的 MCP server（下称"hub"）。本政策说明它们处理哪些数据、数据流向哪里。**本项目的开发者不收集、不存储、不接收任何用户数据，也没有任何远程服务器、统计或遥测。**

## 数据如何流动

```
MCP 客户端（AI 助手）  <--stdio-->  hub（本机进程）  <--WebSocket-->  浏览器扩展  <--浏览器 API-->  网页
```

整条链路默认全部发生在你的本机：hub 只监听 `127.0.0.1`，扩展只连接本机的 hub。扩展和 hub 都不会向开发者或任何第三方发起网络请求。

唯一会把数据带出本机的环节是 **MCP 客户端本身**：当你让 AI 助手使用 Livehitch 时，工具返回的结果会交给该客户端，客户端可能按其自身隐私政策把它们发送给背后的模型服务商。

## 扩展处理的数据

扩展本身不主动读取任何数据。只有在 MCP 客户端调用某个工具时，它才按指令执行对应操作，并把结果原样返回：

| 工具类型 | 涉及的数据 |
|---|---|
| `list_tabs` / `get_interactive_elements` | 标签页 URL、标题、页面上的链接与可交互元素 |
| `get_page_content` / `evaluate_script` | 页面 HTML 或文本；脚本在网页里执行后的返回值 |
| `screenshot` | 页面截图 |
| `get_cookies` / `set_cookie` / `clear_cookies` | 被查询站点域下的 Cookie |
| `network_capture_*` | 请求 URL、方法、状态码、耗时、失败原因，以及 `content-type` / `content-length` / `location` 三个响应头（不含响应体） |
| `console_capture_*` | 网页的 console 输出与未捕获错误 |
| `cdp_command` 等 | 由 MCP 客户端指定的任意 DevTools 协议命令及其返回 |

这些数据只经 WebSocket 传给 hub，再交给发起请求的 MCP 客户端，不写入磁盘（日志除外，见下节）。

## 本地存储

- **`chrome.storage.local`**：只保存 hub 的地址与端口、运行日志缓冲区、后台窗口 ID。不保存 Cookie、页面内容或凭据。
- **`~/.livehitch/config.json`**：监听地址与 IP 白名单，由你（或你在管理页的操作）写入。
- **`~/.livehitch/logs/bridge.log`**：运行日志，JSON 格式，保存在本机。内容是连接事件和每个请求的元数据——请求类型、标签页 ID、耗时、来源 IP，以及 URL（截断至 120 字符）、CSS 选择器、脚本表达式的前 80 个字符。**不含**页面内容、截图、网络响应体和 Cookie 值。文件超过 5MB 时自动截断保留尾部；可在扩展弹窗、管理页或通过 `clear_logs` 工具随时清空。

## 权限及用途

| 权限 | 用途 |
|---|---|
| `debugger` | 通过 DevTools 协议进行静默截图、事件订阅、任意 CDP 命令。被调试的标签页顶部会出现浏览器自带的"正在调试"提示条。 |
| `tabs` | 列出、打开、关闭、导航标签页，等待页面加载完成。 |
| `scripting` | 在网页里读取内容、扫描元素、执行 MCP 客户端下发的脚本、模拟点击与输入、注入 console 钩子。 |
| `cookies` | 按工具指令读取、写入、删除 Cookie。 |
| `webRequest` | 网络捕获：观察请求的 URL、方法、状态码与耗时。 |
| `storage` | 保存 hub 地址、端口与日志缓冲区。 |
| `alarms` | 每 30 秒检查一次扩展后台进程是否存活。 |
| `offscreen` | 在独立于 service worker 的文档里持有 WebSocket 长连接。 |
| 主机权限 `<all_urls>` | 上述操作需要作用于任意网页。 |

## 连接远程 hub 时

你可以在扩展弹窗里把 hub 地址改为另一台机器。此时数据会经由**未加密的 WebSocket**在你的网络中传输，hub 侧以 IP 白名单控制谁能连接。请只在可信的网络中启用，并理解该链路不提供加密。

## 你的控制权

- 随时在浏览器的扩展管理页禁用或卸载扩展，所有数据读取即停止。
- 随时清空运行日志，或直接删除 `~/.livehitch` 目录。
- 不调用相关工具，扩展就不会读取对应的任何数据。

## 联系方式

对本政策有疑问，请通过 <https://github.com/kls097/livehitch/issues> 提交 Issue。
