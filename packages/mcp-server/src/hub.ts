/**
 * livehitch-hub —— 常驻 daemon。
 *
 * 为什么需要它：MCP stdio 进程会被 MCP 客户端反复 kill/respawn，但它又必须持有
 * WebSocket 端口等扩展连接——这个"短命进程持有长命端口"的矛盾正是所有断连/僵尸
 * 问题的根因。hub 把端口监听剥离到一个独立进程：它脱离任何 stdio 父进程
 * （detached + unref），不受 MCP 客户端 kill 影响，长期稳定。
 *
 * hub 只做五件事：
 *  1. 持有 ws://<listenHost>:<port>，接受扩展连接 + stdio 中继客户端连接；
 *  2. 在 扩展 <-> stdio 客户端 之间路由消息（复用 {relay:true,cid,msg} 协议）；
 *  3. IP 访问控制：本机回环默认放行；其余来源必须在白名单（config.json，热加载）；
 *  4. 内置管理页（同一端口的 HTTP）：看运行日志、管白名单、在线重绑监听地址；
 *  5. 15s 心跳探测扩展连接健康；5 分钟无 stdio 客户端则自动退出（下次自动拉起）。
 *
 * 端口承载两种流量：普通 HTTP（管理页/REST，同样过 IP 白名单）+ WS upgrade。
 * 扩展侧日志（ext_log 事件）会汇入统一日志文件，管理页可直接看到扩展侧上下文。
 *
 * CLI：node hub.js <port> [--host <bind>] [--allow <ip|cidr>]...
 *   --host   覆盖监听地址（默认取 config.json 的 listenHost，缺省 127.0.0.1）
 *   --allow  追加白名单规则（与 config.json 的 allowedIps 取并集）
 */
import * as http from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import type { ExtMessage } from './protocol.js';
import {
  ConfigProvider,
  isAllowedIp,
  normalizeIp,
  isLoopbackIp,
  CONFIG_PATH,
  DEFAULT_CONFIG,
  isValidRule,
} from './access-control.js';
import { Logger, LOG_PATH } from './logger.js';
import { createAdminHandler } from './admin.js';

/** 心跳探测间隔。空闲时主动发 ping，及早发现"假死"连接。 */
/**
 * 扩展身份认领（安全边界，改动前先读）
 *
 * hub 同时接两类连接：扩展（浏览器侧）与中继客户端（stdio 进程）。
 * 二者靠首条消息区分，规则是**不对称**的：
 *   - 中继客户端：首条消息必须带 `relay: true`；
 *   - 扩展：首条消息必须是 `type: 'ready'`（offscreen.js onopen 必发）。
 * 不满足者一律断开，**不得**顺延成扩展身份。
 *
 * 曾经的写法是「非 relay 即扩展」，导致任何向 hub 建 WS 的进程都能冒充扩展、
 * 把真扩展顶掉：一个探测脚本发了 5 条非 relay 消息，扩展被覆盖 5 次后彻底失联，
 * 全部浏览器工具不可用。别把这个口子再放开。
 */
const HEARTBEAT_INTERVAL_MS = 15_000;
/** 单次心跳超时（ping 是轻量请求，给 5s 足够）。 */
const HEARTBEAT_TIMEOUT_MS = 5_000;
/** 心跳连续失败多少次才踢连接。单次失败可能是瞬时抖动，立即踢会造成无谓的重连震荡。 */
const HEARTBEAT_MAX_FAILURES = 2;
/**
 * 空闲退出阈值：**扩展不在线**且连续这么久没有 stdio 客户端连接，daemon 才自动退出。
 *
 * 旧实现只要 5 分钟没有 stdio 客户端就退出——但 hub 上还挂着浏览器扩展这条长连接，
 * hub 一退，扩展立刻被断开、开始每 3 秒撞一个没人监听的端口；下次用户要用浏览器时，
 * 只能等 MCP 进程重新把 hub 拉起来 + 扩展重连，这段窗口里所有工具都报"扩展未连接"。
 * 扩展在线 = hub 有用，绝不退出。
 */
const IDLE_EXIT_MS = Number(process.env.LIVEHITCH_HUB_IDLE_MS ?? 30 * 60_000);
/** 空闲检查间隔（LIVEHITCH_IDLE_CHECK_MS 可覆盖，回归测试用）。 */
const IDLE_CHECK_INTERVAL_MS = Number(process.env.LIVEHITCH_IDLE_CHECK_MS ?? 30_000);
/** 中继客户端（stdio 进程）心跳检查间隔。用 ws 原生 ping/pong 帧，不占应用层。 */
const CLIENT_PING_INTERVAL_MS = 30_000;
/** 客户端 pong 超时：超过则判定为死连接，主动 terminate。防止僵尸进程堆积。 */
const CLIENT_PONG_TIMEOUT_MS = 10_000;

