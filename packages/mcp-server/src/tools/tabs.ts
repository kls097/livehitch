/**
 * 标签页管理高层工具（走 chrome.tabs，经扩展转发）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';

export interface TabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  favIconUrl?: string;
  /** true = 后台专属窗口（agent 静默操作区）中的标签页。 */
  agentWindow?: boolean;
}

export function registerTabsTools(server: McpServer, bridge: WsBridge) {
  server.tool(
    'list_tabs',
    '列出当前浏览器中所有窗口及其标签页，返回每个标签页的 id/url/title/active/agentWindow。agentWindow=true 的是后台专属窗口（静默操作区），agent 应优先在这类标签页上工作；agentWindow 为空的是用户自己的窗口，不要动用户正在浏览的标签页。',
    {},
    async () => {
      const tabs = await bridge.request<TabInfo[]>('list_tabs');
      return { content: [{ type: 'text', text: JSON.stringify(tabs, null, 2) }] };
    },
  );

  server.tool(
    'open_tab',
    '在后台专属窗口静默打开新标签页并等待加载完成：不抢屏幕、不抢焦点、不打扰用户，返回新 tabId。agent 需要浏览任何新页面都必须用这个工具，禁止用 navigate 去导航用户正在浏览的标签页。',
    {
      url: z.string().url().describe('要打开的页面 URL'),
    },
    async (args) => {
      const res = await bridge.request<{ tabId: number; windowId: number; url?: string; title?: string; loaded?: boolean; note?: string }>(
        'open_tab',
        { url: args.url },
        45_000,
      );
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    'wake_tab',
    '唤醒被浏览器休眠冻结的标签页（注入/CDP 超时报"标签页可能被休眠冻结"时用）。做法是无头激活 + 挂 debugger 防再冻结：只在后台窗口内部切换激活态，不聚焦窗口、不切换用户屏幕，用户无感知；约 1.2s 后自动把激活态复位。唤醒后重试原操作即可，仍失败则改用 open_tab 重新打开页面。',
    {
      tabId: z.number().int().describe('要唤醒的标签页 ID'),
    },
    async (args) => {
      const res = await bridge.request<{ tabId: number; woken: boolean; attached: boolean; silent: boolean }>(
        'wake_tab',
        { tabId: args.tabId },
        15_000,
      );
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    'bring_tab_to_front',
    '把后台窗口中的标签页移回用户可见窗口并激活（同时摘掉调试黄条）。用于任务结束后让用户亲自查看页面结果；会主动切换用户屏幕，仅在用户明确要求查看时使用。',
    {
      tabId: z.number().int().describe('要展示的标签页 ID'),
    },
    async (args) => {
      const res = await bridge.request<{ tabId: number; windowId: number; visible: boolean }>(
        'bring_tab_to_front',
        { tabId: args.tabId },
      );
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    'close_tabs',
    '关闭指定的一个或多个标签页。',
    {
      tabIds: z.array(z.number().int()).min(1).describe('要关闭的标签页 ID 列表'),
    },
    async (args) => {
      const res = await bridge.request('close_tabs', { tabIds: args.tabIds });
      return { content: [{ type: 'text', text: JSON.stringify(res) }] };
    },
  );
}
