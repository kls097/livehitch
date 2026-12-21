/**
 * WebSocket 桥接层（stdio MCP 进程侧，永远是 client）。
 *
 * 架构变更：端口监听已剥离到独立的常驻 hub daemon（见 hub.ts）。
 * 本类不再有 main/client 角色协商——它永远是 client，连到 hub。
 * hub 负责：持有端口、接受扩展连接、在 扩展 <-> 各 stdio client 之间路由。
 *
 * 这彻底解决了"stdio 进程被 MCP 客户端 kill 导致端口空窗"的根因：
 * hub 是 detached 进程，不受 stdio 父进程生死影响。
 *
 * 对外接口（request / onCdpEvent / connected / waitForExtension / close）保持不变，
 * CdpSession、createMcpServer、所有 tools 无需改动。
 */
import { WebSocket } from 'ws';
import type {
  ExtRequest,
  ExtResponse,
  ExtEvent,
  ExtMessage,
} from './protocol.js';
import { stdioLogger as logger } from './stdio-log.js';

type CdpEventHandler = (tabId: number, method: string, params: unknown) => void;
type ConsoleEventHandler = (tabId: number, entries: unknown[]) => void;

/** client -> hub 的中继包装（与旧 main 模式协议完全一致）。 */
interface RelayWrap {
  relay: true;
  cid: number;
  msg: ExtMessage;
}

/** hub -> client 的中继推送（回包/事件）。 */
interface RelayPush {
  relay: true;
  cid?: number;
  msg: ExtMessage;
}

/** 重连退避：起步间隔（首次断线后等这么久再连）。 */
const RECONNECT_BASE_MS = 2_000;
/** 重连退避：上限。持续失败也不会超过这个间隔，避免长期占用。 */
const RECONNECT_MAX_MS = 30_000;
/** 重连退避倍数。 */
const RECONNECT_FACTOR = 2;
/** 首次连接 / 每次重连 hub 的超时。 */
const CONNECT_TIMEOUT_MS = 2_000;
/**
 * request 遇连接类错误后，等待「扩展/链路恢复」的最长时间。
 * 扩展断线重连周期是 3s、hub 重启约 1-5s，等 6s 能覆盖绝大多数瞬时故障；
 * 等不到就再发一次请求（此时会拿到明确错误或成功），避免工具调用无谓失败。
 */
const RETRY_WAIT_MS = 6_000;
/** 连接健康探测的轮询间隔（向 hub 问扩展是否在线）。 */
const RETRY_POLL_MS = 400;
/** 连接类错误最多重试次数（不含首次）。 */
const MAX_CONN_RETRIES = 2;
/** 连接类错误关键字：命中则视为可重试的瞬时故障。 */
const CONN_ERROR_RE = /未连接|断开|ECONNRESET|EPIPE|not opened|ECONNREFUSED|已断开|EXT_OFFLINE/i;

/** 带错误码的 Error（错误码用于区分"请求没发出去" vs "发出去了但回包丢了"）。 */
function makeBridgeError(message: string, code?: string): Error {
  const err = new Error(message) as Error & { code?: string };
  if (code) err.code = code;
  return err;
}
/** 请求可能已被执行、回包丢失：不可重试（幂等性红线）。 */
const NON_RETRYABLE_CODE = 'EXT_INFLIGHT_LOST';

export class WsBridge {
  /** 连到 hub 的 uplink socket。 */
  private uplink: WebSocket | null = null;