/** main -> client 的中继推送（回包/事件）。 */
interface RelayPush {
  relay: true;
  cid?: number;
  msg: ExtMessage;
}

function log(...a: unknown[]) {
  console.error('[hub]', ...a);
}

const logger = new Logger('hub');
/** 扩展侧日志落地用（role=extension，与 hub 日志同文件）。 */
const extLogger = new Logger('extension');

/** 心跳 ping 的 id 空间下限：与 stdio 客户端的转发 id（1..9_000_000）隔开，
 *  防止两类响应在 pendingExt / routeByRelayId 里碰撞。 */
const HUB_PING_ID_BASE = 10_000_000;
/** 扩展请求用的自增 id（心跳 ping 复用）。
 *  从 10_000_000 起步，避开 stdio client 请求的 id 空间（它们从 1 开始），
 *  防止心跳响应与中继响应在 pendingExt 里碰撞导致中继响应被误吞。 */
let nextReqId = HUB_PING_ID_BASE;
/** 扩展的待响应请求（仅心跳 ping）。 */
const pendingExt = new Map<number, { timer: NodeJS.Timeout; resolve: (v: unknown) => void; reject: (e: Error) => void }>();

/**
 * 中继请求路由表：hub 分配的全局唯一 id -> 发起客户端 + 该客户端的原始 id。
 *
 * 为什么必须路由：每个 stdio 进程的请求 id 都从 1 开始，两个客户端同时发 id=1 时，
 * 旧实现把扩展的响应**广播给所有客户端**，结果 A 的响应用了 B 的 id，B 的 pending
 * 被 A 的结果 resolve（串包/错结果），之后 B 真正想要的响应到达时已无人认领。
 * 现在 hub 把请求改写成唯一 id 再转发，响应按映射还原 id 并只回给发起方。
 */
const routeByRelayId = new Map<number, { cid: number; origId: number; ts: number }>();
/** hub 分配的转发 id（1..RELAY_ID_MAX，避开心跳 ping 的 10_000_000+ 空间）。 */
let nextRelayId = 1;
const RELAY_ID_MAX = 9_000_000;
/** 路由记录 TTL：客户端 30s 超时后记录就没用了，留 10 分钟兜底清理。 */
const ROUTE_TTL_MS = 10 * 60_000;

/** hub 状态。 */
let extensionSocket: WebSocket | null = null;
/** 扩展连接的对端 IP（白名单审计用）。 */
let extensionIp: string | null = null;
/** 已发 ready、被认作扩展的连接数（诊断用：应恒为 0 或 1）。 */
let extensionClaims = 0;
/** 心跳连续失败次数（达到 HEARTBEAT_MAX_FAILURES 才判定连接死亡）。 */
let heartbeatFailures = 0;
/** 中继客户端 cid -> socket / 反查。 */
const cidToSocket = new Map<number, WebSocket>();
const clientCids = new Map<WebSocket, number>();
/** cid -> 客户端 IP（断开/请求转发的日志要带操作方 IP）。 */
const clientIps = new Map<number, string>();
/** 最大并发中继客户端数。超过则拒绝新连接（防止僵尸堆积导致广播风暴）。
 *  每个 MCP 客户端会话一个 stdio 进程，用户同时开多个会话时 8 个不够用；
 *  僵尸连接由 ws ping/pong 心跳清理，这里只做数量上限兜底。 */
const MAX_CLIENTS = 32;
/** 每个中继客户端的心跳定时器，断开时需清理。 */
const clientPingTimers = new Map<WebSocket, NodeJS.Timeout>();
/** 客户端是否在等待 pong。 */
const clientAwaitingPong = new Set<WebSocket>();
let nextCid = 1;

/** 最后一次有 stdio 客户端连入/断开的时间。用于空闲自退。 */
let lastClientActivity = Date.now();
let heartbeatTimer: NodeJS.Timeout | null = null;
let idleCheckTimer: NodeJS.Timeout | null = null;
let heartbeatInFlight = false;

/** hub 启动时间（hub_status 用）。 */
const startedAt = Date.now();
/** 连接审计计数。 */
let acceptedConnections = 0;
let deniedConnections = 0;

/** 配置热加载器（mtime 变化自动重读）。 */
const configProvider = new ConfigProvider();
/** CLI 覆盖项（--host / --allow）。 */
let cliHost: string | undefined;
let cliAllow: string[] = [];

