/**
 * 截断 / 分页逻辑的冒烟测试（不依赖扩展，纯本地逻辑验证）。
 * 直接 import 构建产物 dist/tools/truncate.js。
 *
 * 运行：node smoke-truncate.mjs
 */
import {
  sliceText,
  truncationHint,
  applyContentLimit,
  MAX_CONTENT_CHARS,
} from './packages/mcp-server/dist/tools/truncate.js';

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
}

console.log('=== 1. sliceText 基础切片 ===');
{
  const text = 'a'.repeat(100);
  const r = sliceText(text, { maxLen: 30, offset: 0 });
  ok('total 正确', r.total === 100);
  ok('shown 正确', r.shown === 30);
  ok('truncated=true', r.truncated === true);
  ok('hasMore=true', r.hasMore === true);
  ok('text 长度=30', r.text.length === 30);
}

console.log('=== 2. sliceText 翻页 offset ===');
{
  const text = 'a'.repeat(100);
  const r1 = sliceText(text, { maxLen: 30, offset: 30 });
  ok('offset=30 shown=30', r1.shown === 30);
  ok('offset=30 hasMore=true', r1.hasMore === true);
  const r2 = sliceText(text, { maxLen: 30, offset: 60 });
  ok('offset=60 shown=30', r2.shown === 30);
  const r3 = sliceText(text, { maxLen: 30, offset: 90 });
  ok('offset=90 shown=10（剩余）', r3.shown === 10);
  ok('offset=90 hasMore=false', r3.hasMore === false);
}

console.log('=== 3. sliceText offset 越界 ===');
{
  const text = 'abc';
  const r = sliceText(text, { maxLen: 30, offset: 999 });
  ok('越界 text 为空', r.text === '');
  ok('越界 shown=0', r.shown === 0);
  ok('越界 hasMore=false', r.hasMore === false);
}

console.log('=== 4. sliceText 未超长不截断 ===');
{
  const text = 'short';
  const r = sliceText(text, { maxLen: 30, offset: 0 });
  ok('truncated=false', r.truncated === false);
  ok('hasMore=false', r.hasMore === false);
  ok('text 原样', r.text === 'short');
}

console.log('=== 5. truncationHint 提示文案 ===');
{
  const text = 'a'.repeat(100);
  const r = sliceText(text, { maxLen: 30, offset: 0 });
  const hint = truncationHint(r);
  ok('首段提示含 offset=30', hint.includes('offset=30') && hint.includes('共 100'));
  ok('首段提示含"继续获取"', hint.includes('继续获取'));

  const rLast = sliceText(text, { maxLen: 30, offset: 90 });
  const hintLast = truncationHint(rLast);
  ok('末段提示含"最后一段"', hintLast.includes('最后一段'));
}

console.log('=== 6. applyContentLimit 集成（不超长原样返回）===');
{
  const text = 'short text';
  const out = applyContentLimit(text, { maxLen: 30 });
  ok('不超长原样', out === text);
}

console.log('=== 7. applyContentLimit 集成（超长追加提示）===');
{
  const text = 'x'.repeat(100);
  const out = applyContentLimit(text, { maxLen: 30 });
  ok('含 30 个 x', out.startsWith('x'.repeat(30)));
  ok('含截断提示', out.includes('已截断'));
  ok('总长 > 30（含提示）', out.length > 30);
}

console.log('=== 8. applyContentLimit 默认上限 MAX_CONTENT_CHARS ===');
{
  const big = 'y'.repeat(MAX_CONTENT_CHARS + 5000);
  const out = applyContentLimit(big); // 不传 maxLen，用默认
  ok('默认上限截断到 MAX_CONTENT_CHARS', out.slice(0, MAX_CONTENT_CHARS) === 'y'.repeat(MAX_CONTENT_CHARS));
  ok('含截断提示', out.includes('已截断'));
}

console.log('=== 9. applyContentLimit 翻页拼接可还原（分片连续）===');
{
  const text = '0123456789'.repeat(10); // 100 字符
  const all = [];
  let offset = 0;
  for (;;) {
    const part = applyContentLimit(text, { maxLen: 25, offset });
    // 去掉提示部分：提示以 \n\n… 开头
    const cut = part.includes('\n\n…') ? part.slice(0, part.indexOf('\n\n…')) : part;
    all.push(cut);
    offset += cut.length;
    if (offset >= text.length) break;
  }
  const restored = all.join('');
  ok('分片拼回完整', restored === text);
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
