/**
 * CDP 会话管理器。
 * 对上层工具暴露稳定接口，内部通过 WsBridge 与扩展通信。
 * 负责：透传 CDP 命令、订阅/取消订阅事件、attach 生命周期提示。
 */
import { z } from 'zod';
import type { WsBridge } from './ws-bridge.js';

/** CDP 命令透传入参 schema（供 MCP 工具复用）。 */
export const CdpCommandSchema = {
  tabId: z.number().int().describe('目标标签页 ID（来自 list_tabs）'),
  method: z
    .string()
    .describe('CDP 方法名，例如 "Page.navigate"、"Runtime.evaluate"、"Network.enable"'),
  params: z.record(z.unknown()).optional().describe('该 CDP 方法的参数对象'),
};

/** 事件订阅入参 schema。 */
export const CdpSubscribeSchema = {
  tabId: z.number().int().describe('目标标签页 ID'),
  event: z
    .string()
    .describe('要订阅的 CDP 事件名，例如 "Network.responseReceived"、"Page.frameNavigated"'),
};

/** 缓存的 CDP 事件（按 tabId+event 维护最近若干条，供 MCP 客户端拉取）。 */
interface CachedEvent {
  tabId: number;
  method: string;
  params: unknown;
  ts: number;
}
const MAX_EVENTS_PER_KEY = 500;

export class CdpSession {
  /** 订阅中的事件缓存：key = `${tabId}:${event}`。 */
  private eventCache = new Map<string, CachedEvent[]>();
  /** 当前活跃订阅：key 同上。 */
  private subscriptions = new Set<string>();

  constructor(private bridge: WsBridge) {}

  /**
   * 透传任意 CDP 命令。扩展侧会按需自动 attach。
   * 返回 CDP 的原始 result。
   */
  async command<T = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    return this.bridge.request<T>(
      'cdp_command',
      { tabId, method, params },
      timeoutMs,
    );
  }

  /** 订阅某 CDP 事件，开始缓存到内存，供 consumeEvents 拉取。 */
  async subscribe(tabId: number, event: string): Promise<{ subscribed: boolean }> {
    const key = `${tabId}:${event}`;
    if (!this.subscriptions.has(key)) {
      // 先建立缓存队列，再让扩展订阅（避免丢首批事件）。
      if (!this.eventCache.has(key)) this.eventCache.set(key, []);
      await this.bridge.request('cdp_subscribe', { tabId, method: event });
      this.subscriptions.add(key);
    }
    return { subscribed: true };
  }

  /** 取消订阅并清空缓存。 */
  async unsubscribe(tabId: number, event: string): Promise<{ unsubscribed: boolean }> {
    const key = `${tabId}:${event}`;
    if (this.subscriptions.has(key)) {
      await this.bridge.request('cdp_unsubscribe', { tabId, method: event });
      this.subscriptions.delete(key);
    }
    this.eventCache.delete(key);
    return { unsubscribed: true };
  }

  /** 主动 detach 某 tab（释放调试会话，消除浏览器顶部黄条）。 */
  async detach(tabId: number): Promise<{ detached: boolean }> {
    // 清理该 tab 的所有事件订阅缓存。
    for (const key of [...this.subscriptions]) {
      if (key.startsWith(`${tabId}:`)) {
        this.subscriptions.delete(key);
        this.eventCache.delete(key);
      }
    }
    return this.bridge.request('cdp_detach', { tabId });
  }

  /** 由 WsBridge 调用：收到扩展推送的 CDP 事件时，写入对应缓存。 */
  pushEvent(tabId: number, method: string, params: unknown) {
    const key = `${tabId}:${method}`;
    if (!this.subscriptions.has(key)) return; // 未订阅则忽略
    const arr = this.eventCache.get(key) ?? [];
    arr.push({ tabId, method, params, ts: Date.now() });
    if (arr.length > MAX_EVENTS_PER_KEY) arr.splice(0, arr.length - MAX_EVENTS_PER_KEY);
    this.eventCache.set(key, arr);
  }

  /** 拉取并清空某订阅事件缓存。 */
  consumeEvents(tabId: number, event: string): CachedEvent[] {
    const key = `${tabId}:${event}`;
    const arr = this.eventCache.get(key) ?? [];
    this.eventCache.set(key, []);
    return arr;
  }
}
