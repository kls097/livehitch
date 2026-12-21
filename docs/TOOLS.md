# 工具参考

所有工具通过 MCP 暴露。返回均为 `{ content: [{ type: 'text'|'image', ... }] }`。

工具分两层：**原生 API 层**（默认，浏览器原生 API 实现，不触发调试黄条）与 **CDP 透传层**（`chrome.debugger`，使用时浏览器顶部出现黄条）。每个工具标注了所属层级。

## 通用 CDP 透传层（会出黄条）

### `cdp_command`
透传任意 CDP 命令。**核心兜底工具**：任何 CDP domain/method 都能调用。

| 参数 | 类型 | 必需 | 说明 |
|------|------|:---:|------|
| `tabId` | int | ✅ | 目标标签页 ID |
| `method` | string | ✅ | CDP 方法名，如 `Page.navigate` |
| `params` | object | | CDP 参数对象 |
| `timeoutMs` | int | | 超时毫秒，默认 30000 |

示例：`{ "tabId": 123, "method": "Network.setCacheDisabled", "params": { "cacheDisabled": true } }`

### `cdp_subscribe_event` / `cdp_unsubscribe_event`
订阅/取消订阅某 CDP 事件，事件缓存到内存供拉取。

| 参数 | 类型 | 必需 |
|------|------|:---:|
| `tabId` | int | ✅ |
| `event` | string | ✅ 如 `Network.responseReceived` |

### `cdp_consume_events`
拉取并清空某订阅事件自上次以来的全部缓存。返回事件数组。

### `cdp_detach`
释放某标签页调试会话（黄条消失）。

| 参数 | 类型 | 必需 |
|------|------|:---:|
| `tabId` | int | ✅ |

---

## 标签页管理

### `list_tabs`
返回所有标签页：`[{ tabId, windowId, url, title, active, favIconUrl, agentWindow? }]`。已过滤掉 `edge://`/`chrome://` 内部页。`agentWindow: true` 表示该标签页在后台专属窗口（agent 静默操作区）中。

### `open_tab`（静默）
| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `url` | string(url) | ✅ | 要打开的页面 URL |

在后台专属窗口静默打开新标签页并等加载完成：`focused:false` + 屏幕外窗口，不抢屏幕/焦点/不打扰用户。新标签页创建即挂 debugger（挂着调试器的标签页不会被 Edge 休眠冻结；黄条只出现在不可见的后台窗口里）。agent 打开任何新页面都应使用此工具。

### `wake_tab`（静默唤醒）
| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `tabId` | int | ✅ | 要唤醒的标签页 |

唤醒被 Edge 休眠冻结的标签页。注入/CDP 超时后**已内置自动唤醒重试**（静默，不抢屏幕），通常无需手动调；本工具用于自动唤醒仍失败时的显式兜底：无头激活（只在后台窗口内切 active，不聚焦窗口、不切用户屏幕）+ 补挂 debugger 防再次冻结，约 1.2s 后自动复位激活态。返回 `{ tabId, woken: true, attached, silent: true }`；`attached:false` 表示 debugger 没挂上，标签页之后可能再次休眠。仍失败改用 `open_tab` 重开页面。

### `bring_tab_to_front`
| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `tabId` | int | ✅ | 要展示的标签页 |

把后台窗口的标签页移回用户可见窗口并激活（先摘掉调试黄条）。仅在用户明确要求查看结果时使用——它就是唯一"故意打扰"的工具。

### `close_tabs`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabIds` | int[] | 要关闭的标签页 ID |

---

## 页面

### `navigate`（原生，带静默守卫）
| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `tabId` | int | ✅ | |
| `url` | string(url) | ✅ | |
| `waitUntil` | enum | | `load`/`DOMContentLoaded`（等加载完成）/`networkIdle0`/`networkIdle2`（完成后再静置 800ms 近似） |
| `force` | bool | | 用户正在浏览的标签页（非后台窗口的 active tab）默认拒绝导航；`force=true` 显式放行（仅用户明确要求时） |

底层 `chrome.tabs.update` + 等待加载完成。返回 `{tabId, url, title, loaded}`。

### `screenshot`（默认 CDP 静默；focus=true 走原生可视区）
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `format` | `png`/`jpeg` | 默认 png |
| `quality` | int(0-100) | jpeg 质量 |
| `fullPage` | bool | 整页截图。静默模式下由 CDP `captureBeyondViewport` 一次取整页（失败降级为视口）；focus 模式下滚动分段拼接（上限 15 屏） |
| `focus` | bool | 默认 false：CDP 静默截图（不激活标签页、不聚焦窗口，后台标签页可用；被截图的标签页会出调试黄条）。true：激活标签页+聚焦窗口截真实可视区（打扰用户，仅显式要求时用） |
| `clip` | `{x,y,width,height,scale?}` | 区域裁剪（走 CDP，与 fullPage 互斥） |
| `storeBase64` | bool | true 返回 image 内容；false 仅返回说明 |

返回含 `mode` 字段标明截图方式：`cdp-silent` / `cdp-fullpage` / `cdp-viewport-fallback` / `native-visible` / `native-fullpage-stitch`。后台窗口的标签页永远静默（focus 参数被忽略，只记一条 warn 日志）。

### `get_page_content`（原生）
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `format` | `html`/`text` | 默认 text |
| `selector` | string | 仅取该元素 |

另支持 `maxLen`/`offset` 分页。底层 `chrome.scripting.executeScript`。

### `get_interactive_elements`（原生）
扫描可见的可交互元素（a/button/input/select/textarea/[role=button]），返回 `[{ selector, tag, type, text, name, placeholder, href }]`。