/** 绑定信息（hub_status 展示实际生效值）。 */
let boundPort = 0;
let boundHost: string | null = null;
/** 当前 http server（rebind 时会换实例）。 */
let httpServer: http.Server | null = null;

/** 管理页 HTTP 处理器。 */
const adminHandler = createAdminHandler({
  getStatus: () => hubStatusPayload(),
  rebind: rebindHost,
  reloadExtension: async () => {
    // 经 hub->扩展 直连通道发重载指令（复用心跳的 pendingExt 配对机制）。
    try {
      const r = await sendToExtensionRequest('reload_extension', {}, 5_000);
      return { ok: true, result: r as unknown as Record<string, unknown> };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
});

/** 取生效配置：CLI --allow 与文件白名单取并集；host 以 CLI 为准。 */
function effectiveConfig() {
  const { config, warnings } = configProvider.get();
  for (const w of warnings) log(w);
  for (const w of warnings) logger.warn(w.startsWith('config.json 已重新加载') ? 'config_reloaded' : 'config_warning', { detail: w });
  const allowedIps = [...new Set([...config.allowedIps, ...cliAllow])];
  const listenHost = cliHost ?? config.listenHost;
  return { listenHost, allowedIps, warnings };
}

/** 新连接触发的 IP 白名单校验（HTTP 与 WS upgrade 共用）。 */
function guardIp(ipRaw: string | undefined, proto: 'http' | 'ws'): boolean {
  const rawIp = ipRaw ?? 'unknown';
  const ip = normalizeIp(rawIp);
  // 每个新连接触发一次配置热加载检测（stat mtime，开销可忽略）。
  const { listenHost, allowedIps } = effectiveConfig();
  if (proto === 'ws' && listenHost !== boundHost) {
    logger.warn('listen_host_changed_rebind_needed', { bound: boundHost, newHost: listenHost, note: '可在管理页点「重绑生效」或 POST /api/hub/rebind，无需重启进程' });
  }
  if (!isAllowedIp(ip, allowedIps)) {
    deniedConnections++;
    log(`连接被拒绝：IP ${ip} 不在白名单（${proto}）`);
    logger.warn('connection_denied', { ip, allowedIps, proto });
    return false;
  }
  return true;
}

function runHeartbeat() {
  heartbeatTimer = setInterval(() => void (async () => {
    if (heartbeatInFlight) return;
    if (!extensionSocket || extensionSocket.readyState !== WebSocket.OPEN) return;
    heartbeatInFlight = true;
    try {
      // 复用 ping：由扩展 offscreen 直接应答（不依赖 service worker 存活），成功即健康。
      await sendToExtensionRequest('ping', {}, HEARTBEAT_TIMEOUT_MS);
      heartbeatFailures = 0;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      heartbeatFailures++;
      if (heartbeatFailures < HEARTBEAT_MAX_FAILURES) {
        // 容忍单次抖动：立即踢会触发扩展重连震荡（此前 46 小时被接受 1600+ 次连接的主要来源）。
        log(`心跳失败（${msg}，第 ${heartbeatFailures} 次），暂不断开，下轮再确认`);
        logger.warn('heartbeat_soft_fail', { error: msg, failures: heartbeatFailures });
      } else {
        log(`心跳连续 ${heartbeatFailures} 次失败（${msg}），主动断开扩展 socket 以触发重连`);
        logger.error('heartbeat_failed', { error: msg, failures: heartbeatFailures });
        const sock = extensionSocket;
        extensionSocket = null;
        extensionIp = null;
        heartbeatFailures = 0;
        failInFlightRoutes('扩展心跳超时（连接假死），正在重连');
        if (sock) { try { sock.terminate(); } catch { /**/ } }
      }
    } finally {
      heartbeatInFlight = false;
    }
  })(), HEARTBEAT_INTERVAL_MS);
}

/** 向扩展发一个带 id 的请求并等响应（仅 hub 内部用于 ping）。 */
function sendToExtensionRequest(type: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!extensionSocket || extensionSocket.readyState !== WebSocket.OPEN) {
      reject(new Error('扩展未连接'));
      return;
    }
    const id = nextReqId++;
    const timer = setTimeout(() => {
      if (pendingExt.has(id)) {
        pendingExt.delete(id);
        reject(new Error(`ping 超时（${timeoutMs}ms）`));
      }
    }, timeoutMs);
    pendingExt.set(id, { timer, resolve, reject });
    extensionSocket.send(JSON.stringify({ id, type, ...payload }));
  });
}

