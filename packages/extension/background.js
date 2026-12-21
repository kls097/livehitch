/**
 * 浏览器扩展 background service worker（适用于 Edge / Chrome 等 Chromium 系浏览器）。
 *
 * 架构：service worker 不直接持有 WebSocket（MV3 会回收 worker 导致 WS 断开）。
 * WS 连接由 offscreen document 持有（生命周期独立、可可靠重连）。
 * worker 职责：
 *  1. 确保 offscreen document 存在。
 *  2. 接收 offscreen 转来的 WS 消息（请求/事件），执行操作并回传结果。
 *  3. 把执行结果通过 offscreen 发回 WS server。
 *
 * 操作分两层：
 *  - 原生 API 层（默认）：chrome.tabs / chrome.scripting / chrome.webRequest 等浏览器
 *    原生 API。不触发 chrome.debugger，浏览器顶部不会出现"正在调试"黄条。
 *    覆盖：导航、截图、页面内容/元素读取、执行 JS、点击/填充/按键、
 *    console 捕获、网络捕获、性能指标。
 *  - CDP 透传层（兜底）：chrome.debugger。仅 cdp_command / cdp_subscribe 等
 *    通用透传请求使用（会出黄条），供需要完整 DevTools 能力的场景。
 *
 * 静默策略（不打扰用户，agent 操作的核心约束）：
 *  - agent 打开页面一律走后台专属窗口（ensure_agent_window / open_tab），
 *    该窗口 focused:false 创建、置于屏幕外，用户不可见；
 *  - 后台窗口的标签页创建即挂 debugger——挂着调试器的标签页不会被 Edge
 *    休眠冻结，注入/CDP/截图在后台稳定可用（黄条只出现在不可见窗口里）；
 *  - 截图默认走 CDP Page.captureScreenshot（后台/未激活标签页可用，不激活
 *    标签页、不聚焦窗口）；仅显式 focus=true 才走"激活+聚焦"的原生可视区
 *    截图（用户明确要求查看真实可视区时）；
 *  - 禁止自动唤醒冻结标签页（原逻辑激活标签页+聚焦窗口会抢占用户屏幕），
 *    改为重试一次后返回明确错误，引导 agent 改用后台窗口；
 *  - 用户正在浏览的标签页（非后台窗口的 active tab）默认拒绝 navigate，
 *    force=true 显式放行。
 *
 * 日志：所有请求的成功/失败都带上下文（类型、tabId、方法/选择器、耗时），
 * 10 秒内重复的同文案日志自动聚合计数；同时经 WS 推给 hub 落地到统一日志文件。
 */

const OFFSCREEN_URL = 'offscreen.html';

// ---------- 状态（仅当前 worker 生命周期内有效） ----------
const DEFAULT_PORT = 9223;
const DEFAULT_HOST = '127.0.0.1';
/** background 运行日志的 storage 键（offscreen 用 extLogsOff，各写各的避免并发覆盖）。 */
const BG_LOG_KEY = 'extLogsBg';
const BG_LOG_MAX = 200;
let wsPort = DEFAULT_PORT;
let wsHost = DEFAULT_HOST;
/** 已 attach 的标签页：tabId -> 是否 attach。 */
const attachedTabs = new Map();
/** 已订阅的事件：key=`${tabId}:${event}` -> true。 */
const subscribedEvents = new Set();
/** console 捕获中的标签页。 */
const consoleCaptures = new Set();
/** 网络捕获会话：tabId -> {store, listeners[]}。 */
const netCaptures = new Map();

// ---------- 运行日志 ----------
let bgLogBuffer = [];

/** 记一条运行日志。detail 为结构化上下文。10s 内同文案+同请求聚合（count++）。 */
async function extLog(level, msg, detail) {
  const now = Date.now();
  // 聚合键必须区分请求身份（type/method），否则 list_tabs 和 cdp_command 的
  // 「请求完成」会因为文案相同被错误合并成一条。
  const aggKey = (lvl, m, d) => {
    const dd = d && typeof d === 'object' ? d : {};
    return `${lvl}|${m}|${dd.type ?? ''}|${dd.method ?? ''}|${dd.url ?? ''}`;
  };
  const last = bgLogBuffer[bgLogBuffer.length - 1];
  if (last && aggKey(last.level, last.msg, last.detail) === aggKey(level, msg, detail) && now - last.ts < 10_000) {
    last.count = (last.count || 1) + 1;
    last.ts = now;
    if (detail !== undefined) last.detail = detail; // 保留最新一次的上下文
  } else {
    bgLogBuffer.push({ ts: now, level, msg, count: 1, ...(detail !== undefined ? { detail } : {}) });
    if (bgLogBuffer.length > BG_LOG_MAX) bgLogBuffer.splice(0, bgLogBuffer.length - BG_LOG_MAX);
  }
  log(`[${level}]`, msg, detail !== undefined ? detail : '');
  const entry = bgLogBuffer[bgLogBuffer.length - 1];
  try { await chrome.storage.local.set({ [BG_LOG_KEY]: bgLogBuffer }); } catch (e) { /* storage 异常忽略 */ }
  // 推给 hub，汇入统一日志文件（管理页/ get_logs 可见）。
  sendToWs({ type: 'ext_log', ...entry });
  return entry;
}

/** 合并 offscreen + background 两路日志，按时间倒序（新在前），供 get_status 返回。 */
async function mergedLogs(limit = 100) {
  let off = [];
  try {
    const stored = await chrome.storage.local.get(['extLogsOff']);
    if (Array.isArray(stored.extLogsOff)) off = stored.extLogsOff;
  } catch (e) { /* ignore */ }
  return [...off, ...bgLogBuffer]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}

// ---------- offscreen document 管理 ----------
async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    // 注意：Edge/旧版 Chrome 不支持 WEB_SOCKET reason，用 WORKERS（后台工作逻辑）。
    reasons: ['WORKERS'],
    justification: '持久持有与本地 MCP server 的 WebSocket 连接，不受 service worker 回收影响。',
  });
  log('offscreen document 已创建');
}

/** 向 offscreen 发消息（最终发给 WS server）。 */
function sendToWs(msg) {
  chrome.runtime.sendMessage({ dir: 'to_ws', msg }).catch(() => { /* offscreen 未就绪 */ });
}

// ---------- 通用工具 ----------
function target(tabId) { return { tabId }; }

