/**
 * 网络监控高层工具。
 * 原生实现：chrome.webRequest 观察器（请求 URL/方法/类型/状态码/耗时/失败原因），
 * 不触发 chrome.debugger，不出调试黄条。
 *
 * 与 CDP Network domain 的差异：webRequest 拿不到响应体（includeBody 不生效）。
 * 需要响应体时用 cdp_command 走 Network domain（会出黄条）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import { applyContentLimit, MAX_STRUCTURED_CHARS } from './truncate.js';

interface NativeRequest {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  fromCache?: boolean;
  responseHeaders?: Record<string, string>;
  durationMs?: number;
}

export function registerNetworkTools(server: McpServer, bridge: WsBridge) {
  server.tool(
    'network_capture_start',
    '开始捕获指定标签页的网络请求（原生 chrome.webRequest，不出调试黄条）。之后用 network_capture_stop 取回结果。注意：原生方式拿不到响应体。',
    {
      tabId: z.number().int(),
    },
    async (args) => {
      const res = await bridge.request<{ capturing: boolean; note?: string }>('netcap_on', { tabId: args.tabId });
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );

  server.tool(
    'network_capture_stop',
    '停止捕获并返回结果（请求/响应摘要 + 失败列表）。可选 filterText 按 URL 子串过滤。includeBody 在原生模式下不可用（webRequest 无响应体），如需响应体请用 cdp_command 走 Network domain。',
    {
      tabId: z.number().int(),
      includeBody: z.boolean().optional().describe('原生模式不支持响应体，仅为兼容保留'),
      filterText: z.string().optional().describe('可选：URL 子串过滤'),
    },
    async (args) => {
      const res = await bridge.request<{ requests: NativeRequest[]; failed: Array<{ requestId: string; url?: string; error?: string }> }>(
        'netcap_off',
        { tabId: args.tabId },
        15_000,
      );
      let list = res.requests ?? [];
      if (args.filterText) {
        list = list.filter((r) => r.url.includes(args.filterText!));
      }
      const summary = {
        totalRequests: list.length,
        failedCount: (res.failed ?? []).length,
        includeBody: args.includeBody ? '原生 webRequest 模式不支持响应体；需要时用 cdp_command(Network.enable + Network.getResponseBody)' : undefined,
      };
      return {
        content: [
          {
            type: 'text',
            text: applyContentLimit(JSON.stringify({ summary, requests: list, failed: res.failed ?? [] }, null, 2), {
              maxLen: MAX_STRUCTURED_CHARS,
            }),
          },
        ],
      };
    },
  );
}
