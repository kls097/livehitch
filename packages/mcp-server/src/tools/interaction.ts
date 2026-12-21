/**
 * 页面交互高层工具：click / fill / press_key。
 * 原生实现：chrome.scripting 注入脚本操作 DOM（合成事件 + 表单协议），
 * 不触发 chrome.debugger，不出调试黄条。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WsBridge } from '../ws-bridge.js';

export function registerInteractionTools(server: McpServer, bridge: WsBridge) {
  server.tool(
    'click_element',
    '用 CSS 选择器点击元素（原生 chrome.scripting，不出调试黄条）。内部：滚动到可见 -> 派发 pointerdown/mousedown/mouseup/click 事件序列；右键派发 contextmenu。',
    {
      tabId: z.number().int(),
      selector: z.string().describe('CSS 选择器'),
      button: z.enum(['left', 'right', 'middle']).optional().describe('默认 left'),
      clickCount: z.number().int().positive().optional().describe('点击次数，默认 1'),
    },
    async (args) => {
      const res = await bridge.request<{ clicked: string; at: string }>('click_native', {
        tabId: args.tabId,
        selector: args.selector,
        button: args.button ?? 'left',
        clickCount: args.clickCount ?? 1,
      });
      return { content: [{ type: 'text', text: `已点击 ${res.clicked} @${res.at}` }] };
    },
  );

  server.tool(
    'fill_input',
    '向表单输入填充文本（先清空再输入；原生 chrome.scripting，不出调试黄条）。适用于 input/textarea/select/contenteditable。用原生 value setter + input/change 事件，主流框架（React/Vue）可识别；pressEnter 派发 Enter 键事件，若页面未接管且元素在 form 内则补一次表单提交。',
    {
      tabId: z.number().int(),
      selector: z.string(),
      value: z.string().describe('要填入的文本'),
      pressEnter: z.boolean().optional().describe('填完后是否按回车，默认 false'),
    },
    async (args) => {
      const res = await bridge.request<{ filled: string; chars: number }>('fill_native', {
        tabId: args.tabId,
        selector: args.selector,
        value: args.value,
        pressEnter: args.pressEnter === true,
      });
      return { content: [{ type: 'text', text: `已填入 ${res.chars} 个字符到 ${res.filled}` }] };
    },
  );

  server.tool(
    'press_key',
    '模拟按键/组合键（原生 chrome.scripting 合成 KeyboardEvent，不出调试黄条）。如 "Enter"、"Tab"、"Escape"、"Control+a"。注意：合成事件只触发页面监听器，不产生真实文字输入/系统快捷键行为；要输入内容请用 fill_input。',
    {
      tabId: z.number().int(),
      keys: z.string().describe('按键，组合用 + 连接，如 "Control+c"、"Enter"'),
    },
    async (args) => {
      const res = await bridge.request<{ pressed: string; target?: string; note?: string }>('press_native', {
        tabId: args.tabId,
        keys: args.keys,
      });
      return {
        content: [{
          type: 'text',
          text: `已按键 ${res.pressed}（目标 ${res.target ?? '?'}）。${res.note ?? ''}`,
        }],
      };
    },
  );
}