  /** 自增请求 id（本进程视角）。 */
  private nextId = 1;
  /** 本进程发起的待响应请求。 */
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  /** CDP 事件订阅者。 */
  private cdpEventHandlers: CdpEventHandler[] = [];
  /** console 事件订阅者（原生 console 钩子）。 */
  private consoleEventHandlers: ConsoleEventHandler[] = [];
  /** 就绪回调（扩展 ready 事件触发）。 */
  private readyResolvers: Array<() => void> = [];
  /** 扩展当前是否在线（由 ready 事件与 hub 状态查询共同维护）。 */
  private extensionReady = false;
  /** 启动 Promise（幂等）。 */
  private startPromise: Promise<void> | null = null;
  /** client 模式重连 hub 的定时器（链式 setTimeout，非固定轮询）。 */
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** 当前退避间隔；连接成功后重置为 RECONNECT_BASE_MS。 */
  private reconnectDelay = RECONNECT_BASE_MS;
  /** 连续重连失败次数（仅诊断用）。 */
  private reconnectAttempts = 0;
  /** 重连锁（防止并发多次连 hub）。 */
  private reconnecting = false;
  /** hub 离线回调：tryReconnect 探测不到 hub 时调用，让外部重新拉起 hub。 */
  private onHubOffline: (() => void) | null = null;

  constructor(
    private port: number,
    private defaultTimeoutMs = 30_000,
  ) {}

  /** 注入 hub 离线回调（index.ts 用它重新 spawn hub daemon）。 */
  setHubOfflineHandler(handler: () => void): void {
    this.onHubOffline = handler;
  }