/** 只回给指定客户端。 */
function sendToClient(cid: number, msg: ExtMessage): boolean {
  const sock = cidToSocket.get(cid);
  if (!sock || sock.readyState !== WebSocket.OPEN) return false;
  try {
    const push: RelayPush = { relay: true, msg };
    sock.send(JSON.stringify(push));
    return true;
  } catch {
    return false;
  }
}

/**
 * 把客户端请求转发给扩展。
 * - 扩展在线：把请求 id 换成 hub 唯一 id，记录路由，响应到达时还原并只回发起方；
 * - 扩展离线：立即回一个带"未连接"字样的错误（client 侧据此快速重试），
 *   绝不让请求凭空消失在黑洞里干等 30 秒超时。
 */
function routeToExtension(msg: ExtMessage, cid: number): void {
  const m = msg as { id?: number; type?: string; operator?: { ip?: string } };
  if (!extensionSocket || extensionSocket.readyState !== WebSocket.OPEN) {
    log(`请求无法转发：扩展未连接（type=${String(m.type)}）`);
    logger.warn('route_failed_extension_offline', { type: m.type, ip: m.operator?.ip, cid });
    if (typeof m.id === 'number') {
      sendToClient(cid, {
        id: m.id,
        ok: false,
        error: '扩展未连接（hub 与浏览器扩展的链路断开，等待扩展重连）',
        code: 'EXT_OFFLINE',
      } as ExtMessage);
    }
    return;
  }
  if (typeof m.id !== 'number') {
    // 无 id 的请求（理论上不存在）：原样转发，不做路由。
    extensionSocket.send(JSON.stringify(msg));
    return;
  }
  const relayId = nextRelayId > RELAY_ID_MAX ? (nextRelayId = 1) : nextRelayId++;
  routeByRelayId.set(relayId, { cid, origId: m.id, ts: Date.now() });
  extensionSocket.send(JSON.stringify({ ...(msg as object), id: relayId }));
}

/** 清理某个客户端的在途路由（客户端断开后它的响应已无人认领）。 */
function dropRoutesForClient(cid: number): void {
  for (const [relayId, route] of routeByRelayId) {
    if (route.cid === cid) routeByRelayId.delete(relayId);
  }
}

/**
 * 扩展断开时把在途请求全部立刻回错（带"断开/未连接"字样），
 * 让客户端进入快速重试，而不是干等 30s 统一超时。
 */
function failInFlightRoutes(reason: string): void {
  for (const [relayId, route] of routeByRelayId) {
    // EXT_INFLIGHT_LOST：请求已经转发给扩展，可能已执行，只是回包丢了。
    // 客户端据此**不重试**（避免 click/navigate 之类的非幂等操作被执行两次）。
    sendToClient(route.cid, { id: route.origId, ok: false, error: reason, code: 'EXT_INFLIGHT_LOST' } as ExtMessage);
    routeByRelayId.delete(relayId);
  }
  for (const [, e] of pendingExt) { clearTimeout(e.timer); e.reject(new Error(reason)); }
  pendingExt.clear();
}

/** 事件广播（cdp_event / ready / console_event 等无 id 消息）：所有客户端都需要看到。 */
function broadcastToClients(raw: string) {
  const parsed = JSON.parse(raw) as ExtMessage;
  for (const [, sock] of cidToSocket) {
    if (sock.readyState === WebSocket.OPEN) {
      const push: RelayPush = { relay: true, msg: parsed };
      try { sock.send(JSON.stringify(push)); } catch { /**/ }
    }
  }
}

/** 扩展侧运行日志（background/offscreen 的 extLog 推送）落地到统一日志文件。
 *  每条都补齐操作方 IP：请求类日志已带发起客户端 IP；其余补扩展自身连接 IP。 */
function ingestExtLog(entry: { level?: string; msg?: string; detail?: unknown; count?: number }): void {
  const level = entry.level === 'error' || entry.level === 'warn' || entry.level === 'debug' ? entry.level : 'info';
  const detail = entry.detail;
  let ip: string | undefined;
  if (detail && typeof detail === 'object' && 'ip' in detail) {
    ip = String((detail as { ip?: unknown }).ip ?? '') || undefined;
  }
  extLogger[level](entry.msg ?? 'ext_log', {
    ip: ip ?? extensionIp ?? undefined,
    ...(detail !== undefined ? { detail } : {}),
    ...(entry.count && entry.count > 1 ? { count: entry.count } : {}),
  });
}

