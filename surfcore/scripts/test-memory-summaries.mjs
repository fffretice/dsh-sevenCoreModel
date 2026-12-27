// 主题页 ## 摘要 写入工具的纯函数测试；13 个例子都是公开虚构数据，不写用户主题页。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upsertSummary, APPROVED_SUMMARIES } from './memory-apply-summaries.mjs';

const BODY = ['# 示例主题', '', '> 自动整理示例。', '> 可直接修改。', '', '- 旧事实一', '- 旧事实二', '', '## 独立标题', '', '正文保留。', ''].join('\n');
const EXAMPLES = Object.freeze(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`示例主题${String(i + 1).padStart(2, '0')}`, `虚构摘要${String(i + 1).padStart(2, '0')}：仅用于纯函数测试。`])));

test('摘要写入：插在标题/引言之后、事实之前，后续正文和独立标题逐字保留', () => {
  const out = upsertSummary(BODY, '现在用示例版本。');
  assert.match(out, /^# 示例主题\n\n> 自动整理示例。\n> 可直接修改。\n\n## 摘要\n- 现在用示例版本。\n\n- 旧事实一/);
  assert.ok(out.includes('- 旧事实二'));
  assert.ok(out.includes('## 独立标题\n\n正文保留。'));
  assert.equal((out.match(/## 摘要/g) || []).length, 1);
});

test('摘要写入：同一摘要重复两次后正文与首次完全一样；换新摘要保留两条事实和后续标题', () => {
  const once = upsertSummary(BODY, '第一版示例摘要。');
  const twice = upsertSummary(once, '第一版示例摘要。');
  assert.equal(twice, once);
  const changed = upsertSummary(once, '第二版示例摘要。');
  assert.match(changed, /## 摘要\n- 第二版示例摘要。/);
  assert.doesNotMatch(changed, /第一版示例摘要/);
  assert.ok(changed.includes('- 旧事实一\n- 旧事实二\n\n## 独立标题\n\n正文保留。'));
});

test('摘要写入：CRLF 保持；缺摘要正文保留；非规范旧块保守插入；拒绝多行/标题摘要', () => {
  const crlf = BODY.replace(/\n/g, '\r\n');
  const out = upsertSummary(crlf, 'CRLF 示例摘要。');
  assert.ok(out.includes('\r\n## 摘要\r\n- CRLF 示例摘要。\r\n\r\n- 旧事实一'));
  assert.ok(out.includes('- 旧事实一\r\n- 旧事实二\r\n\r\n## 独立标题'));
  const noHead = '# 示例主题\n\n- 旧事实一\n- 旧事实二\n';
  assert.ok(upsertSummary(noHead, '缺省示例摘要。').includes('- 旧事实一\n- 旧事实二'));
  const weird = '# 示例主题\n\n## 摘要\n\n- 旧事实一\n\n## 独立标题\n\n正文保留。\n';
  const kept = upsertSummary(weird, '保守示例摘要。');
  assert.ok(kept.includes('- 旧事实一') && kept.includes('正文保留。') && kept.includes('## 独立标题'));
  assert.throws(() => upsertSummary(BODY, '第一行\n## 注入标题'), /单行/);
});

test('默认批准清单为零；13 个公开虚构例子长度合规、无长号码且不随包写入', () => {
  assert.equal(Object.keys(APPROVED_SUMMARIES).length, 0, '默认批准清单必须为空');
  assert.equal(Object.keys(EXAMPLES).length, 13);
  for (const [name, text] of Object.entries(EXAMPLES)) {
    assert.ok(text.length >= 10 && text.length <= 90, `${name} 摘要长度异常：${text.length}`);
    assert.doesNotMatch(text, /\d{8,}/, `${name} 摘要不应含长数字：${text}`);
  }
});