function preview(v, n = 80) {
  if (v === undefined || v === null) return undefined;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** 带超时的 Promise（超时后放弃底层操作，不中断它）。 */
function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label || '操作'}超时（${ms}ms）`)), ms)),
  ]);
}

/**
 * 冻结标签页自动唤醒（静默）：无头激活 + 挂 debugger 防再冻结，不聚焦窗口、
 * 不切换用户屏幕。open_tab 之外的标签页被 Edge 休眠冻结后，注入/CDP 超时路径
 * 会先调这里自救，再重试一次原操作。返回 true 表示已尝试唤醒。
 * 并发去重：同一标签页的唤醒只跑一份，后来的调用等同一份 Promise。
 */
const wakeInFlight = new Map();
async function autoWake(tabId) {
  if (wakeInFlight.has(tabId)) return wakeInFlight.get(tabId);
  const p = (async () => {
    const t0 = Date.now();
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return false;
      const prevActive = tab.active;
      // 原本激活的兄弟标签页：复位时切回它（tabs.update({active:false}) 是 no-op）
      let prevActiveTabId = null;
      if (!tab.active) {
        const siblings = await chrome.tabs.query({ windowId: tab.windowId, active: true }).catch(() => []);
        prevActiveTabId = siblings.length ? siblings[0].id : null;
      }
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      if (!attachedTabs.has(tabId)) {
        try { await ensureAttached(tabId); } catch (e) {
          void extLog('warn', '自动唤醒挂 debugger 失败，标签页可能再次休眠', { tabId, error: String(e && e.message) });
        }
      }
      await sleep(1_200);
      if (!prevActive && prevActiveTabId != null && prevActiveTabId !== tabId) {
        await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
      }
      void extLog('info', '标签页已自动唤醒（无头激活 + 防冻结）', { tabId, ms: Date.now() - t0 });
      return true;
    } catch (e) {
      void extLog('warn', '自动唤醒失败', { tabId, error: String(e && e.message) });
      return false;
    } finally {
      wakeInFlight.delete(tabId);
    }
  })();
  wakeInFlight.set(tabId, p);
  return p;
}

/**
 * 在页面里执行注入函数（chrome.scripting，默认隔离世界）。
 * 两个坑的处理：
 *  - args 走结构化克隆，undefined 不可序列化会直接报 "Value is unserializable"
 *    → 用 null 占位保持参数位置（func 内均按 falsy 处理）；
 *  - 冻结/极慢的后台标签页会让注入长时间挂起 → 先限时执行；超时则静默自动唤醒
 *    （无头激活，不抢屏幕）后重试一次。重试仍超时说明不是休眠问题，报明确指引。
 *    阶梯总时长控制在 ~25s，避免撞穿 MCP 客户端 30s 工具超时。
 *  - 休眠冻结治理共三层：open_tab 创建即挂 debugger（防）→ 注入/CDP 超时自动
 *    唤醒重试（治）→ wake_tab 工具（兜底，agent 显式调用）。
 */
async function execScript(tabId, func, args = [], world = 'ISOLATED') {
  const safeArgs = args.map((a) => (a === undefined ? null : a));
  const inject = () => chrome.scripting.executeScript({ target: { tabId }, func, args: safeArgs, world });

  let results;
  try {
    [results] = await withTimeout(inject(), 8_000, '页面注入');
  } catch (e) {
    if (!/超时/.test(String(e && e.message))) throw e;
    await autoWake(tabId); // 静默唤醒（不抢屏幕）后再试
    try {
      [results] = await withTimeout(inject(), 15_000, '页面注入重试');
    } catch (e2) {
      if (!/超时/.test(String(e2 && e2.message))) throw e2;
      throw new Error(
        '页面注入超时：已自动唤醒重试仍无响应。可手动调用 wake_tab 再试，或改用 open_tab 在后台窗口重新打开页面',
      );
    }
  }
  if (results === undefined) throw new Error('注入脚本失败：页面可能正在跳转或是浏览器内部页（chrome:// 等）');
  return results.result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CDP 透传层（chrome.debugger） ----------
async function ensureAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target(tabId), '1.3', () => {
      if (chrome.runtime.lastError) {
        const m = chrome.runtime.lastError.message || '';
        if (m.includes('Another debugger') || m.includes('already')) {
          attachedTabs.set(tabId, true);
          resolve();
        } else {
          reject(new Error(`attach 失败 (tab ${tabId}): ${m}`));
        }
      } else {
        attachedTabs.set(tabId, true);
        resolve();
      }
    });
  });
}

function sendCdp(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target(tabId), method, params, (result) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(result);
    });
  });
}

/**
 * CDP 命令 + 断连自愈：页面跳转/用户开 DevTools 会导致 debugger 意外 detach，
 * 表现为 "Detached while handling command."。这里识别后清状态、重新 attach 并
 * 重试一次，避免把瞬时抖动当失败抛给上层。
 */
async function sendCdpWithRetry(tabId, method, params) {
  try {
    return await sendCdp(tabId, method, params);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (!/[Dd]etach/.test(msg)) throw e;
    void extLog('warn', 'CDP 会话已失效，自动重连并重试', { tabId, method, error: msg });
    attachedTabs.delete(tabId);
    await ensureAttached(tabId);
    return sendCdp(tabId, method, params);
  }
}

async function detachTab(tabId) {
  for (const key of [...subscribedEvents]) {
    if (key.startsWith(`${tabId}:`)) subscribedEvents.delete(key);
  }
  if (!attachedTabs.has(tabId)) return;
  await new Promise((resolve) => {
    chrome.debugger.detach(target(tabId), () => { void chrome.runtime.lastError; resolve(); });
  });
  attachedTabs.delete(tabId);
}

// ---------- 原生 API 层：导航 ----------
function waitForTabLoad(tabId, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpdated); resolve(false); }, timeoutMs);
    const onUpdated = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve(true);
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function navigateTab(msg) {
  const { tabId, url, waitUntil, force } = msg;
  const existing = await chrome.tabs.get(tabId).catch(() => null);
  if (!existing) throw new Error(`标签页不存在: ${tabId}`);
  // 守卫：用户正在浏览的标签页（非后台窗口的 active tab）直接导航会把页面
  // 在用户眼前换掉。默认拒绝并引导改用 open_tab；force=true 显式放行。
  const agentWid = await getAgentWindowId();
  if (force !== true && existing.windowId !== agentWid && existing.active) {
    throw new Error(
      `标签页 ${tabId} 是用户正在浏览的标签页，静默策略默认拒绝导航。请改用 open_tab 在后台窗口打开新页面；确需导航该标签页时传 force=true`,
    );
  }
  await chrome.tabs.update(tabId, { url });
  const loaded = await waitForTabLoad(tabId, 30_000);
  // networkIdle 无法用原生 API 精确判定，用"加载完成后再静置"近似。
  if (waitUntil === 'networkIdle0' || waitUntil === 'networkIdle2') await sleep(800);
  const tab = await chrome.tabs.get(tabId).catch(() => existing);
  return {
    tabId,
    url: tab.url,
    title: tab.title,
    loaded,
    waitUntil: waitUntil || 'load',
    note: !loaded ? '等待加载超时（30s），页面可能仍在加载' : undefined,
  };
}

// ---------- 后台专属窗口（agent 静默操作区） ----------
const AGENT_WINDOW_KEY = 'agentWindowId';

/** 读取后台窗口 id；窗口已关闭则清理持久化记录并返回 null。 */
async function getAgentWindowId() {
  let stored;
  try { stored = await chrome.storage.local.get([AGENT_WINDOW_KEY]); } catch (e) { return null; }
  const wid = stored && stored[AGENT_WINDOW_KEY];
  if (wid == null) return null;
  const w = await chrome.windows.get(wid).catch(() => null);
  if (w) return wid;
  try { await chrome.storage.local.remove(AGENT_WINDOW_KEY); } catch (e) { /* ignore */ }
  return null;
}

/**
 * 确保后台专属窗口存在（不存在则创建）。
 * Chromium/Edge 要求新窗口 bounds 至少 50% 在可视屏幕内，直接建到屏幕外会被
 * 拒绝（"Bounds must be at least 50% within visible screen space"），因此先在
 * 屏幕内创建（focused:false 不抢焦点，只叠在其他窗口后面），再尝试移出屏幕。
 * 若移动被拒/被系统拉回可视区也无妨：窗口不抢焦点，静默能力不受影响。
 */
async function ensureAgentWindow() {
  const existing = await getAgentWindowId();
  if (existing != null) return existing;
  let w;
  try {
    w = await chrome.windows.create({
      url: 'about:blank',
      focused: false,
      type: 'normal',
      width: 1280,
      height: 800,
      left: 10000,
      top: 100,
    });
  } catch (e) {
    void extLog('info', '屏幕外创建窗口被拒，改为屏幕内创建后再移出', { error: String(e && e.message) });
    w = await chrome.windows.create({
      url: 'about:blank',
      focused: false,
      type: 'normal',
      width: 1280,
      height: 800,
      left: 200,
      top: 200,
    });
  }
  try {
    await chrome.windows.update(w.id, { left: 10000, top: 100 });
  } catch (e) {
    void extLog('warn', '后台窗口移出屏幕失败，将保持在其他窗口后面', { windowId: w.id, error: String(e && e.message) });
  }
  try { await chrome.storage.local.set({ [AGENT_WINDOW_KEY]: w.id }); } catch (e) { /* ignore */ }
  void extLog('info', '已创建后台专属窗口（agent 静默操作区）', { windowId: w.id, left: w.left, top: w.top });
  return w.id;
}

/** 在后台窗口静默打开新标签页，等加载完成后返回。 */
async function openTab(msg) {
  const wid = await ensureAgentWindow();
  const tab = await chrome.tabs.create({ windowId: wid, url: msg.url, active: false });
  // 创建即挂 debugger：挂着调试器的标签页不会被 Edge 休眠冻结，注入/CDP/
  // 截图在后台窗口稳定可用（黄条只出现在这个用户看不见的窗口里）。
  await ensureAttached(tab.id).catch((e) => {
    void extLog('warn', '后台标签页挂 debugger 失败（不影响打开，但可能被休眠）', { tabId: tab.id, error: String(e && e.message) });
  });
  const loaded = await waitForTabLoad(tab.id, 30_000);
  return {
    tabId: tab.id,
    windowId: wid,
    url: tab.url || msg.url,
    title: tab.title,
    loaded,
    agentWindow: true,
    silent: true,
    note: !loaded ? '等待加载超时（30s），页面可能仍在加载' : undefined,
  };
}

/**
 * 唤醒被 Edge 休眠冻结的标签页（不抢用户屏幕）。
 *
 * 背景：后台窗口在屏幕外（left=10000），Edge 的休眠策略会把它整窗判为不可见，
 * 标签页被冻结后注入/CDP 全部挂起，超时报「标签页可能被 Edge 休眠冻结」。
 * 原自动唤醒被禁用是因为「激活+聚焦」会抢占用户屏幕；这里换一种不打扰的唤醒：
 *
 * 1) 无头激活（关键）：tabs.update({active:true}) 只在后台窗口内部切换标签页，
 *    不聚焦窗口、不动用户正在看的窗口，用户完全无感知；
 * 2) 挂 debugger：被调试的标签页被 Chromium 排除在休眠冻结之外（open_tab 创建
 *    时就是这么保活的），补挂上之后从根上阻止再次冻结；
 * 3) 短暂预热 + 复位：给渲染进程 ~1.2s 解冻时间，再切回原来的 active 标签页，
 *    不留痕迹。
 *
 * 返回 attached=true/false 说明 debugger 是否挂上；没挂上时标签页仍可能再次
 * 休眠，调用方（agent）可在失败后重试。
 */
async function wakeTab(msg) {
  const { tabId } = msg;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`标签页不存在: ${tabId}`);
  const t0 = Date.now();
  const prevActive = tab.active;
  // 原本激活的兄弟标签页：复位时切回它（tabs.update({active:false}) 是 no-op，切不回去）
  let prevActiveTabId = null;
  if (!tab.active) {
    const siblings = await chrome.tabs.query({ windowId: tab.windowId, active: true }).catch(() => []);
    prevActiveTabId = siblings.length ? siblings[0].id : null;
  }

  // 1) 后台窗口内激活（无头：不聚焦窗口，用户屏幕无变化）
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});

  // 2) 补挂 debugger（防再次冻结；挂着调试器的标签页不参与休眠）
  let attached = attachedTabs.has(tabId);
  if (!attached) {
    try {
      await ensureAttached(tabId);
      attached = true;
    } catch (e) {
      void extLog('warn', '唤醒时挂 debugger 失败，标签页可能再次休眠', { tabId, error: String(e && e.message) });
    }
  }

  // 3) 预热等待渲染进程解冻，然后把 active 状态复位（原本就激活的无需复位）。
  //    tabs.update({active:false}) 对已被激活的标签页是 no-op（Chromium 一个窗口
  //    必有一个 active），所以记录原 active 标签再切回去，保证窗口状态不变。
  await sleep(1_200);
  if (!prevActive && prevActiveTabId != null && prevActiveTabId !== tabId) {
    await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
  }

  void extLog('info', '标签页已唤醒（无头激活 + 防冻结）', { tabId, ms: Date.now() - t0, attached });
  return { tabId, woken: true, attached, silent: true };
}

/** 把后台窗口的标签页移回用户可见窗口并激活（用户明确要求查看结果时）。 */
async function bringTabToFront(msg) {
  const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
  if (!tab) throw new Error(`标签页不存在: ${msg.tabId}`);
  const agentWid = await getAgentWindowId();
  // 目标窗口：优先当前聚焦的非后台窗口，其次任一非后台普通窗口，都没有则新开。
  const all = await chrome.windows.getAll();
  const normals = all.filter((w) => w.type === 'normal' && w.id !== agentWid);
  const target = normals.find((w) => w.focused) || normals[0];
  if (target && tab.windowId !== target.id) {
    await chrome.tabs.move(msg.tabId, { windowId: target.id, index: -1 });
  } else if (!target) {
    await chrome.windows.create({ tabId: msg.tabId, focused: true });
  }
  // 先摘掉调试器（避免黄条跟着标签页进入用户视野），再激活标签页和窗口。
  await detachTab(msg.tabId).catch(() => {});
  await chrome.tabs.update(msg.tabId, { active: true }).catch(() => {});
  if (target) await chrome.windows.update(target.id, { focused: true }).catch(() => {});
  return { tabId: msg.tabId, windowId: target ? target.id : tab.windowId, visible: true };
}

// ---------- 截图（默认 CDP 静默；focus=true 走原生可视区激活路径） ----------
async function captureVisible(windowId, format, quality) {
  const opts = { format: format || 'png' };
  if (format === 'jpeg' && quality != null) opts.quality = quality;
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, opts);
  return dataUrl.slice(dataUrl.indexOf(',') + 1); // 去 data: 前缀，返回纯 base64
}

async function screenshotTab(msg) {
  const { tabId, format, quality, fullPage, focus } = msg;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`标签页不存在: ${tabId}`);
  const inAgentWindow = tab.windowId === await getAgentWindowId();
  // 后台窗口永远静默：聚焦屏幕外的窗口只会抢系统焦点，没有可视意义。
  const nativeMode = focus === true && !inAgentWindow;
  if (focus === true && inAgentWindow) {
    void extLog('warn', '后台窗口标签页请求 focus 截图，已忽略并按静默模式截取', { tabId });
  }

  if (!nativeMode) {
    // 默认静默：CDP 截图。对未激活/后台标签页同样可用，不激活标签页、
    // 不聚焦窗口；captureBeyondViewport 一次取整页，失败降级为视口截图。
    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const base = { format: format || 'png' };
    if (format === 'jpeg' && quality != null) base.quality = quality;
    await ensureAttached(tabId);
    try {
      const r = await sendCdpWithRetry(tabId, 'Page.captureScreenshot', fullPage ? { ...base, captureBeyondViewport: true } : base);
      return { data: r.data, mime, mode: fullPage ? 'cdp-fullpage' : 'cdp-silent' };
    } catch (e) {
      if (!fullPage) throw e;
      void extLog('warn', '整页 CDP 截图失败，降级为视口截图', { tabId, error: String(e && e.message) });
      const r2 = await sendCdpWithRetry(tabId, 'Page.captureScreenshot', base);
      return { data: r2.data, mime, mode: 'cdp-viewport-fallback' };
    }
  }

  // focus 模式（用户窗口）：激活标签页 + 聚焦窗口后截真实可视区（打扰动作，仅显式触发）。
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    await sleep(120);
  }
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});

  if (!fullPage) {
    const b64 = await captureVisible(tab.windowId, format, quality);
    return { data: b64, mime: format === 'jpeg' ? 'image/jpeg' : 'image/png', mode: 'native-visible' };
  }

  // 整页截图：滚动分段截取后在 offscreen 里用 canvas 拼接。
  const m = await execScript(tabId, () => ({
    sw: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
    sh: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
    iw: window.innerWidth, ih: window.innerHeight,
    sx: window.scrollX, sy: window.scrollY,
  }));
  if (!m || !m.ih || !m.sh) throw new Error('读取页面尺寸失败');
  const steps = Math.min(Math.ceil(m.sh / m.ih), 15); // 上限 15 屏，防超长页卡死
  const images = [];
  for (let i = 0; i < steps; i++) {
    await execScript(tabId, (y) => { window.scrollTo(0, y); }, [i * m.ih]);
    await sleep(200); // 等滚动/渲染
    images.push(await captureVisible(tab.windowId, format, quality));
  }
  await execScript(tabId, (x, y) => { window.scrollTo(x, y); }, [m.sx, m.sy]).catch(() => {});
  const stitched = await chrome.runtime.sendMessage({ dir: 'stitch', images }).catch(() => null);
  if (!stitched || !stitched.data) {
    // 拼接失败兜底：返回第一屏
    void extLog('warn', '整页截图拼接失败，回退为首屏', { tabId, steps });
    return { data: images[0], mime: format === 'jpeg' ? 'image/jpeg' : 'image/png', mode: 'native-first-screen' };
  }
  return { data: stitched.data, mime: 'image/png', mode: 'native-fullpage-stitch', screens: steps };
}

// ---------- 原生 API 层：页面内容 / 元素扫描 / 执行 JS ----------
async function pageContent(msg) {
  const { tabId, format, selector } = msg;
  const result = await execScript(tabId, (fmt, sel) => {
    const el = sel ? document.querySelector(sel) : document.documentElement;
    if (!el) return null;
    return fmt === 'html' ? el.outerHTML : el.innerText;
  }, [format || 'text', selector]);
  if (result === null) throw new Error(`未找到元素: ${selector}`);
  return result ?? '';
}

async function interactiveElements(msg) {
  return (await execScript(msg.tabId, () => {
    const sel = 'a[href], button, input, select, textarea, [role="button"], [onclick]';
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none') return false;
      return true;
    };
    const path = (el) => {
      if (el.id) return '#' + el.id;
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 4) {
        let part = cur.tagName.toLowerCase();
        if (cur.className && typeof cur.className === 'string') {
          part += '.' + cur.className.trim().split(/\s+/).slice(0, 2).join('.');
        }
        parts.unshift(part);
        cur = cur.parentElement;
      }
      return parts.join(' > ');
    };
    return [...document.querySelectorAll(sel)]
      .filter(visible)
      .slice(0, 200)
      .map((el) => ({
        selector: path(el),
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 80),
        name: el.getAttribute('name') || undefined,
        placeholder: el.getAttribute('placeholder') || undefined,
        href: el.getAttribute('href') || undefined,
      }));
  })) || [];
}

/**
 * 在页面主世界（MAIN）eval 表达式。
 *
 * 两个坑：
 *  - 受目标页面 CSP 限制（严格站点会拒绝 eval，返回明确错误）；
 *  - 本机 Edge 的 executeScript 不等待返回的 Promise（任何 async 表达式都会挂起）
 *    → 注入的 runner 同步返回，结果经 window.postMessage 跨世界送给隔离世界
 *      转发器，再 chrome.runtime.sendMessage 回到 background 配对（与 console
 *      钩子同一套回传机制）。
 */
/** 等待回传的 eval：evalId -> { timer, resolve }。 */
const pendingEvals = new Map();

/** 隔离世界转发器：把主世界 postMessage 的 eval 结果送回 background。 */
function evalForwarder() {
  if (window.__livehitchEvalFwd) return;
  window.__livehitchEvalFwd = true;
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.__livehitchEval) return;
    try {
      chrome.runtime.sendMessage({ dir: 'eval_result', id: e.data.id, payload: e.data.payload }).catch(() => {});
    } catch (err) { /* worker 未就绪 */ }
  });
}

/** 主世界 runner：eval 并把结果 postMessage 出去（必须同步返回，不能返回 Promise）。 */
function evalRunner(evalId, src, awaitP) {
  const send = (payload) => {
    try { window.postMessage({ __livehitchEval: true, id: evalId, payload }, '*'); } catch (e) { /* 页面环境异常 */ }
  };
  const serialize = (x) => {
    try {
      return { json: JSON.parse(JSON.stringify(x === undefined ? null : x)) };
    } catch (e) {
      return { str: String(x) };
    }
  };
  try {
    let v;
    v = eval(src);
    if (awaitP && v && typeof v.then === 'function') {
      v.then(
        (r) => send({ ok: true, ...serialize(r) }),
        (err) => send({ ok: false, error: String(err && err.message ? err.message : err) }),
      );
    } else {
      send({ ok: true, ...serialize(v) });
    }
  } catch (e) {
    send({ ok: false, error: String(e && e.message ? e.message : e) });
  }
  return 'pending';
}

async function evalScript(msg) {
  const { tabId, expression, awaitPromise } = msg;
  const evalId = `e${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  const payload = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingEvals.delete(evalId);
      reject(new Error('eval 结果回传超时（60s）：页面可能已跳转或被休眠冻结'));
    }, 60_000);
    pendingEvals.set(evalId, { timer, resolve });
    (async () => {
      try {
        // 先装隔离世界转发器（幂等），再注入主世界 runner。
        await execScript(tabId, evalForwarder);
        await execScript(tabId, evalRunner, [evalId, expression, awaitPromise !== false], 'MAIN');
      } catch (e) {
        clearTimeout(timer);
        pendingEvals.delete(evalId);
        reject(e);
      }
    })();
  });
  if (!payload) return { isError: true, error: '表达式无返回' };
  if (!payload.ok) return { isError: true, error: payload.error };
  return { isError: false, result: payload.json !== undefined ? payload.json : payload.str };
}

