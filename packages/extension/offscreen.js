/**
 * Offscreen document：持久持有 WebSocket 连接。
 *
 * 为什么需要它：MV3 service worker 会在空闲后被回收，其上的 WebSocket
 * 会随之断开。offscreen document 生命周期独立，可持久持有 WS 并可靠重连。
 *
 * 通信模型（与 background service worker 双向）：
 *  - { dir: 'to_ws',   msg }  worker -> offscreen，发给 WS server
 *  - { dir: 'from_ws', msg }  offscreen -> worker，来自 WS server 的消息
 *  - { dir: 'status' }        worker 查询连接状态
 *  - { dir: 'reconnect', host, port } 重连/改地址
 *
 * 运行日志：连接生命周期事件（连接/断开/错误/重连）写入 chrome.storage.local
 * 的 extLogsOff 键（环形上限），popup 的"运行日志"面板读取展示。
 * 支持配置远程 hub 地址（wsHost），配合服务端 IP 白名单实现跨机器连接。
 */
const DEFAULT_PORT = 9223;
const DEFAULT_HOST = '127.0.0.1';
const LOG_KEY = 'extLogsOff';
const LOG_MAX = 120;
/** WebSocket 握手超时：睡眠唤醒后 socket 可能永久停在 CONNECTING，不主动放弃的话
 *  connect() 的早退守卫会让重连循环永久空转（popup 显示"重连中"但实际一次拨号都没有）。 */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** 应用层心跳间隔：向 hub 发 ping 证明链路存活（也是 offscreen 自身的活跃信号）。 */
const HEARTBEAT_INTERVAL_MS = 25_000;
/** 判死阈值：这么久没收到 hub 的任何下行（含 pong）就认为链路已死，主动断开重连。 */
const HEARTBEAT_STALE_MS = 75_000;
/** hub 心跳 ping 的 id 保留空间下限（与 hub.ts 的 nextReqId 起点保持一致）。 */
const HUB_PING_ID_BASE = 10_000_000;
let ws = null;
let host = DEFAULT_HOST;
let port = DEFAULT_PORT;
let reconnectTimer = null;
/** 最近一次连接失败分类：'refused'(端口无监听) | 'connect_failed'(握手失败) | 'closed_<code>' | 'forbidden'(IP 被拒) | 'connect_timeout' | null。 */
let lastError = null;
let lastErrorAt = 0;
/** 最近一次 WS 进入 OPEN 的时刻（看门狗判断"长期未连接"用）。 */
let lastConnectedAt = 0;
/** 最近一次收到 hub 下行消息 / pong 的时刻（应用层心跳判活用）。 */
let lastHubMessageAt = 0;
let lastPongAt = 0;
/** 主动放弃当前 socket（握手超时/心跳判死），onclose 时不再误标为服务端拒绝。 */
let aborting = false;
/**
 * 断线发送缓冲（outbox）。
 *
 * 场景：请求已经从 hub 发到扩展、service worker 正在执行，此时 WS 恰好断开
 * （hub 重启/浏览器休眠），执行结果 send() 时 socket 不是 OPEN，旧实现直接丢弃，
 * 服务端只能干等 30s 超时——用户看到的就是"操作超时/断连"。
 * 现在先入队，重连成功后补发；超过 TTL 的（服务端早已超时）直接丢弃。
 */
const OUTBOX_MAX = 200;
const OUTBOX_TTL_MS = 20_000;
let outbox = [];

function log(...a) { console.log('[offscreen]', ...a); }

/** 运行日志：内存 + chrome.storage.local 持久化（popup 读取）。 */
let logBuffer = [];

async function extLog(level, msg) {
  const entry = { ts: Date.now(), level, msg };
  console.log('[offscreen]', `[${level}]`, msg);
  logBuffer.push(entry);
  if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
  try {
    await chrome.storage.local.set({ [LOG_KEY]: logBuffer });
  } catch (e) { /* storage 满等场景忽略 */ }
}

function sendToWorker(msg) {
  try {
    chrome.runtime.sendMessage({ dir: 'from_ws', msg }).catch(() => {});
  } catch (e) { /* worker 未就绪 */ }
}