  /** 启动：作为 client 连到 hub。 */
  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    try {
      await this.connectOnce();
      console.error(`[ws-bridge] 已连接到 hub 127.0.0.1:${this.port}`);
      logger.info('bridge_connected_hub', { port: this.port });
    } catch (e) {
      // 首次连不上：hub 可能正在被别的 stdio 进程拉起中，转入重连循环。
      console.error(`[ws-bridge] 首次连接 hub 失败（${e instanceof Error ? e.message : e}），启动自动重连...`);
      logger.warn('bridge_connect_hub_failed', { port: this.port, error: e instanceof Error ? e.message : String(e) });
      this.scheduleReconnect();
    }
  }

  /** 单次连接 hub（新建 socket + 绑定事件）。 */
  private connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const uplink = new WebSocket(`ws://127.0.0.1:${this.port}`);
      const timer = setTimeout(() => reject(new Error('连接 hub 超时')), CONNECT_TIMEOUT_MS);
      uplink.on('open', () => {
        clearTimeout(timer);
        this.uplink = uplink;
        this.bindUplink(uplink);
        resolve();
      });
      uplink.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`连接 hub 失败: ${e.message}`));
      });
    });
  }

  /**
   * 绑定 uplink 的消息/断线处理。
   * 断线时：reject 所有 pending，并调度自动重连。
   */
  private bindUplink(uplink: WebSocket) {
    uplink.on('message', (data) => {
      let msg: any;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      // hub 转发回来的中继消息
      if (msg && msg.relay === true && msg.msg) {
        this.processMessage(msg.msg as ExtMessage);
      }
    });
    uplink.on('close', () => {
      if (this.uplink === uplink) this.uplink = null;
      this.extensionReady = false;
      // 这些请求已经发出去了、可能已被扩展执行，只是回包丢了 → 不允许盲目重试，
      // 否则 click/navigate 这类非幂等操作会执行两次。
      for (const [, e] of this.pending) e.reject(makeBridgeError('与 hub 的连接已断开（请求可能已执行）', 'EXT_INFLIGHT_LOST'));
      this.pending.clear();
      console.error('[ws-bridge] 与 hub 的连接已断开，启动自动重连...');
      logger.warn('bridge_hub_disconnected', { port: this.port });
      this.scheduleReconnect();
    });
    uplink.on('error', () => { /* close 会处理 */ });
  }

  /**
   * 调度下一次重连（幂等，已存在定时器则跳过）。
   *
   * 用链式 setTimeout 而不是 setInterval：每次尝试后按需重新排期，
   * 使退避间隔能随失败次数增长。固定间隔在「对端也在重连」时会形成稳定拉锯，
   * 每次都以同一节奏硬撞（2026-10-20 扩展失联事故的放大器）。
   */
  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryReconnect();
    }, delay);
    // 定时器不阻止进程退出：stdio 进程空闲时仍可正常收尾。
    this.reconnectTimer.unref?.();
  }

  /** 连接成功后重置退避。 */
  private resetBackoff() {
    this.reconnectDelay = RECONNECT_BASE_MS;
    this.reconnectAttempts = 0;
  }

  /** 失败一次：放大退避（封顶 RECONNECT_MAX_MS）。 */
  private growBackoff() {
    this.reconnectAttempts++;
    const next = Math.min(this.reconnectDelay * RECONNECT_FACTOR, RECONNECT_MAX_MS);
    if (next !== this.reconnectDelay) {
      console.error(
        `[ws-bridge] 重连失败第 ${this.reconnectAttempts} 次，退避 ${this.reconnectDelay}ms → ${next}ms`,
      );
    }
    this.reconnectDelay = next;
  }

  /** 尝试一次重连 hub。成功则停止轮询并恢复 uplink。
   *  连不上时触发 hub 重启回调（让 index.ts 重新 spawn hub daemon）。 */
  private async tryReconnect(): Promise<void> {
    if (this.reconnecting) return;
    if (this.uplink && this.uplink.readyState === WebSocket.OPEN) {
      // 已经连上了（可能是别人先连上）：收尾定时器并重置退避。
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.resetBackoff();
      return;
    }
    this.reconnecting = true;
    try {
      await this.connectOnce();
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.resetBackoff();
      console.error('[ws-bridge] 已自动重连 hub ✓');
      logger.info('bridge_reconnected_hub', { port: this.port, attempts: this.reconnectAttempts });
    } catch {
      // 连不上：可能 hub 崩溃了。触发外部重新拉起 hub（幂等，已在则跳过）。
      if (this.onHubOffline) {
        console.error('[ws-bridge] hub 不可达，通知外部重新拉起 daemon...');
        try { this.onHubOffline(); } catch { /**/ }
      }
      // 放大退避后再排下一次；不在这里直接排期，避免与 finally 竞态。
      this.growBackoff();
    } finally {
      this.reconnecting = false;
      // 仍未连上且没有排期 → 继续重连。
      if (!this.uplink && !this.reconnectTimer) this.scheduleReconnect();
    }
  }

  // ---------- 处理一条入站消息 ----------
  private processMessage(msg: ExtMessage) {
    if (typeof (msg as ExtResponse).id === 'number' && 'ok' in msg) {
      const res = msg as ExtResponse;
      const entry = this.pending.get(res.id);
      if (!entry) return;
      if (res.ok) entry.resolve(res.result);
      else entry.reject(makeBridgeError(res.error ?? '扩展返回未知错误', res.code));
      return;
    }
    const ev = msg as ExtEvent;
    if (ev.type === 'ready') {
      // 扩展 ready 经 hub 广播过来
      this.extensionReady = true;
      this.readyResolvers.forEach((r) => r());
      this.readyResolvers = [];
      return;
    }
    if (ev.type === 'cdp_event' && ev.tabId != null && ev.method) {
      for (const h of this.cdpEventHandlers) {
        try { h(ev.tabId, ev.method, ev.params); } catch { /**/ }
      }
      return;
    }
    if (ev.type === 'console_event' && ev.tabId != null && Array.isArray(ev.entries)) {
      for (const h of this.consoleEventHandlers) {
        try { h(ev.tabId, ev.entries); } catch { /**/ }
      }
    }
  }

  // ---------- 对外接口 ----------
  /**
   * 等待扩展可用。
   * 注意：不能只等 ready 事件——ready 只在扩展"重新连上"时广播一次，
   * 扩展早就连着的情况下再等 ready 会永远等不到。这里直接向 hub 询问在线状态。
   */
  waitForExtension(timeoutMs = RETRY_WAIT_MS): Promise<boolean> {
    if (this.extensionReady) return Promise.resolve(true);
    return this.pollExtensionReady(timeoutMs);
  }

  /** 向 hub 轮询扩展在线状态；uplink 断开期间静默重试直到超时。 */
  private async pollExtensionReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.connected) {
        try {
          const st = await this.requestOnce<{ connected?: boolean }>('extension_status', {}, 1_500);
          if (st && st.connected) {
            this.extensionReady = true;
            return true;
          }
        } catch { /* hub 还没恢复：继续等 */ }
      }
      await new Promise((r) => setTimeout(r, RETRY_POLL_MS));
    }
    return this.extensionReady;
  }

  onCdpEvent(handler: CdpEventHandler): () => void {
    this.cdpEventHandlers.push(handler);
    return () => {
      this.cdpEventHandlers = this.cdpEventHandlers.filter((h) => h !== handler);
    };
  }

  /** 订阅原生 console 钩子上报的日志（console_on 开启后生效）。 */
  onConsoleEvent(handler: ConsoleEventHandler): () => void {
    this.consoleEventHandlers.push(handler);
    return () => {
      this.consoleEventHandlers = this.consoleEventHandlers.filter((h) => h !== handler);
    };
  }

  get connected(): boolean {
    // 健康判定：uplink 连着 hub。注意，这不等价于"扩展已连"，
    // 但扩展未连时 hub 会很快返回错误，requestWithRetry 会处理。
    return !!this.uplink && this.uplink.readyState === WebSocket.OPEN;
  }

  request<T = unknown>(
    type: ExtRequest['type'],
    payload: Omit<ExtRequest, 'id' | 'type'> = {},
    timeoutMs?: number,
  ): Promise<T> {
    return this.requestWithRetry<T>(type, payload, timeoutMs, 0);
  }

  /**
   * 带连接类错误重试的请求。
   * - 普通业务错误/超时：直接抛，不重试。
   * - 连接类瞬时错误（未连接/断开/扩展离线）：先等链路恢复（最多 RETRY_WAIT_MS），再重试。
   * ping 自身的超时不算可重试错误（避免心跳触发递归重试）。
   */
  private async requestWithRetry<T>(
    type: ExtRequest['type'],
    payload: Omit<ExtRequest, 'id' | 'type'>,
    timeoutMs: number | undefined,
    attempt: number,
  ): Promise<T> {
    try {
      return await this.requestOnce<T>(type, payload, timeoutMs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = (e as { code?: string } | undefined)?.code;
      const isConnError = CONN_ERROR_RE.test(msg) && code !== NON_RETRYABLE_CODE;
      if (isConnError) this.extensionReady = false;
      if (code === NON_RETRYABLE_CODE) {
        logger.warn('bridge_request_not_retried_inflight_lost', { type, error: msg });
      }
      if (attempt < MAX_CONN_RETRIES && type !== 'ping' && isConnError) {
        console.error(`[ws-bridge] 请求 ${type} 因连接问题失败（${msg}），等待链路恢复后重试（${attempt + 1}/${MAX_CONN_RETRIES}）`);
        logger.warn('bridge_request_conn_retry', { type, error: msg, attempt: attempt + 1 });
        await this.pollExtensionReady(RETRY_WAIT_MS);
        return this.requestWithRetry<T>(type, payload, timeoutMs, attempt + 1);
      }
      throw e;
    }
  }

  /** 单次请求。 */
  private requestOnce<T>(
    type: ExtRequest['type'],
    payload: Omit<ExtRequest, 'id' | 'type'>,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.connected) {
      return Promise.reject(
        new Error('浏览器扩展未连接。请确认：1) 已在浏览器的扩展管理页加载并启用 Livehitch 扩展；2) 浏览器正在运行。'),
      );
    }
    const id = this.nextId++;
    const msg: ExtRequest = { id, type, ...payload };
    const timeout = timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`扩展请求超时（${timeout}ms）：type=${type}`));
        }
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); this.pending.delete(id); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); this.pending.delete(id); reject(e); },
        timer,
      });

      // 经 hub 中继转发给扩展
      const wrap: RelayWrap = { relay: true, cid: id, msg };
      this.uplink!.send(JSON.stringify(wrap));
    });
  }

  close() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    for (const [, e] of this.pending) e.reject(new Error('closing'));
    this.pending.clear();
    if (this.uplink) {
      // 用 terminate 强制断开而非优雅 close，确保进程退出前 hub 立即感知，
      // 避免半连接残留（优雅 close 握手可能来不及完成 → 僵尸客户端）。
      try { this.uplink.terminate(); } catch { /**/ }
      this.uplink = null;
    }
  }
}