// ---------- 原生 API 层：点击 / 填充 / 按键 ----------
async function clickNative(msg) {
  const { tabId, selector, button, clickCount } = msg;
  const r = await execScript(tabId, (sel, btn, count) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const btnCode = { left: 0, middle: 1, right: 2 }[btn] || 0;
    const base = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: btnCode };
    for (let i = 0; i < count; i++) {
      if (btn === 'right') {
        el.dispatchEvent(new MouseEvent('contextmenu', base));
        continue;
      }
      try { el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true })); } catch (e) { /* 老页面 */ }
      el.dispatchEvent(new MouseEvent('mousedown', base));
      try { el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true })); } catch (e) { /* 老页面 */ }
      el.dispatchEvent(new MouseEvent('mouseup', base));
      // el.click() 对表单控件/链接触发默认行为；否则派发合成 click。
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', base));
    }
    return { found: true, x: Math.round(cx), y: Math.round(cy) };
  }, [selector, button || 'left', clickCount || 1]);
  if (!r || !r.found) throw new Error(`未找到元素: ${selector}`);
  return { clicked: selector, at: `(${r.x},${r.y})` };
}

async function fillNative(msg) {
  const { tabId, selector, value, pressEnter } = msg;
  const r = await execScript(tabId, (sel, val, enter) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus();
    if (el.isContentEditable) {
      el.textContent = val;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    } else if ('value' in el) {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : (el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      el.value = '';
      if (setter && setter.set) setter.set.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.textContent = val;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    if (enter) {
      const ev = (type) => new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      });
      const notHandled = el.dispatchEvent(ev('keydown'));
      el.dispatchEvent(ev('keypress'));
      el.dispatchEvent(ev('keyup'));
      // 合成键盘事件不触发浏览器默认行为：页面没接管 Enter 时，手动补一次表单提交。
      const form = el.form || (el.closest ? el.closest('form') : null);
      if (form && notHandled && form.requestSubmit) {
        try { form.requestSubmit(); } catch (e) { /* 校验不通过等 */ }
      }
    }
    return { found: true };
  }, [selector, value, !!pressEnter]);
  if (!r || !r.found) throw new Error(`未找到元素: ${selector}`);
  return { filled: selector, chars: value.length };
}