### `set_device_metrics`（CDP，无原生等价物）
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `width`/`height` | int | 视口尺寸 |
| `deviceScaleFactor` | number | DPR |
| `mobile` | bool | 移动端模式 |
| `userAgent` | string | 自定义 UA |
| `reset` | bool | 清除覆盖 |

底层 `Emulation.setDeviceMetricsOverride` / `Network.setUserAgentOverride`。使用时会出现调试黄条。

---

## 执行 JS

### `evaluate_script`（原生）
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `expression` | string | JS 表达式，在页面主世界（MAIN）eval |
| `awaitPromise` | bool | 默认 true |
| `maxLen`/`offset` | int | 截断/分页 |

底层 `chrome.scripting.executeScript`（world: MAIN）。与 CDP 差异：受目标页面 CSP 限制，严格站点可能拒绝 eval（返回明确错误）。

---

## 交互（原生：chrome.scripting 合成事件）

### `click_element`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `selector` | string | CSS 选择器 |
| `button` | `left`/`right`/`middle` | 默认 left |
| `clickCount` | int | 默认 1 |

滚动到可见 → 派发 pointer/mouse 事件序列 + `el.click()`（触发默认行为）；右键派发 contextmenu。

### `fill_input`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `selector` | string | |
| `value` | string | 要填入文本 |
| `pressEnter` | bool | 派发 Enter 键事件；页面未接管且元素在 form 内时补一次提交 |

原生 value setter + input/change 事件，React/Vue 可识别；支持 input/textarea/select/contenteditable。

### `press_key`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `keys` | string | 如 `Enter`、`Tab`、`Control+c` |

合成 KeyboardEvent（只触发页面监听器，不产生真实文字输入；要输入内容用 fill_input）。

---

## 网络监控（原生：chrome.webRequest，无响应体）

### `network_capture_start`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |

观察 `onBeforeRequest`/`onCompleted`/`onErrorOccurred`（按 tabId 过滤）。

### `network_capture_stop`
| 参数 | 类型 | 说明 |
|------|------|------|
| `tabId` | int | ✅ |
| `includeBody` | bool | **原生模式不支持响应体**，仅为兼容保留 |
| `filterText` | string | URL 子串过滤 |

返回 `{ summary, requests[]（url/method/status/durationMs/关键响应头）, failed[] }`。需要响应体时用 `cdp_command` 走 CDP `Network` domain（会出黄条）。

---

## Cookie

### `get_cookies`
| 参数 | 类型 | 说明 |
|------|------|------|
| `url` | string | URL 或域名 |

### `set_cookie`
| 参数 | 类型 | 说明 |
|------|------|------|
| `cookie` | object | `{ url, name, value, domain?, path?, secure?, httpOnly?, sameSite?, expirationDate? }` |

### `clear_cookies`
| 参数 | 类型 | 说明 |
|------|------|------|
| `url` | string | 清除该 URL 相关所有 cookie |

底层 `chrome.cookies`。

---

## 诊断（原生）

### `console_capture_start` / `console_capture_stop`（原生）
注入页面钩子：`console.log/info/warn/error/debug` + `window.onerror` + `unhandledrejection`（页面导航后自动重注入）。stop 可按 `level`(`log`/`info`/`warn`/`error`/`debug`) 过滤，返回 `{count, logs:[{time, level, args}]}`。

### `performance_trace`（原生）
无参数（除 `tabId`）。返回页面 `performance` API 数据：Navigation Timing、Paint、资源统计（count/总传输量）、JS 堆内存。

---

## 运维（日志与访问控制）

> 浏览器直接打开 **http://127.0.0.1:9223/** 管理页：可视化看日志、管白名单、在线重绑监听地址（与下面工具同数据源）。

### `get_logs`
查看插件运行日志（连接、白名单拒绝、心跳失败、重连等），排查「扩展连不上/工具失败」。日志文件 `~/.livehitch/logs/bridge.log`（JSONL）。

| 参数 | 类型 | 说明 |
|------|------|------|
| `limit` | int | 最近多少条，默认 100，上限 1000 |
| `level` | `debug`/`info`/`warn`/`error` | 最低级别过滤（warn = warn+error） |
| `keyword` | string | 事件名/内容关键字，如 `denied`、`reconnect` |
| `since` | int | 只返回该毫秒时间戳之后的条目 |

返回 `{ count, source: file|memory, logFile, entries[] }`。

### `clear_logs`
清空日志文件。返回 `{ cleared, logFile }`。

### `get_access_status`
查看 IP 访问控制与 hub 实时状态：监听地址、白名单规则、扩展/客户端连接情况、被拒统计与最近被拒 IP。hub 不可达时退回配置文件信息并给出 `hubError`。白名单配置在 `~/.livehitch/config.json`，编辑即热生效；本机回环永远放行。

---

## 典型工作流

```
1. open_tab               → 在后台专属窗口静默打开目标页面（不抢屏幕/焦点）
2. cdp_subscribe_event    → 订阅需要的事件（可选）
3. screenshot / get_page_content / get_interactive_elements（默认全部静默）
4. click_element / fill_input
5. network_capture_stop / console_capture_stop → 取回数据
6. bring_tab_to_front     → 仅当用户要求亲自查看结果时
7. close_tabs             → 收尾关闭后台标签页
```

> 静默约束：不要 navigate 用户正在浏览的标签页（会被守卫拒绝，改用 open_tab）；
> 不要期待截图会激活页面——默认截图全程不改变任何 tab/窗口状态。

## CDP 方法速查（用于 cdp_command）

常用 domain：`Page` `Runtime` `Network` `DOM` `Input` `Emulation` `Performance` `Log` `Security` `Target` `Fetch` `ServiceWorker` `Storage` `Tracing`。完整列表见 https://chromedevtools.github.io/devtools-protocol/