/** 处理扩展发来的响应（配对 pendingExt）或事件（广播给客户端）。 */
function processExtensionMessage(msg: ExtMessage) {
  const m = msg as { id?: number; ok?: boolean; type?: string };
  // 扩展日志事件：本地落地，同时广播给 stdio 客户端（client 侧暂不消费，留给未来）。
  if (m.type === 'ext_log') {
    ingestExtLog(msg as { level?: string; msg?: string; detail?: unknown; count?: number });
    return;
  }
  if (typeof m.id === 'number' && 'ok' in m) {
    // 这是一个响应。先尝试匹配 hub 自己的心跳 ping（id 在 10_000_000+ 空间）。
    const entry = pendingExt.get(m.id);
    if (entry) {
      clearTimeout(entry.timer);
      pendingExt.delete(m.id);
      if (m.ok) entry.resolve((msg as { result?: unknown }).result);
      else entry.reject(new Error((msg as { error?: string }).error ?? '扩展返回错误'));
      return;
    }
    // 迟到的 hub 心跳回包（已被 failInFlightRoutes 清掉）：本地丢弃，不广播给客户端。
    if (m.id >= HUB_PING_ID_BASE) {
      logger.debug('stale_heartbeat_response', { id: m.id });
      return;
    }
    // stdio 客户端请求的回包：按路由表还原原始 id，只回给发起方。
    const route = routeByRelayId.get(m.id);
    if (route) {
      routeByRelayId.delete(m.id);
      const restored = { ...(msg as object), id: route.origId } as ExtMessage;
      if (!sendToClient(route.cid, restored)) {
        logger.warn('relay_response_dropped_client_gone', { cid: route.cid, origId: route.origId });
      }
      return;
    }
    // 没有路由记录：可能是客户端已断开/旧版客户端，兜底广播（保持兼容）。
    logger.debug('relay_response_unrouted', { id: m.id });
  }
  // cdp_event/ready/console_event 等事件：广播给所有 stdio 客户端。
  // ready 事件还会触发 client 侧的 waitForExtension。
  broadcastToClients(JSON.stringify(msg));
}

/** hub_status 响应：给 get_access_status 工具 / 管理页提供实时状态。 */
function hubStatusPayload() {
  const { listenHost, allowedIps } = effectiveConfig();
  return {
    pid: process.pid,
    uptimeMs: Date.now() - startedAt,
    port: boundPort,
    boundHost: boundHost ?? listenHost,
    listenHost,
    allowedIps,
    loopbackAlwaysAllowed: true,
    extensionConnected: !!extensionSocket && extensionSocket.readyState === WebSocket.OPEN,
    extensionIp,
    extensionClaims,
    relayClients: cidToSocket.size,
    pendingRoutes: routeByRelayId.size,
    stats: { acceptedConnections, deniedConnections },
    configPath: CONFIG_PATH,
    logPath: LOG_PATH,
    adminUrl: `http://127.0.0.1:${boundPort}/`,
  };
}

/**
 * 启动中继客户端的 ws ping/pong 心跳。
 * 定期发 ws 原生 ping 帧；若 pong 未在超时内返回，判定为死连接（stdio 进程已死但
 * TCP 半连接未断），主动 terminate 踢掉。这是防止僵尸客户端堆积的关键。
 */
function startClientHeartbeat(ws: WebSocket) {
  // 收到 pong 标记健康
  ws.on('pong', () => { clientAwaitingPong.delete(ws); });
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (clientAwaitingPong.has(ws)) {
      // 上一轮 ping 仍无 pong：死连接，踢掉
      log('中继客户端 pong 超时，判定死连接，terminate 踢掉');
      logger.warn('relay_client_heartbeat_timeout', {});
      clientAwaitingPong.delete(ws);
      try { ws.terminate(); } catch { /**/ }
      return;
    }
    clientAwaitingPong.add(ws);
    try { ws.ping(); } catch { /**/ }
    // 兜底：超时仍未收到 pong 也踢（ping 丢失或对端不响应）
    setTimeout(() => {
      if (clientAwaitingPong.has(ws)) {
        log('中继客户端 pong 兜底超时，terminate 踢掉');
        clientAwaitingPong.delete(ws);
        try { ws.terminate(); } catch { /**/ }
      }
    }, CLIENT_PONG_TIMEOUT_MS).unref();
  }, CLIENT_PING_INTERVAL_MS);
  clientPingTimers.set(ws, timer);
}

/** 清理某个客户端的心跳定时器。 */
function stopClientHeartbeat(ws: WebSocket) {
  const t = clientPingTimers.get(ws);
  if (t) { clearInterval(t); clientPingTimers.delete(ws); }
  clientAwaitingPong.delete(ws);
}