async function pressNative(msg) {
  const { tabId, keys } = msg;
  const r = await execScript(tabId, (combo) => {
    const parts = combo.split('+').map((s) => s.trim());
    const codeMap = {
      enter: { code: 'Enter', keyCode: 13, key: 'Enter' },
      tab: { code: 'Tab', keyCode: 9, key: 'Tab' },
      escape: { code: 'Escape', keyCode: 27, key: 'Escape' },
      backspace: { code: 'Backspace', keyCode: 8, key: 'Backspace' },
      delete: { code: 'Delete', keyCode: 46, key: 'Delete' },
      space: { code: 'Space', keyCode: 32, key: ' ' },
      arrowup: { code: 'ArrowUp', keyCode: 38, key: 'ArrowUp' },
      arrowdown: { code: 'ArrowDown', keyCode: 40, key: 'ArrowDown' },
      arrowleft: { code: 'ArrowLeft', keyCode: 37, key: 'ArrowLeft' },
      arrowright: { code: 'ArrowRight', keyCode: 39, key: 'ArrowRight' },
    };
    const lower = parts.map((p) => p.toLowerCase());
    const mods = {
      ctrl: lower.includes('control') || lower.includes('ctrl'),
      shift: lower.includes('shift'),
      alt: lower.includes('alt'),
      meta: lower.includes('meta') || lower.includes('cmd') || lower.includes('command'),
    };
    const mainName = parts[parts.length - 1];
    const mapped = codeMap[mainName.toLowerCase()]
      || { code: `Key${mainName.toUpperCase()}`, keyCode: mainName.toUpperCase().charCodeAt(0), key: mainName };
    const el = document.activeElement || document.body;
    const mk = (type) => new KeyboardEvent(type, {
      key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, which: mapped.keyCode,
      bubbles: true, cancelable: true, ...mods,
    });
    const notHandled = el.dispatchEvent(mk('keydown'));
    el.dispatchEvent(mk('keypress'));
    el.dispatchEvent(mk('keyup'));
    return { target: el.tagName + (el.id ? '#' + el.id : ''), handledByPage: !notHandled };
  }, [keys]);
  // 合成按键不触发浏览器默认行为（无法真实输入文字/触发快捷键），
  // 需要真实输入时优先用 fill_input。
  return { pressed: keys, target: r && r.target, note: '合成键盘事件：仅触发页面监听器，不产生真实文字输入' };
}

