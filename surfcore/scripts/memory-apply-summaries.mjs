#!/usr/bin/env node
/**
 * 主题页 `## 摘要` 写入工具（纯函数 + 可选批准清单）。
 * 默认批准清单为空；不读取真实角色、不写用户主题页、不做工作区探测。
 * 摘要必须是单行文本；只替换本工具固定格式中紧跟 `## 摘要` 的一条摘要项目行，
 * 其余正文（含空行与后续二级标题）逐字保留。
 */
export const APPROVED_SUMMARIES = Object.freeze({});

function assertSummary(summary) {
  if (typeof summary !== 'string' || !summary.trim() || /[\r\n]/.test(summary) || /^\s*#/.test(summary)) {
    throw new TypeError('摘要必须是非空单行文本，不能包含换行或标题');
  }
}

/** 在标题+引言之后插入/替换 `## 摘要` 段；只替换固定格式的单行摘要项，不改其余正文。 */
export function upsertSummary(body, summary) {
  assertSummary(summary);
  const old = String(body ?? '');
  const nl = old.includes('\r\n') ? '\r\n' : '\n';
  const lines = old.split(/\r?\n/);
  const heading = lines.findIndex((l) => /^## 摘要\s*$/.test(l));
  if (heading >= 0) {
    const next = lines[heading + 1];
    if (next !== undefined && /^- /.test(next)) {
      lines[heading + 1] = `- ${summary}`;
      return lines.join(nl);
    }
    // 旧块非规范：保守插入规范块，不删除或误吞后续内容。
    const block = ['## 摘要', `- ${summary}`, ''];
    return [...lines.slice(0, heading), ...block, ...lines.slice(heading)].join(nl);
  }
  let i = 0;
  if (/^# /.test(lines[0] || '')) i = 1;
  while (i < lines.length && (lines[i].trim() === '' || lines[i].startsWith('>'))) i += 1;
  const block = ['## 摘要', `- ${summary}`, ''];
  return [...lines.slice(0, i), ...block, ...lines.slice(i)].join(nl);
}

const isDirectRun = (() => {
  try { return process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]; } catch { return false; }
})();
if (isDirectRun) {
  console.log('默认批准清单为空：不读取用户主题页，也不写入任何内容。请在调用方显式传入摘要。');
}