function wsUrl() {
  return `ws://${host}:${port}`;
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const url = wsUrl();
  log('尝试连接', url);
  let sock;
  try {
    sock = new WebSocket(url);
  } catch (e) {
    log('WebSocket 构造异常:', e && e.message);
    void extLog('error', `WebSocket 构造异常: ${e && e.message}`);
    scheduleReconnect();
    return;
  }
  ws = sock;

  // 握手超时：卡死在 CONNECTING 的僵尸 socket 会阻塞重连循环，超时后主动放弃，
  // 下一个 3s 周期才可能真正重新拨号。
  const handshakeTimer = setTimeout(() => {
    if (ws === sock && sock.readyState === WebSocket.CONNECTING) {
      void extLog('warn', `连接握手超时（${HANDSHAKE_TIMEOUT_MS / 1000}s 无响应），放弃本次 socket，下轮重试`);
      aborting = true;
      try { sock.close(); } catch (e) { /* ignore */ }
      if (ws === sock) ws = null;
    }
  }, HANDSHAKE_TIMEOUT_MS);

  sock.onopen = () => {
    if (ws !== sock) return;
    clearTimeout(handshakeTimer);
    log('✓ WS 已连接', url);
    void extLog('info', `已连接 ${url}`);
    lastError = null;
    lastConnectedAt = Date.now();
    lastPongAt = Date.now();
    if (reconnectTimer) { clearInterval(reconnectTimer); reconnectTimer = null; }
    try { send({ type: 'ready', userAgent: navigator.userAgent }); } catch (e) {}
    // 补发断线期间积压的响应/事件（例如请求执行到一半时 hub 重启）。
    flushOutbox();
  };

  sock.onmessage = (event) => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    lastHubMessageAt = Date.now();
    // hub 对应用层心跳的应答。
    if (msg.type === 'pong') { lastPongAt = Date.now(); return; }
    // hub 的存活探测 ping（id 在 hub 保留空间）：offscreen 直接应答，不唤醒
    // service worker——SW 被 Edge 回收不应导致链路被 hub 误判死亡而踢掉。
    if (msg.type === 'ping' && typeof msg.id === 'number' && msg.id >= HUB_PING_ID_BASE) {
      send({ id: msg.id, ok: true, result: { pong: true, connected: true, by: 'offscreen' } });
      return;
    }
    sendToWorker(msg);
  };

  sock.onclose = (ev) => {
    clearTimeout(handshakeTimer);
    if (ws === sock) ws = null;
    if (aborting) {
      // 主动放弃的 socket（握手超时/心跳判死）：不套用服务端错误分类。
      aborting = false;
      lastError = 'connect_timeout';
      lastErrorAt = Date.now();
    } else {
      log('WS 断开 code=', ev.code, '，3s 后重连');
      // 分类记录，供 popup 给出可操作提示：
      // 1006 = 典型的"端口无监听/连接被拒"；1000 = 正常关闭；1008 = 被 IP 白名单拒绝；其它 = 握手后异常断开。
      if (ev.code === 1006) lastError = 'refused';
      else if (ev.code === 1008) lastError = 'forbidden';
      else if (ev.code === 1000) lastError = null;
      else lastError = `closed_${ev.code}`;
      lastErrorAt = Date.now();
      void extLog(lastError === 'forbidden' ? 'error' : 'warn',
        lastError === 'forbidden'
          ? `被服务端拒绝（code 1008）：IP 不在白名单。请在 hub 机器的 ~/.livehitch/config.json 添加本机 IP`
          : `连接断开（code=${ev.code}），3s 后重连`);
    }
    scheduleReconnect();
  };

  sock.onerror = () => {
    log('WS 错误');
    // onerror 通常先于 onclose；仅在尚无分类时标记为通用连接失败。
    if (!lastError) { lastError = 'connect_failed'; lastErrorAt = Date.now(); }
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) connect();
  }, 3000);
}

function send(obj) {
  const data = JSON.stringify(obj);
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(data); return true; } catch (e) { /* 落到 outbox */ }
  }
  outbox.push({ data, ts: Date.now() });
  if (outbox.length > OUTBOX_MAX) outbox.splice(0, outbox.length - OUTBOX_MAX);
  return false;
}

/** 重连成功后补发断线期间的消息（过期的丢）。 */
function flushOutbox() {
  if (!ws || ws.readyState !== WebSocket.OPEN || outbox.length === 0) return;
  const now = Date.now();
  const pending = outbox;
  outbox = [];
  let sent = 0;
  for (const item of pending) {
    if (now - item.ts > OUTBOX_TTL_MS) continue;
    try { ws.send(item.data); sent++; } catch (e) { outbox.push(item); }
  }
  if (sent > 0) {
    log(`断线缓冲补发 ${sent} 条`);
    void extLog('info', `断线缓冲补发 ${sent} 条消息`);
  }
}