// ---------- 原生 API 层：console 捕获 ----------
/** 主世界钩子：包装 console 方法 + 捕获全局错误，经 postMessage 跨世界送到隔离世界。 */
function consoleHookMain() {
  if (window.__livehitchConsoleHooked) return;
  window.__livehitchConsoleHooked = true;
  const send = (level, args) => {
    try {
      window.postMessage({
        __livehitchConsole: true,
        entry: {
          level,
          ts: Date.now(),
          args: args.slice(0, 5).map((a) => {
            if (typeof a === 'string') return a;
            try { return JSON.stringify(a); } catch (e) { return String(a); }
          }),
        },
      }, '*');
    } catch (e) { /* 页面环境异常时静默 */ }
  };
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[m] ? console[m].bind(console) : null;
    console[m] = (...a) => { send(m, a); if (orig) orig(...a); };
  }
  window.addEventListener('error', (e) => {
    send('error', [e.message + (e.filename ? ` (${e.filename}:${e.lineno})` : '')]);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    send('error', ['Uncaught (in promise) ' + (r && r.message ? r.message : String(r))]);
  });
}

/** 隔离世界转发器：接收主世界 postMessage，回传 background。 */
function consoleForwarder() {
  if (window.__livehitchConsoleFwd) return;
  window.__livehitchConsoleFwd = true;
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.__livehitchConsole) return;
    try { chrome.runtime.sendMessage({ dir: 'console_log', entry: e.data.entry }).catch(() => {}); } catch (err) { /* ignore */ }
  });
}

