/**
 * 扩展与 MCP Server 之间的 WebSocket 协议消息定义。
 * 双方共享这套类型，保持序列化格式一致。
 *
 * 分两类请求：
 *  - 原生 API 类（*_tab / *_native / *_script / console_* / netcap_* / perf_*）：
 *    扩展用 chrome.tabs / chrome.scripting / chrome.webRequest 等浏览器原生 API 执行，
 *    不触发 chrome.debugger，浏览器顶部不会出现"正在调试"黄条。
 *  - CDP 透传类（cdp_*）：走 chrome.debugger，需要完整 DevTools 能力时使用（会出黄条）。
 */

/** Server -> Extension：请求 */
export interface ExtRequest {
  id: number;
  type:
    // ---- CDP 透传（chrome.debugger） ----
    | 'cdp_command'
    | 'cdp_subscribe'
    | 'cdp_unsubscribe'
    | 'cdp_detach'
    // ---- 原生 API（chrome.tabs / scripting / webRequest） ----
    | 'navigate_tab'
    | 'screenshot_tab'
    | 'page_content'
    | 'interactive_elements'
    | 'eval_script'
    | 'click_native'
    | 'fill_native'
    | 'press_native'
    | 'console_on'
    | 'console_off'
    | 'netcap_on'
    | 'netcap_off'
    | 'perf_metrics'
    | 'reload_extension'
    // ---- 通用 ----
    | 'list_tabs'
    | 'close_tabs'
    // ---- 后台专属窗口（agent 静默操作区） ----
    | 'ensure_agent_window'
    | 'open_tab'
    | 'wake_tab'
    | 'bring_tab_to_front'
    | 'get_cookies'
    | 'set_cookie'
    | 'clear_cookies'
    | 'ping'
    | 'hub_status' // 由 hub 自身应答，不转发给扩展
    | 'extension_status'; // 由 hub 自身应答：扩展是否在线（客户端重试判定用）
  tabId?: number;
  method?: string; // CDP method，例如 "Page.navigate"
  params?: unknown; // CDP params
  // list_tabs / close_tabs 等
  tabIds?: number[];
  // cookie 相关
  url?: string;
  cookie?: ChromeCookie;
  /** hub 盖上的操作方标记：哪个中继客户端（cid）从哪个 IP 发起。仅用于日志展示。 */
  operator?: { cid: number; ip: string };
  // ---- 原生 API 参数 ----
  // navigate_tab
  waitUntil?: string;
  // navigate_tab：true = 允许导航用户正在浏览的 active 标签页（默认拒绝）
  force?: boolean;
  // screenshot_tab（'png'|'jpeg'）或 page_content（'html'|'text'），按请求类型解释
  format?: string;
  quality?: number;
  fullPage?: boolean;
  // screenshot_tab：true = 激活标签页+聚焦窗口截真实可视区（默认静默 CDP 截图）
  focus?: boolean;
  // page_content / eval_script
  selector?: string;
  expression?: string;
  awaitPromise?: boolean;
  // click_native / fill_native / press_native
  button?: string;
  clickCount?: number;
  value?: string;
  pressEnter?: boolean;
  keys?: string;
}

/** Extension -> Server：响应 */
export interface ExtResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

/** Extension -> Server：事件推送（无 id） */
export interface ExtEvent {
  type: 'cdp_event' | 'ready' | 'bye' | 'console_event';
  tabId?: number;
  method?: string;
  params?: unknown;
  /** console_event：页面上报的 console 条目批次。 */
  entries?: unknown[];
}

/** Extension -> Server：连接就绪后的握手信息 */
export interface ExtReady extends ExtEvent {
  type: 'ready';
  userAgent?: string;
}

/** chrome.cookies.Cookie 的简化镜像（避免依赖 @types/chrome） */
export interface ChromeCookie {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified';
  expirationDate?: number;
}

export type ExtMessage = ExtRequest | ExtResponse | ExtEvent;
