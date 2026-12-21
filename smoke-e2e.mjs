/**
 * 端到端冒烟测试（需要浏览器扩展在线）。
 * 覆盖本轮优化：
 *   A. get_page_content / evaluate_script 截断 + 分页
 *   B. navigate 真正等待加载（waitUntil）
 *   C. 连接韧性（main 心跳由 server 内部自动跑，这里用 ping 探测 + 重复 list_tabs 间接验证健康）
 *
 * 运行：node smoke-e2e.mjs
 *
 * 选择目标标签页：优先用 about:blank；若没有则取第一个标签页做 evaluate 注入测试，
 * navigate 测试导航到 about:blank（安全、无副作用）。
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const t = new StdioClientTransport({
  command: 'node',
  args: ['packages/mcp-server/dist/index.js', '--ws-port', '9223'],
});
const c = new Client({ name: 'smoke-e2e', version: '0.0.0' });
await c.connect(t);
await new Promise((r) => setTimeout(r, 2500)); // 等扩展 WS 连上

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};
const call = async (name, args) => {
  const r = await c.callTool({ name, arguments: args });
  return r.content?.[0]?.text ?? '';
};

// 选目标标签页
const tabsRaw = await call('list_tabs', {});
const tabs = JSON.parse(tabsRaw || '[]');
if (!tabs.length) { console.log('无可用标签页，终止'); process.exit(1); }
let target = tabs.find((x) => x.url === 'about:blank') || tabs[0];
console.log(`目标标签页 tabId=${target.tabId} url=${target.url}`);

// ============================================================
console.log('\n=== A1. evaluate_script 截断（注入 10 万字符）===');
{
  // 生成 100000 字符返回
  const expr = `(() => { const s = 'abcdefghij'.repeat(10000); return { len: s.length, data: s }; })()`;
  const r1 = await call('evaluate_script', { tabId: target.tabId, expression: expr, maxLen: 5000 });
  ok('超长返回被截断', r1.includes('已截断'), `len=${r1.length}`);
  // total 是 JSON 序列化后总长（含 len 字段 + JSON 结构），应略大于 data 本身的 100000
  ok('提示含字符总数（序列化后 > 10 万）', /共 1\d{5} 字符/.test(r1), `r1末尾=${r1.slice(-60)}`);
  ok('返回体 < 上限+提示', r1.length < 6000);
  ok('缩进已去除（无连续两个空格的缩进）', !/\n  "/.test(r1));
}

console.log('\n=== A2. evaluate_script 分页（offset 翻页）===');
{
  const expr = `'PAGE'.repeat(10)`; // 40 字符，分两页取
  const r1 = await call('evaluate_script', { tabId: target.tabId, expression: expr, maxLen: 25, offset: 0 });
  ok('第一页含截断提示', r1.includes('已截断') && r1.includes('offset=25'));
  const r2 = await call('evaluate_script', { tabId: target.tabId, expression: expr, maxLen: 25, offset: 25 });
  ok('第二页含"最后一段"', r2.includes('最后一段'));
}

console.log('\n=== A3. evaluate_script 不超长原样返回（无提示）===');
{
  const expr = `'hello'`;
  const r = await call('evaluate_script', { tabId: target.tabId, expression: expr });
  ok('短返回无截断提示', !r.includes('已截断'));
  ok('值正确', r.includes('hello'));
}

console.log('\n=== A4. get_page_content 截断 + 分页 ===');
{
  // 在 about:blank 注入超长 body 再取 html
  await call('evaluate_script', {
    tabId: target.tabId,
    expression: `document.body.innerHTML = '<p>' + 'X'.repeat(80000) + '</p>'`,
  });
  const html1 = await call('get_page_content', { tabId: target.tabId, format: 'html', maxLen: 5000 });
  ok('页面 HTML 被截断', html1.includes('已截断'), `len=${html1.length}`);
  ok('提示含 offset=5000', html1.includes('offset=5000'));
  const html2 = await call('get_page_content', { tabId: target.tabId, format: 'html', maxLen: 5000, offset: 5000 });
  ok('第二页非空', html2.length > 0);
}

console.log('\n=== B. navigate waitUntil 真正等待 ===');
{
  const res = await call('navigate', { tabId: target.tabId, url: 'about:blank', waitUntil: 'load' });
  let parsed;
  try { parsed = JSON.parse(res); } catch { parsed = {}; }
  ok('导航无 errorText', !parsed.errorText);
  ok('返回含 waitUntil 字段', parsed.waitUntil === 'load');
  ok('返回含 waitOk 标志', parsed.waitOk === true, `waitOk=${parsed.waitOk}`);
  ok('返回含 summary', typeof parsed.summary === 'string');
}

console.log('\n=== C1. ping 探测（心跳用的同一通道）===');
{
  // navigate 之后再 ping，确认连接仍健康（心跳通道复用）
  const r = await call('list_tabs', {});
  const ts = JSON.parse(r || '[]');
  ok('ping 通道健康（list_tabs 仍可用）', Array.isArray(ts) && ts.length > 0);
}

console.log('\n=== C2. 连续多次调用稳定性 ===');
{
  let errs = 0;
  for (let i = 0; i < 5; i++) {
    try { await call('list_tabs', {}); } catch { errs++; }
  }
  ok('连续 5 次 list_tabs 无错误', errs === 0, `errs=${errs}`);
}

// 清理：恢复目标页 body
await call('evaluate_script', { tabId: target.tabId, expression: `document.body.innerHTML = ''` });

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
await c.close();
process.exit(fail === 0 ? 0 : 1);