async function injectConsoleHook(tabId) {
  // 隔离世界转发器 + 主世界钩子各注入一次（函数内自带幂等守卫）。
  await chrome.scripting.executeScript({ target: { tabId }, func: consoleForwarder });
  await chrome.scripting.executeScript({ target: { tabId }, func: consoleHookMain, world: 'MAIN' });
}

async function consoleOn(msg) {
  consoleCaptures.add(msg.tabId);
  await injectConsoleHook(msg.tabId);
  return { capturing: true, tabId: msg.tabId };
}

function consoleOff(msg) {
  consoleCaptures.delete(msg.tabId);
  return { capturing: false, tabId: msg.tabId };
}

// ---------- 原生 API 层：网络捕获（chrome.webRequest） ----------
/** 只保留关键响应头，避免记录膨胀。 */
function pickHeaders(headers) {
  if (!Array.isArray(headers)) return undefined;
  const keep = ['content-type', 'content-length', 'location'];
  const picked = {};
  for (const h of headers) {
    const n = (h.name || '').toLowerCase();
    if (keep.includes(n)) picked[n] = h.value;
  }
  return picked;
}

async function netcapOn(msg) {
  const { tabId } = msg;
  if (netCaptures.has(tabId)) return { capturing: true, tabId, already: true };
  const store = new Map(); // requestId -> record
  const failed = [];
  const filter = { urls: ['<all_urls>'], tabId };
  const onBefore = (detail) => {
    store.set(detail.requestId, {
      requestId: detail.requestId,
      url: detail.url,
      method: detail.method,
      resourceType: detail.type,
      startTs: detail.timeStamp,
    });
  };
  const onCompleted = (detail) => {
    const r = store.get(detail.requestId);
    if (r) {
      r.status = detail.statusCode;
      r.fromCache = detail.fromCache || undefined;
      r.responseHeaders = pickHeaders(detail.responseHeaders);
      r.durationMs = Math.round((detail.timeStamp - r.startTs) * 1000) / 1000;
    }
  };
  const onError = (detail) => {
    store.delete(detail.requestId);
    failed.push({ requestId: detail.requestId, url: detail.url, error: detail.error });
  };
  chrome.webRequest.onBeforeRequest.addListener(onBefore, filter);
  chrome.webRequest.onCompleted.addListener(onCompleted, filter);
  chrome.webRequest.onErrorOccurred.addListener(onError, filter);
  netCaptures.set(tabId, { store, failed, listeners: { onBefore, onCompleted, onError } });
  return { capturing: true, tabId, note: '原生 webRequest 捕获：不含响应体（如需响应体用 cdp_command 的 Network domain）' };
}

function netcapOff(msg) {
  const { tabId } = msg;
  const cap = netCaptures.get(tabId);
  if (!cap) return { requests: [], failed: [] };
  netCaptures.delete(tabId);
  chrome.webRequest.onBeforeRequest.removeListener(cap.listeners.onBefore);
  chrome.webRequest.onCompleted.removeListener(cap.listeners.onCompleted);
  chrome.webRequest.onErrorOccurred.removeListener(cap.listeners.onError);
  const requests = [...cap.store.values()].map((r) => {
    const { startTs, ...rest } = r;
    return rest;
  });
  return { requests, failed: cap.failed };
}

// ---------- 原生 API 层：性能指标 ----------
async function perfMetrics(msg) {
  return (await execScript(msg.tabId, () => {
    const nav = performance.getEntriesByType('navigation')[0];
    const paint = performance.getEntriesByType('paint');
    const resources = performance.getEntriesByType('resource');
    const navTiming = nav ? {
      domContentLoadedEventEnd: nav.domContentLoadedEventEnd,
      loadEventEnd: nav.loadEventEnd,
      domComplete: nav.domComplete,
      responseEnd: nav.responseEnd,
      transferSize: nav.transferSize,
      duration: nav.duration,
    } : null;
    return {
      navigationTiming: navTiming,
      paint: paint.map((p) => ({ name: p.name, startTime: p.startTime })),
      resources: {
        count: resources.length,
        totalTransferSize: resources.reduce((s, r) => s + (r.transferSize || 0), 0),
      },
      memory: performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
      } : null,
      timeOrigin: performance.timeOrigin,
    };
  })) || {};
}