/** 处理一个已放行的新 WS 连接（扩展 或 中继客户端）。用首条消息区分。 */
function handleConnection(ws: WebSocket, ip: string) {
  let classified = false;
  const cid = nextCid++;
  ws.on('message', (data) => {
    let raw: string;
    try { raw = data.toString(); } catch { return; }
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }

    // 中继客户端
    if (msg && msg.relay === true) {
      if (!classified) {
        // 客户端数超限：拒绝新连接，防止僵尸堆积导致广播风暴。
        if (cidToSocket.size >= MAX_CLIENTS) {
          log(`中继客户端数已达上限 ${MAX_CLIENTS}，拒绝新连接（现有客户端可能有僵尸，将触发心跳清理）`);
          logger.warn('relay_client_limit_reached', { max: MAX_CLIENTS, ip });
          try { ws.close(1013, 'too many clients'); } catch { /**/ }
          return;
        }
        classified = true;
        cidToSocket.set(cid, ws);
        clientCids.set(ws, cid);
        clientIps.set(cid, ip);
        lastClientActivity = Date.now();
        log(`中继客户端已连接 (cid=${cid}, ip=${ip})，当前 ${cidToSocket.size} 个客户端`);
        logger.info('relay_client_connected', { cid, ip, clients: cidToSocket.size });
        // 启动该客户端的心跳监控：定期 ws.ping()，pong 超时则判定死连接踢掉。
        // 防止 stdio 进程异常退出后 WS 半连接无限期堆积（僵尸客户端）。
        startClientHeartbeat(ws);
      }
      // hub 控制请求：hub 自己应答，不转发给扩展。
      const inner = msg.msg as { type?: string; id?: number } | undefined;
      if (inner && inner.type === 'hub_status' && typeof inner.id === 'number') {
        const push: RelayPush = { relay: true, msg: { id: inner.id, ok: true, result: hubStatusPayload() } as ExtMessage };
        ws.send(JSON.stringify(push));
        return;
      }
      // hub 控制请求：客户端主动查询扩展是否在线（连接异常时用于判定何时重试）。
      if (inner && inner.type === 'extension_status' && typeof inner.id === 'number') {
        const push: RelayPush = {
          relay: true,
          msg: {
            id: inner.id,
            ok: true,
            result: { connected: !!extensionSocket && extensionSocket.readyState === WebSocket.OPEN },
          } as ExtMessage,
        };
        ws.send(JSON.stringify(push));
        return;
      }
      // 把客户端的请求转发给扩展，并盖上操作方标记（cid + IP）——
      // 扩展的请求级日志据此展示"这条操作是谁发起的"。
      if (msg.msg && typeof msg.msg.type === 'string') {
        const inner = msg.msg as { type: string; operator?: { cid: number; ip: string } };
        if (!inner.operator) inner.operator = { cid, ip: clientIps.get(cid) ?? 'unknown' };
        routeToExtension(msg.msg as ExtMessage, cid);
      }
      return;
    }

    // 非中继：**不再直接当成扩展**。
    // 只有发出 `ready` 的连接才能认领扩展身份——扩展 offscreen 在 onopen 里必发 ready，
    // 而任何误连/冒充的客户端不会发。曾因「非中继即扩展」的宽松判定，让一个探测脚本
    // 把真扩展顶掉、整个浏览器桥失联（2026-10-20）。见本文件顶部说明。
    if (!classified) {
      const t = (msg as { type?: string }).type;
      if (t !== 'ready') {
        // 未认领身份就发业务消息：判定为误连或冒充。丢弃该连接，绝不动 extensionSocket。
        log(`拒绝未认领的连接：首条消息 type=${String(t)}，非扩展 ready。已断开该连接（不影响现有扩展）`);
        logger.warn('extension_claim_rejected', { ip, firstType: String(t) });
        try { ws.close(1008, 'not an extension: ready required'); } catch { /**/ }
        try { ws.terminate(); } catch { /**/ }
        return;
      }
      classified = true;
      // 真扩展认领：替换旧连接前先显式断开旧的，避免孤儿 socket 持续堆积。
      if (extensionSocket && extensionSocket !== ws) {
        const stale = extensionSocket;
        extensionSocket = null;
        log('新扩展认领，先断开旧扩展连接（避免僵尸堆积）');
        logger.warn('extension_replaced', { ip, previousIp: extensionIp });
        failInFlightRoutes('扩展连接被新连接替换，请求作废');
        try { stale.terminate(); } catch { /**/ }
      }
      extensionSocket = ws;
      extensionIp = ip;
      extensionClaims++;
      heartbeatFailures = 0;
      log('扩展已连接 ✓', `ip=${ip}`);
      logger.info('extension_connected', { ip, claims: extensionClaims });
    }
    // 扩展侧应用层心跳：hub 直接应答 pong。扩展侧用它判活（TCP 半开连接检测），
    // 不能转发给扩展 service worker（可能已被回收，转发会产生无人应答的消息）。
    if ((msg as { type?: string }).type === 'ping' && (msg as { from?: string }).from === 'extension') {
      const m = msg as { ts?: number };
      try { ws.send(JSON.stringify({ type: 'pong', ts: m.ts ?? Date.now() })); } catch { /**/ }
      return;
    }
    // 扩展发来的响应/事件：本地处理（配对心跳响应 + 按路由回给发起方；事件广播）
    processExtensionMessage(msg as ExtMessage);
  });
  ws.on('close', () => {
    if (extensionSocket === ws) {
      extensionSocket = null;
      extensionIp = null;
      heartbeatFailures = 0;
      extensionClaims = Math.max(0, extensionClaims - 1);
      log('扩展已断开 ✗（扩展会自动重连）');
      logger.info('extension_disconnected');
      // 在途请求立即回错：客户端据此快速重试，而不是干等 30s 统一超时。
      failInFlightRoutes('扩展已断开（浏览器连接中断，等待扩展重连）');
    }
    const c = clientCids.get(ws);
    if (c != null) {
      cidToSocket.delete(c);
      clientCids.delete(ws);
      const cip = clientIps.get(c);
      clientIps.delete(c);
      lastClientActivity = Date.now();
      stopClientHeartbeat(ws);
      dropRoutesForClient(c);
      log(`中继客户端已断开 (cid=${c})，剩余 ${cidToSocket.size} 个`);
      logger.info('relay_client_disconnected', { cid: c, ip: cip, clients: cidToSocket.size });
    }
  });
  ws.on('error', () => {
    if (extensionSocket === ws) extensionSocket = null;
    const c = clientCids.get(ws);
    if (c != null) {
      cidToSocket.delete(c); clientCids.delete(ws); clientIps.delete(c);
      stopClientHeartbeat(ws);
      dropRoutesForClient(c);
    }
  });
}