// ---------- 应用层心跳（链路判活） ----------
// TCP 半开连接（系统睡眠唤醒/网络切换后常见）不会触发 onclose：socket 显示 OPEN
// 实际已死。定期向 hub 发 ping，超过阈值没有任何下行（含 pong）就主动断开走重连。
setInterval(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const lastAlive = Math.max(lastPongAt, lastHubMessageAt, lastConnectedAt);
  if (Date.now() - lastAlive > HEARTBEAT_STALE_MS) {
    void extLog('warn', '心跳超时（长时间无 hub 下行消息），主动断开以触发重连');
    aborting = true;
    try { ws.close(); } catch (e) { /* ignore */ }
    ws = null;
    return;
  }
  send({ type: 'ping', from: 'extension', ts: Date.now() });
}, HEARTBEAT_INTERVAL_MS);

// 系统从睡眠恢复 / 文档被解冻时立即补一次拨号，不等 3s 重连周期。
document.addEventListener('resume', () => { try { connect(); } catch (e) { /* ignore */ } });
document.addEventListener('visibilitychange', () => { try { connect(); } catch (e) { /* ignore */ } });

// 接收 background 的消息。
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.dir !== 'string') return false;
  if (message.dir === 'to_ws') {
    send(message.msg || {});
    sendResponse({ ok: true });
  } else if (message.dir === 'status') {
    sendResponse({
      connected: !!(ws && ws.readyState === WebSocket.OPEN),
      offscreenAlive: true, // 能回这条消息本身就说明 offscreen 进程在运行
      host,
      port,
      lastError,
      lastErrorAt,
      lastConnectedAt,
    });
  } else if (message.dir === 'reconnect') {
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    if (message.host) host = message.host;
    if (message.port) port = message.port;
    void extLog('info', `手动重连 -> ws://${host}:${port}`);
    connect();
    sendResponse({ ok: true });
  } else if (message.dir === 'clear_logs') {
    logBuffer = [];
    chrome.storage.local.set({ [LOG_KEY]: [] }).catch(() => {});
    sendResponse({ ok: true });
  } else if (message.dir === 'stitch') {
    // 整页截图：纵向拼接多张 base64 图片（offscreen 有完整 canvas 能力）。
    stitchImages(message.images || [])
      .then((data) => sendResponse({ data }))
      .catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
    return true; // 异步响应
  } else if (message.dir === 'probe_image_size') {
    probeImageSize(message.data)
      .then((size) => sendResponse(size))
      .catch(() => sendResponse(null));
    return true;
  }
  // 忽略自己发出的 from_ws，避免回环。
  return true;
});

/** 解码一张 base64 图片，返回尺寸。 */
async function probeImageSize(b64) {
  const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

/** 纵向拼接多张 base64 图片为一张 PNG（base64 返回）。 */
async function stitchImages(images) {
  const bitmaps = await Promise.all(images.map(async (b64) => {
    const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
    return createImageBitmap(blob);
  }));
  const width = Math.max(...bitmaps.map((b) => b.width));
  const totalHeight = bitmaps.reduce((s, b) => s + b.height, 0);
  const canvas = new OffscreenCanvas(width, totalHeight);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, totalHeight);
  let y = 0;
  for (const b of bitmaps) {
    ctx.drawImage(b, 0, y);
    y += b.height;
    b.close();
  }
  const outBlob = await canvas.convertToBlob({ type: 'image/png' });
  const buf = new Uint8Array(await outBlob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// 启动：读配置并立即连接。
(async () => {
  log('offscreen.js 启动');
  try {
    const stored = await chrome.storage.local.get(['wsPort', 'wsHost']);
    port = stored.wsPort || DEFAULT_PORT;
    host = stored.wsHost || DEFAULT_HOST;
    log('使用地址', `${host}:${port}`);
    // 恢复历史日志缓冲（popup 面板要展示历史）。
    const prev = await chrome.storage.local.get([LOG_KEY]);
    if (Array.isArray(prev[LOG_KEY])) logBuffer = prev[LOG_KEY].slice(-LOG_MAX);
  } catch (e) {
    log('读取 storage 失败:', e && e.message);
  }
  void extLog('info', `offscreen 启动，目标 ${wsUrl()}`);
  connect();
})();