// ---------- cookie ----------
function parseCookieUrl(input) {
  if (/^https?:\/\//i.test(input)) return { url: input };
  return { domain: input };
}

function okResponse(id, result) { sendToWs({ id, ok: true, result }); }
function errResponse(id, error, code) { sendToWs({ id, ok: false, error, code }); }

// ---------- 请求分发（来自 offscreen/WS） ----------
/** 请求级别的日志上下文（含操作方 IP——hub 转发时盖的 operator 标记）。 */
function requestContext(msg) {
  const ctx = { type: msg.type, tabId: msg.tabId };
  if (msg.operator && msg.operator.ip) ctx.ip = msg.operator.ip;
  if (msg.method) ctx.method = msg.method;
  if (msg.selector) ctx.selector = msg.selector;
  if (msg.expression) ctx.expression = preview(msg.expression);
  if (msg.url) ctx.url = preview(msg.url, 120);
  return ctx;
}

async function dispatch(msg) {
  switch (msg.type) {
    case 'ping':
      return { pong: true, connected: true };
    case 'list_tabs': {
      const agentWid = await getAgentWindowId();
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((t) => t.url && !t.url.startsWith('chrome://') && !t.url.startsWith('edge://'))
        .map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          url: t.url,
          title: t.title,
          active: t.active,
          favIconUrl: t.favIconUrl,
          agentWindow: t.windowId === agentWid || undefined,
        }));
    }
    case 'close_tabs':
      await chrome.tabs.remove(msg.tabIds);
      return { closed: msg.tabIds.length };
    case 'ensure_agent_window': {
      const wid = await ensureAgentWindow();
      return { windowId: wid };
    }
    case 'open_tab':
      return openTab(msg);
    case 'wake_tab':
      return wakeTab(msg);
    case 'bring_tab_to_front':
      return bringTabToFront(msg);

    // ---- 原生 API 层 ----
    case 'navigate_tab':
      return navigateTab(msg);
    case 'screenshot_tab':
      return screenshotTab(msg);
    case 'page_content':
      return pageContent(msg);
    case 'interactive_elements':
      return interactiveElements(msg);
    case 'eval_script':
      return evalScript(msg);
    case 'click_native':
      return clickNative(msg);
    case 'fill_native':
      return fillNative(msg);
    case 'press_native':
      return pressNative(msg);
    case 'console_on':
      return consoleOn(msg);
    case 'console_off':
      return consoleOff(msg);
    case 'netcap_on':
      return netcapOn(msg);
    case 'netcap_off':
      return netcapOff(msg);
    case 'perf_metrics':
      return perfMetrics(msg);
    case 'reload_extension': {
      // 管理页「重载扩展」：部署新版扩展后无需去扩展管理页手动点。
      void extLog('info', '收到重载指令，扩展即将重启（chrome.runtime.reload）');
      setTimeout(() => { try { chrome.runtime.reload(); } catch (e) { /* ignore */ } }, 200);
      return { reloading: true };
    }

    // ---- CDP 透传层 ----
    case 'cdp_command': {
      const { tabId, method, params } = msg;
      const run = async () => {
        await ensureAttached(tabId);
        return sendCdpWithRetry(tabId, method, params || {});
      };
      // 慢/冻结标签页上 attach/sendCommand 会长时间挂起：限时执行；超时则静默
      // 自动唤醒（无头激活，不抢屏幕）后重试一次；仍超时报明确指引。
      try {
        return await withTimeout(run(), 10_000, 'CDP 命令');
      } catch (e) {
        if (!/超时/.test(String(e && e.message))) throw e;
        await autoWake(tabId);
        try {
          return await withTimeout(run(), 15_000, 'CDP 命令重试');
        } catch (e2) {
          if (!/超时/.test(String(e2 && e2.message))) throw e2;
          throw new Error('CDP 命令超时：已自动唤醒重试仍无响应。可手动调用 wake_tab 再试，或改用 open_tab 在后台窗口重新打开页面');
        }
      }
    }
    case 'cdp_subscribe': {
      const { tabId, method } = msg;
      await ensureAttached(tabId);
      subscribedEvents.add(`${tabId}:${method}`);
      return { subscribed: true };
    }
    case 'cdp_unsubscribe':
      subscribedEvents.delete(`${msg.tabId}:${msg.method}`);
      return { unsubscribed: true };
    case 'cdp_detach':
      await detachTab(msg.tabId);
      return { detached: true };

    // ---- cookie ----
    case 'get_cookies':
      return chrome.cookies.getAll(parseCookieUrl(msg.url));
    case 'set_cookie': {
      const c = msg.cookie;
      await chrome.cookies.set({
        url: c.url, name: c.name, value: c.value, domain: c.domain, path: c.path,
        secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: c.expirationDate,
      });
      return { set: true };
    }
    case 'clear_cookies': {
      const cookies = await chrome.cookies.getAll(parseCookieUrl(msg.url));
      for (const c of cookies) {
        const scheme = c.secure ? 'https' : 'http';
        const url = `${scheme}://${c.domain.replace(/^\./, '')}${c.path}`;
        await chrome.cookies.remove({ url, name: c.name, storeId: c.storeId });
      }
      return { removed: cookies.length };
    }
    default:
      throw new Error(`未知请求类型: ${msg.type}`);
  }
}

async function handleRequest(msg) {
  const { id, type } = msg;
  if (type === 'ping') {
    okResponse(id, { pong: true, connected: true });
    return;
  }
  const t0 = Date.now();
  try {
    const result = await dispatch(msg);
    okResponse(id, result);
    // 成功记 debug（默认过滤级别下不刷屏；管理页切到 debug+ 可见完整调用轨迹）。
    void extLog('debug', '请求完成', { ...requestContext(msg), ms: Date.now() - t0 });
  } catch (e) {
    const error = e && e.message ? e.message : String(e);
    errResponse(id, error, 'EXT_ERROR');
    // 失败必记 warn，且带完整上下文——这是排查"哪个 tab 的哪个操作失败"的关键。
    void extLog('warn', '请求失败', { ...requestContext(msg), ms: Date.now() - t0, error });
  }
}

// ---------- 接收 offscreen 转来的 WS 消息 / console 日志回传 ----------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return false;
  if (message.dir === 'from_ws') {
    // 来自 WS server 的消息（请求或事件）。
    const msg = message.msg;
    if (msg && typeof msg.id === 'number' && msg.type) {
      handleRequest(msg);
    }
    return false;
  }
  // eval 结果回传（主世界 runner -> 隔离世界转发器 -> 这里）
  if (message.dir === 'eval_result' && message.id != null) {
    const p = pendingEvals.get(message.id);
    if (p) {
      clearTimeout(p.timer);
      pendingEvals.delete(message.id);
      p.resolve(message.payload);
    }
    return false;
  }
  // console 钩子上报（来自注入的内容脚本）：只转发已开启捕获的 tab。
  if (message.dir === 'console_log' && sender.tab && consoleCaptures.has(sender.tab.id)) {
    sendToWs({ type: 'console_event', tabId: sender.tab.id, entries: [message.entry] });
    return false;
  }
  // popup 消息
  if (message.type === 'get_status') {
    (async () => {
      const st = await chrome.runtime.sendMessage({ dir: 'status' }).catch(() => null);
      const logs = await mergedLogs().catch(() => []);
      sendResponse({
        offscreenAlive: !!st,
        connected: !!(st && st.connected),
        wsPort,
        wsHost,
        lastError: st && st.lastError,
        attachedTabs: [...attachedTabs.keys()],
        subscribedCount: subscribedEvents.size,
        logs,
      });
    })();
    return true;
  }
  if (message.type === 'clear_logs') {
    bgLogBuffer = [];
    (async () => {
      try {
        await chrome.storage.local.set({ [BG_LOG_KEY]: [], extLogsOff: [] });
        await chrome.runtime.sendMessage({ dir: 'clear_logs' }).catch(() => {});
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    })();
    return true;
  }
  if (message.type === 'reconnect' || message.type === 'update_port') {
    (async () => {
      try {
        if (message.type === 'update_port') {
          if (message.port) wsPort = message.port;
          if (message.host) wsHost = message.host;
          await chrome.storage.local.set({ wsPort, wsHost });
          await extLog('info', `更新服务器地址 ws://${wsHost}:${wsPort}`);
        }
        // 关键：重连前先保证 offscreen 存在，否则消息发进黑洞 → "重连无效"
        await ensureOffscreen();
        const r = await chrome.runtime.sendMessage({ dir: 'reconnect', host: wsHost, port: wsPort })
          .catch(() => ({ ok: false, error: 'offscreen 无响应，请稍后重试或在浏览器的扩展管理页重载扩展' }));
        sendResponse(r || { ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    })();
    return true;
  }
  return false;
});

// ---------- CDP 事件桥接 ----------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null) return;
  if (!subscribedEvents.has(`${tabId}:${method}`)) return;
  sendToWs({ type: 'cdp_event', tabId, method, params });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  consoleCaptures.delete(tabId);
  if (netCaptures.has(tabId)) netcapOff({ tabId });
  for (const key of [...subscribedEvents]) {
    if (key.startsWith(`${tabId}:`)) subscribedEvents.delete(key);
  }
});