// ---------- 监听器生命周期（支持在线重绑） ----------

/** 在 host:port 上启动 http + ws 监听。 */
function startListener(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      // HTTP 请求同样过 IP 白名单（管理页不对外开放给未授权来源）。
      if (!guardIp(req.socket.remoteAddress, 'http')) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'IP not allowed' }));
        return;
      }
      void adminHandler(req, res);
    });

    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket: Socket, head) => {
      if (!guardIp(req.socket.remoteAddress, 'ws')) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (client) => {
        acceptedConnections++;
        const rawIp = req.socket.remoteAddress ?? 'unknown';
        const ip = normalizeIp(rawIp);
        // 留痕每个 WS 连接：此前"连接被接受但从未发消息"的 socket 完全不可见，
        // 排查"扩展显示重连中却连不上"时是盲区。
        logger.debug('ws_connection_accepted', { ip, total: acceptedConnections });
        handleConnection(client, isLoopbackIp(ip) ? `${ip}(本机)` : ip);
      });
    });

    server.once('listening', () => {
      httpServer = server;
      resolve();
    });
    server.once('error', (err) => reject(new Error(`监听 ${host}:${port} 失败: ${err.message}`)));
    server.listen(port, host);
  });
}

/** 停掉当前监听器（强断存量连接，客户端会自动重连）。 */
function stopListener(): Promise<void> {
  return new Promise((resolve) => {
    const server = httpServer;
    httpServer = null;
    if (!server) { resolve(); return; }
    server.close(() => resolve());
    // Node 18.2+：直接销毁存量 keep-alive 连接，让 close 立即完成。
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    setTimeout(() => {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      resolve();
    }, 300).unref();
  });
}

/** 在线重绑监听地址：不退出进程，监听器换绑后扩展/客户端自动重连。失败自动回滚。 */
async function rebindHost(host: string): Promise<{ ok: boolean; error?: string }> {
  const prev = boundHost;
  if (host === prev) return { ok: true };
  logger.info('hub_rebinding', { from: prev, to: host });
  await stopListener();
  try {
    await startListener(host, boundPort);
    boundHost = host;
    log(`已重绑到 ws://${host}:${boundPort}`);
    logger.info('hub_rebound', { from: prev, to: host });
    return { ok: true };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    logger.error('hub_rebind_failed', { to: host, error: err });
    // 回滚到旧地址，保证服务不中断。
    try {
      await startListener(prev ?? '127.0.0.1', boundPort);
      boundHost = prev;
    } catch {
      /* 旧地址也失败：保持无监听，等待下一次 rebind 或重启 */
    }
    return { ok: false, error: err };
  }
}

