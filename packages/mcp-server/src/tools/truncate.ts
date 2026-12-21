/**
 * 内容截断 / 分页工具。
 *
 * 背景：get_page_content / evaluate_script 等通过 Runtime.evaluate +
 * returnByValue 一次性返回整页 HTML 或对象序列化结果，常达数 MB。
 * 整条链路（WS 帧 → JSON.parse → JSON.stringify → MCP text content → stdio）
 * 任何一环都可能因超大 payload 超时或爆掉。
 *
 * 统一在 server 侧做截断 + 分页，限制单次返回体积，
 * 超长时末尾追加"已截断"提示，并支持 offset 翻页。
 */

/** 文本类内容（HTML / innerText）默认上限：约 3 万字符。 */
export const MAX_CONTENT_CHARS = 30_000;
/** 结构化内容（如 interactive elements 数组）上限：每条更小，可放宽到 5 万字符。 */
export const MAX_STRUCTURED_CHARS = 50_000;

export interface TruncateResult {
  /** 切片后的文本（不含提示）。 */
  text: string;
  /** 原始全长。 */
  total: number;
  /** 本次是否发生了截断（含因 offset>0 只取了片段的情况）。 */
  truncated: boolean;
  /** 本次起始字符偏移。 */
  offset: number;
  /** 本次返回的字符数。 */
  shown: number;
  /** 是否还有后续片段可翻页获取。 */
  hasMore: boolean;
}

/**
 * 按 offset/maxLen 切片。纯计算，不改写文本、不加提示。
 */
export function sliceText(
  text: string,
  opts: { maxLen?: number; offset?: number } = {},
): TruncateResult {
  const maxLen = Math.max(1, opts.maxLen ?? MAX_CONTENT_CHARS);
  const offset = Math.max(0, opts.offset ?? 0);
  const total = text.length;

  if (offset >= total) {
    return { text: '', total, truncated: offset > 0, offset, shown: 0, hasMore: false };
  }
  const slice = text.slice(offset, offset + maxLen);
  const hasMore = offset + slice.length < total;
  return {
    text: slice,
    total,
    truncated: slice.length < total,
    offset,
    shown: slice.length,
    hasMore,
  };
}

/**
 * 生成"已截断"末尾提示，便于上层追加。
 */
export function truncationHint(r: TruncateResult): string {
  if (!r.truncated) return '';
  const nextOffset = r.offset + r.shown;
  if (r.hasMore) {
    return `\n\n…[已截断：显示 ${r.offset}~${nextOffset} / 共 ${r.total} 字符，可用 offset=${nextOffset} 继续获取后续内容]`;
  }
  if (r.offset > 0) {
    return `\n\n…[分页片段：显示 ${r.offset}~${nextOffset} / 共 ${r.total} 字符，已是最后一段]`;
  }
  return `\n\n…[已截断：共 ${r.total} 字符，仅显示前 ${r.shown} 字符]`;
}

/**
 * 一步到位：切片 + 追加末尾提示，返回可直接放进 MCP text content 的字符串。
 * 不超长时原样返回。
 */
export function applyContentLimit(
  text: string,
  opts: { maxLen?: number; offset?: number } = {},
): string {
  const r = sliceText(text, opts);
  if (!r.truncated) return text;
  return r.text + truncationHint(r);
}