/** 后台专属窗口关闭（含最后一个标签页被移走导致的自动关闭）→ 清理持久化 id。 */
chrome.windows.onRemoved.addListener((windowId) => {
  void (async () => {
    try {
      const stored = await chrome.storage.local.get([AGENT_WINDOW_KEY]);
      if (stored && stored[AGENT_WINDOW_KEY] === windowId) {
        await chrome.storage.local.remove([AGENT_WINDOW_KEY]);
        void extLog('info', '后台专属窗口已关闭，已清理记录', { windowId });
      }
    } catch (e) { /* ignore */ }
  })();
});

/** 页面跳转后：console 钩子会随页面销毁，捕获中的 tab 需要重新注入。 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete' && consoleCaptures.has(tabId)) {
    void injectConsoleHook(tabId).catch(() => {});
  }
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId;
  if (tabId != null) attachedTabs.delete(tabId);
});

// ---------- 初始化 ----------
function log(...a) { console.log('[livehitch]', ...a); }

/** 验证 offscreen 是否在线并已连接 WS。 */
async function checkOffscreenConnected() {
  try {
    const st = await chrome.runtime.sendMessage({ dir: 'status' });
    return !!(st && st.connected);
  } catch (e) {
    return false;
  }
}

async function init() {
  const stored = await chrome.storage.local.get(['wsPort', 'wsHost', BG_LOG_KEY]);
  wsPort = stored.wsPort || DEFAULT_PORT;
  wsHost = stored.wsHost || DEFAULT_HOST;
  if (Array.isArray(stored[BG_LOG_KEY])) bgLogBuffer = stored[BG_LOG_KEY].slice(-BG_LOG_MAX);
  log('初始化，地址', `${wsHost}:${wsPort}`, '，创建 offscreen...');
  void extLog('info', `background 初始化，目标 ws://${wsHost}:${wsPort}`);
  try {
    await ensureOffscreen();
  } catch (e) {
    log('ensureOffscreen 失败:', e && e.message);
    void extLog('error', `ensureOffscreen 失败: ${e && e.message}`);
  }
  // 给 offscreen.js 一点时间执行并连接。
  await new Promise((r) => setTimeout(r, 1500));
  const ok = await checkOffscreenConnected();
  log('offscreen 状态:', ok ? '已连接 ✓' : '未连接（offscreen 会持续重试）');
}

// worker 启动 / 唤醒都执行。
init().catch((e) => log('init 失败:', e && e.message));

// ---------- offscreen 看门狗（健康度探测，防 offscreen 消失或僵死） ----------
// 背景：Edge/Chromium 会因低内存/系统睡眠/长时间空闲关闭或冻结 offscreen document。
// 只查"存在性"不够——document 活着但僵死（socket 卡在 CONNECTING、重连定时器失效）
// 时，popup 会永远显示"重连中"却一次拨号都没有。因此看门狗分三级处理：
//  1) offscreen 消失 → 重建；
//  2) offscreen 对 status 查询无响应（渲染进程僵死）→ 强制重建；
//  3) offscreen 在、连续多轮未连接、且不是"hub 没监听/IP 被拒" → 重建以强制全新拨号。
// 只有 chrome.alarms 能在 MV3 service worker 被回收后可靠唤醒它（setInterval 会随 worker 一起死）。
const WATCHDOG_ALARM = 'offscreen-watchdog';
chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 }); // 30s，MV3 允许的最小周期
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== WATCHDOG_ALARM) return;
  void ensureOffscreenAlive();
});

/** 连续观察到"活着但未连接"的看门狗轮数（每轮 30s）。 */
let wedgedRounds = 0;
/** 连续多少轮未连接才判定僵死并重建（约 3 分钟；hub 离线场景会被提前清零）。 */
const WEDGED_ROUNDS_TO_REBUILD = 6;

/** 看门狗主逻辑。与 init() 并发安全（ensureOffscreen 幂等）。 */
async function ensureOffscreenAlive() {
  // 1) 不存在 → 重建。
  let exists = false;
  try { exists = await hasOffscreen(); } catch (e) { exists = false; }
  if (!exists) {
    log('看门狗：offscreen 已消失，重建中...');
    void extLog('warn', '看门狗：offscreen 已消失，正在重建');
    try { await ensureOffscreen(); } catch (e) {
      void extLog('error', `看门狗重建 offscreen 失败: ${e && e.message}`);
    }
    wedgedRounds = 0;
    return;
  }
  // 2) 存在 → 探健康度。
  let st = null;
  try { st = await chrome.runtime.sendMessage({ dir: 'status' }); } catch (e) { st = null; }
  if (st && st.connected) { wedgedRounds = 0; return; }
  if (!st) {
    // status 查询无响应：offscreen 渲染进程僵死，强制重建。
    wedgedRounds = 0;
    log('看门狗：offscreen 无响应，强制重建...');
    void extLog('warn', '看门狗：offscreen 无响应，正在强制重建');
    await rebuildOffscreen();
    return;
  }
  // 3) 活着但未连接：hub 没监听（refused）或 IP 被拒（forbidden）时它自己的 3s
  //    重试循环是有效的，重建无益；其余情况（如 socket 卡死）累计轮数判僵死。
  if (st.lastError === 'refused' || st.lastError === 'forbidden') { wedgedRounds = 0; return; }
  wedgedRounds++;
  if (wedgedRounds < WEDGED_ROUNDS_TO_REBUILD) return;
  wedgedRounds = 0;
  log('看门狗：offscreen 长时间未连接且非端口拒绝，重建以强制重连...');
  void extLog('warn', '看门狗：offscreen 长时间未连接（非 hub 离线），重建以强制重连');
  await rebuildOffscreen();
}

/** 关闭并重建 offscreen document（小间隔避免 close/create 竞态）。 */
async function rebuildOffscreen() {
  try { await chrome.offscreen.closeDocument(); } catch (e) { /* 可能本来就不在 */ }
  await sleep(300);
  try { await ensureOffscreen(); } catch (e) {
    void extLog('error', `看门狗重建 offscreen 失败: ${e && e.message}`);
  }
}