/**
 * 启动 hub：监听端口，处理连接，跑心跳 + 空闲自退。
 * @param opts.host  CLI 覆盖监听地址（默认取 config.json）
 * @param opts.allow CLI 追加白名单规则
 */
export async function runHub(port: number, opts: { host?: string; allow?: string[] } = {}): Promise<void> {
  process.title = 'livehitch-hub';
  cliHost = opts.host;
  cliAllow = (opts.allow ?? []).filter((r) => {
    if (isValidRule(r)) return true;
    log(`--allow 规则不合法，忽略: "${r}"`);
    logger.warn('cli_allow_invalid', { rule: r });
    return false;
  });

  const { listenHost, allowedIps } = effectiveConfig();
  boundPort = port;
  boundHost = cliHost ?? listenHost;

  await startListener(boundHost, port);
  log(`已启动，监听 ${boundHost}:${port}（pid=${process.pid}），管理页 http://127.0.0.1:${port}/`);
  logger.info('hub_started', {
    pid: process.pid,
    host: boundHost,
    port,
    allowedIps,
    configPath: CONFIG_PATH,
    logPath: LOG_PATH,
    adminUrl: `http://127.0.0.1:${port}/`,
    note: boundHost === DEFAULT_CONFIG.listenHost
      ? '仅本机可连接；如需局域网访问，在管理页或 config.json 把 listenHost 改为 0.0.0.0 并配置 allowedIps'
      : '非回环连接必须在 allowedIps 白名单内',
  });
  runHeartbeat();
  startIdleCheck();

  // 优雅退出：清资源
  const shutdown = (sig: string) => {
    log(`收到 ${sig}，退出`);
    logger.info('hub_stopping', { signal: sig });
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (idleCheckTimer) clearInterval(idleCheckTimer);
    for (const [, e] of pendingExt) { clearTimeout(e.timer); e.reject(new Error('hub 退出')); }
    pendingExt.clear();
    void stopListener().finally(() => process.exit(0));
    // 兜底：1s 后强制退出
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/**
 * 空闲检查：只有在「扩展不在线」且「超过 IDLE_EXIT_MS 没有 stdio 客户端」时才退出。
 * 扩展在线 = 这条 daemon 还有真实用途，退出等于主动拆掉浏览器链路。
 * 同时在这里顺带清理过期的路由记录，避免长期运行后 map 膨胀。
 */
function startIdleCheck() {
  idleCheckTimer = setInterval(() => {
    const now = Date.now();
    for (const [relayId, route] of routeByRelayId) {
      if (now - route.ts > ROUTE_TTL_MS) routeByRelayId.delete(relayId);
    }
    // 扩展在线：永不因空闲退出。
    if (extensionSocket && extensionSocket.readyState === WebSocket.OPEN) {
      lastClientActivity = now;
      return;
    }
    // 还有客户端连着也不退出。
    if (cidToSocket.size > 0) {
      lastClientActivity = now;
      return;
    }
    const idleFor = now - lastClientActivity;
    if (idleFor >= IDLE_EXIT_MS) {
      log(`扩展离线且已空闲 ${Math.round(idleFor / 1000)}s 无 stdio 客户端，自动退出（下次会自动拉起）`);
      logger.info('hub_idle_exit', { idleMs: idleFor, reason: 'no_extension_no_client' });
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (idleCheckTimer) clearInterval(idleCheckTimer);
      void stopListener().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    }
  }, IDLE_CHECK_INTERVAL_MS);
}

// ---- 直接运行入口（node dist/hub.js <port> [--host <bind>] [--allow <ip>]...）----
function parseCli(argv: string[]): { port?: number; host?: string; allow: string[] } {
  const out: { port?: number; host?: string; allow: string[] } = { allow: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) { out.host = argv[++i]; }
    else if (argv[i] === '--allow' && argv[i + 1]) { out.allow.push(argv[++i]); }
    else if (/^\d+$/.test(argv[i])) { out.port = Number.parseInt(argv[i], 10); }
  }
  return out;
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  const port = cli.port ?? 9223;
  await runHub(port, { host: cli.host, allow: cli.allow });
}
main().catch((err) => {
  log('致命错误:', err);
  logger.error('hub_fatal', { error: String(err) });
  process.exit(1);
});
