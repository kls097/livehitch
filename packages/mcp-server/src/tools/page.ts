/**
 * 页面相关高层工具：navigate / screenshot / get_page_content /
 * get_interactive_elements / set_device_metrics。
 *
 * 默认走浏览器原生 API（chrome.tabs / chrome.scripting，不出调试黄条）；
 * 仅 set_device_metrics（视口/UA 模拟）与 screenshot 的 clip 区域裁剪
 * 没有原生等价物，回落到 CDP（chrome.debugger，会出黄条）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';
import type { CdpSession } from '../cdp-session.js';
import { applyContentLimit, MAX_CONTENT_CHARS, MAX_STRUCTURED_CHARS } from './truncate.js';

export function registerPageTools(server: McpServer, bridge: WsBridge, cdp: CdpSession) {
  // navigate（原生：chrome.tabs.update + 等待加载完成）
  server.tool(
    'navigate',
    '让指定标签页跳转到目标 URL，并等待页面加载完成（原生 chrome.tabs，不触发调试黄条）。静默策略：用户正在浏览的标签页（非后台窗口的 active 标签页）默认会被拒绝导航——打开新页面请改用 open_tab（后台窗口，不打扰用户）；只有用户明确要求导航该标签页时才传 force=true。',
    {
      tabId: z.number().int(),
      url: z.string().url(),
      waitUntil: z
        .enum(['load', 'DOMContentLoaded', 'networkIdle0', 'networkIdle2'])
        .optional()
        .describe('等待条件，默认 load。原生模式下 load/DOMContentLoaded 均等到加载完成；networkIdle 为加载完成后再静置 800ms 的近似值'),
      force: z.boolean().optional().describe('true=允许导航用户正在浏览的 active 标签页（默认拒绝，防止打扰用户）。仅在用户明确要求时传'),
    },
    async (args) => {
      const res = await bridge.request<{
        tabId: number; url?: string; title?: string; loaded?: boolean; waitUntil?: string; note?: string;
      }>('navigate_tab', { tabId: args.tabId, url: args.url, waitUntil: args.waitUntil ?? 'load', force: args.force === true }, 45_000);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  // screenshot（默认静默 CDP；focus=true 走原生可视区激活路径）
  server.tool(
    'screenshot',
    '对指定标签页截图，返回 base64。默认静默模式（CDP）：不激活标签页、不聚焦窗口、对后台标签页同样可用，fullPage 用 captureBeyondViewport 一次取整页，全程不打扰用户（被截图的标签页会出现调试黄条）。focus=true 时走原生可视区截图：会激活标签页并聚焦窗口（打扰用户），仅在用户明确要求查看真实可视区时使用。',
    {
      tabId: z.number().int(),
      format: z.enum(['png', 'jpeg']).optional().describe('默认 png'),
      quality: z.number().int().min(0).max(100).optional().describe('jpeg 质量，仅 format=jpeg 生效'),
      fullPage: z.boolean().optional().describe('是否截整页（默认 false）。静默模式下由 CDP captureBeyondViewport 一次取整页'),
      focus: z.boolean().optional().describe('默认 false（静默 CDP 截图）。true=激活标签页+聚焦窗口后截真实可视区（会打扰用户）'),
      clip: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
          scale: z.number().optional(),
        })
        .optional()
        .describe('指定区域裁剪（走 CDP，与 fullPage 互斥）'),
      storeBase64: z.boolean().optional().describe('true=返回 base64 文本；false=仅返回说明'),
    },
    async (args) => {
      // clip 无原生等价物 → CDP 路径
      if (args.clip) {
        const params: Record<string, unknown> = { format: args.format ?? 'png', clip: args.clip };
        if (args.format === 'jpeg' && args.quality != null) params.quality = args.quality;
        const res = await cdp.command<{ data?: string }>(args.tabId, 'Page.captureScreenshot', params, 60_000);
        if (args.storeBase64 === false || !res.data) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, hasData: !!res.data, mode: 'cdp-clip' }) }] };
        }
        const mime = args.format === 'jpeg' ? 'image/jpeg' : 'image/png';
        return {
          content: [
            { type: 'text', text: `截图成功（${mime}，CDP clip）` },
            { type: 'image', data: res.data, mimeType: mime },
          ],
        };
      }

      const res = await bridge.request<{ data?: string; mime?: string; mode?: string; screens?: number }>(
        'screenshot_tab',
        {
          tabId: args.tabId,
          format: args.format ?? 'png',
          quality: args.quality,
          fullPage: args.fullPage === true,
          focus: args.focus === true,
        },
        90_000, // 整页截图可能较慢
      );
      if (args.storeBase64 === false || !res.data) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, hasData: !!res.data, mode: res.mode }) }] };
      }
      return {
        content: [
          { type: 'text', text: `截图成功（${res.mime ?? 'image/png'}，${res.mode ?? 'native'}${res.screens ? `，${res.screens} 屏拼接` : ''}）` },
          { type: 'image', data: res.data, mimeType: res.mime ?? 'image/png' },
        ],
      };
    },
  );

  // get_page_content（原生：chrome.scripting）
  server.tool(
    'get_page_content',
    '提取指定标签页的页面内容（原生 chrome.scripting，不出调试黄条）。format=html 返回 HTML；format=text 返回可见正文文本；可用 selector 仅取某元素。超长内容按 maxLen 截断，可用 offset 翻页。',
    {
      tabId: z.number().int(),
      format: z.enum(['html', 'text']).optional().describe('默认 text'),
      selector: z.string().optional().describe('可选 CSS 选择器，只取该元素的 outerHTML/文本'),
      maxLen: z
        .number()
        .int()
        .positive()
        .max(200000)
        .optional()
        .describe(`单次返回的字符上限，默认 ${MAX_CONTENT_CHARS}。超长会截断并提示。`),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('分页起始偏移（字符数），默认 0。结合 maxLen 翻页获取后续内容。'),
    },
    async (args) => {
      const value = await bridge.request<string>('page_content', {
        tabId: args.tabId,
        format: args.format ?? 'text',
        selector: args.selector,
      });
      const text = applyContentLimit(value ?? '', { maxLen: args.maxLen, offset: args.offset });
      return { content: [{ type: 'text', text }] };
    },
  );

  // get_interactive_elements（原生：chrome.scripting DOM 扫描）
  server.tool(
    'get_interactive_elements',
    '扫描页面中可交互元素（a/button/input/select/textarea 及 [role=button]），返回它们的简化信息（选择器、文本、类型、可见性），便于后续点击/填充（原生 chrome.scripting，不出调试黄条）。',
    {
      tabId: z.number().int(),
    },
    async (args) => {
      const elements = await bridge.request<unknown[]>('interactive_elements', { tabId: args.tabId });
      return {
        content: [
          { type: 'text', text: applyContentLimit(JSON.stringify(elements ?? [], null, 2), { maxLen: MAX_STRUCTURED_CHARS }) },
        ],
      };
    },
  );

  // set_device_metrics（无原生等价物 → CDP）
  server.tool(
    'set_device_metrics',
    '模拟设备视口与（可选）User-Agent。传 reset=true 清除覆盖恢复真实视口。注意：无原生 API 等价物，底层走 CDP（chrome.debugger），使用时浏览器会出现调试黄条。',
    {
      tabId: z.number().int(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      deviceScaleFactor: z.number().optional().describe('DPR，默认 1'),
      mobile: z.boolean().optional().describe('是否移动端模式，默认 false'),
      userAgent: z.string().optional().describe('可选自定义 UA'),
      reset: z.boolean().optional().describe('true=清除覆盖'),
    },
    async (args) => {
      if (args.userAgent) {
        await cdp.command(args.tabId, 'Network.setUserAgentOverride', { userAgent: args.userAgent });
      }
      if (args.reset) {
        await cdp.command(args.tabId, 'Emulation.clearDeviceMetricsOverride');
        return { content: [{ type: 'text', text: '已清除视口覆盖' }] };
      }
      await cdp.command(args.tabId, 'Emulation.setDeviceMetricsOverride', {
        width: args.width ?? 1280,
        height: args.height ?? 720,
        deviceScaleFactor: args.deviceScaleFactor ?? 1,
        mobile: args.mobile ?? false,
      });
      return { content: [{ type: 'text', text: '视口已覆盖（CDP）' }] };
    },
  );
}
