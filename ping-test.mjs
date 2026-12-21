import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const t = new StdioClientTransport({ command: 'node', args: ['packages/mcp-server/dist/index.js', '--ws-port', '9223'] });
const c = new Client({ name: 'ping', version: '0.0.0' });
await c.connect(t);
await new Promise(r => setTimeout(r, 2000));
console.log('=== ping（探测扩展是否响应）===');
try {
  const r = await c.callTool({ name: 'list_tabs', arguments: {} });
  const tabs = JSON.parse(r.content?.[0]?.text || '[]');
  console.log(`✓ 扩展响应！${Array.isArray(tabs) ? tabs.length : 0} 个标签页`);
} catch (e) {
  console.log('✗ 无响应:', e.message.slice(0, 150));
}
await c.close();
process.exit(0);
