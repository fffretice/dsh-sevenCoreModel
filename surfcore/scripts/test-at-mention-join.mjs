#!/usr/bin/env node
// P1-phase1 回归：@ 段文本拼接分隔符（@某人正文 → @某人 正文），正文不丢。
// 只测 segmentsToText 文本拼接 + 下游 environmentSummaryText/stripTeachingMentions/深判脱敏视图。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { initExperienceCore, resetExperienceCore } from '../src/experience-core.js';

const AT = Date.parse('2026-11-27T02:30:00+08:00');
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const vmDate = () => class extends Date { constructor(...a) { if (!a.length) super(AT); else super(...a); } static now() { return AT; } };
const h = await bridgeHarness({ config: { ownerQQ: 1000000001, allow: { private: ['1000000001'], groups: ['1000000004'] }, socialV2: { tokenGuard: { enabled: false } }, perception: { environmentTimeline: { stateHeader: { enabled: false } } } }, files: {}, globals: { Date: vmDate(), Math: Object.create(Math) } });
const ownerNames = ['角色·管理员', '角色', '角色', '旧名', 'deepseek'];
try {
  const nameResolve = async (qq) => (String(qq) === 'all' ? null : (String(qq) === '777' ? '角色' : null));
  // 1) at + text 无空格连写：拼接后补分隔符，正文完整；@ 片段本身仍是 @昵称
  const plain = await h.segmentsToText([
    { type: 'at', data: { qq: '777' } },
    { type: 'text', data: { text: '以后按这个格式回' } },
  ], { resolveAtName: nameResolve, includeReply: false });
  assert.equal(plain, '@角色 以后按这个格式回');
  assert.ok(plain.includes('以后按这个格式回'), '正文完整');
  // 2) 纯 @：trim 后只剩 @名字（格式不变）
  assert.equal(await h.segmentsToText([{ type: 'at', data: { qq: '777' } }], { resolveAtName: nameResolve }), '@角色');
  // 3) 解析不到昵称 → @QQ号 格式不变 + 分隔符
  assert.equal(await h.segmentsToText([{ type: 'at', data: { qq: '123456789' } }, { type: 'text', data: { text: '你好' } }], { resolveAtName: nameResolve }), '@123456789 你好');
  // 4) @全体成员 + 正文
  assert.equal(await h.segmentsToText([{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: '今晚八点开黑' } }], { resolveAtName: nameResolve }), '@全体成员 今晚八点开黑');
  // 5) 非 at 段不受影响（纯文本、图片、引用）
  assert.equal(await h.segmentsToText([{ type: 'text', data: { text: '普通文本' } }]), '普通文本');
  assert.equal(await h.segmentsToText([{ type: 'at', data: { qq: '777' } }, { type: 'image', data: { subType: 0 } }], { resolveAtName: nameResolve }), '@角色 [图片]');
  // 6) 真实 @ 消息（含无空格连写）拼接后正文完整
  const realCases = [
    ['角色', '以后按这个格式回'],
    ['角色·管理员', '贤惠是什么词'],
    ['群友A', '该教育一下小孩了'],
  ];
  for (const [name, body] of realCases) {
    const p = await h.segmentsToText([{ type: 'at', data: { qq: '777' } }, { type: 'text', data: { text: body } }], { resolveAtName: async () => name, includeReply: false });
    assert.equal(p, `@${name} ${body}`);
    // 下游摘要/教学守卫不再吞正文（真实 bridge 函数）
    assert.ok(h.environmentSummaryText(p).includes(body.slice(0, 6)), `environmentSummaryText 保留正文：${body}`);
    assert.ok(h.stripTeachingMentions(p, ownerNames).includes(body), `stripTeachingMentions 保留正文：${body}`);
  }
} finally { await h.close(); }

// 7) 深判脱敏视图：由新 plain 组成的 after 文本，prompt 里正文仍在
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-join-'));
  fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
  const plain = '@角色 以后按这个格式回';
  const rec = {
    id: 'at-join', kind: 'self', experienceType: 'episodic', at: AT,
    env: { key: 'private:owner', platform: 'qq', visibility: 'private', people: [], selfNames: ['小柒'] },
    action: { type: 'speak', steps: [{ type: 'speak', what: '嗨' }] },
    context: { before: [], after: [{ at: AT + 1000, personId: 'p', name: '管理员', text: plain, isSelf: false }] },
    outcome: { goalReached: null, feedback: { direct: true, valence: 0, type: 'ambiguous', evidence: [], confidence: 0.3, judge: 'pending_deep' }, cost: {} },
    schema: { status: 'pending', text: '', updatedAt: AT }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: AT,
  };
  fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), JSON.stringify(rec) + '\n');
  resetExperienceCore();
  const core = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
  core.getStats();
  const p = core.buildDeepJudgePrompt(core.deepJudgeCandidates()[0]);
  assert.ok(`${p.system}\n${p.user}`.includes('以后按这个格式回'), '深判 prompt 正文不再被 @\\S+ 吞掉');
  resetExperienceCore();
}
// 8) 句尾 @昵称（复审 P2）：谢谢 @角色 / 谢谢@角色 / 纯 @张三 / 正文@张三 都要掩掉，正文保留
{
  const cases = [
    { after: '谢谢 @角色', keep: '谢谢', mustNot: '@角色' },
    { after: '谢谢@角色', keep: '谢谢', mustNot: '@角色' },
    { after: '@张三', keep: '', mustNot: '@张三' },
    { after: '正文@张三', keep: '正文', mustNot: '@张三' },
    { after: '@角色 以后按这个格式回', keep: '以后按这个格式回', mustNot: '@角色' },
    { after: '@角色以后按这个格式回', keep: '以后按这个格式回', mustNot: null },  // 历史无空格：至少正文不能丢
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-tail-'));
    fs.mkdirSync(path.join(dir, 'experience'), { recursive: true });
    const rec = {
      id: 'tail', kind: 'self', experienceType: 'episodic', at: AT,
      env: { key: 'private:owner', platform: 'qq', visibility: 'private', people: [], selfNames: ['小柒'] },
      action: { type: 'speak', steps: [{ type: 'speak', what: '嗨' }] },
      context: { before: [], after: [{ at: AT + 1000, personId: 'p', name: '管理员', text: c.after, isSelf: false }] },
      outcome: { goalReached: null, feedback: { direct: true, valence: 0, type: 'ambiguous', evidence: [], confidence: 0.3, judge: 'pending_deep' }, cost: {} },
      schema: { status: 'pending', text: '', updatedAt: AT }, status: 'finalized', judge: 'pending_deep', deepJudgeStatus: 'pending', updatedAt: AT,
    };
    fs.writeFileSync(path.join(dir, 'experience', 'records.jsonl'), JSON.stringify(rec) + '\n');
    resetExperienceCore();
    const core = initExperienceCore({ cfg: { enabled: true, mode: 'shadow', envs: [], api: { apiKey: 'x' }, deepJudge: { autoRun: false } }, paths: { stateDir: dir }, log: () => {}, now: () => AT });
    core.getStats();
    const promptText = (() => { const p = core.buildDeepJudgePrompt(core.deepJudgeCandidates()[0]); return `${p.system}\n${p.user}`; })();
    if (c.keep) assert.ok(promptText.includes(c.keep), `句尾 @ 场景正文保留：${c.after}`);
    if (c.mustNot) assert.equal(promptText.includes(c.mustNot), false, `句尾 @ 昵称要掩掉：${c.after}`);
    resetExperienceCore();
  }
}
ok('@ 修复回归：@片段格式不变、文本拼接补分隔符、真实无空格连写正文完整；句尾 @昵称也掩掉且不吞正文；下游摘要/教学/深判一致');
console.log(`\n全部通过：${n} 项`);
