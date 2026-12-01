#!/usr/bin/env node
// 换代自查标记落盘回归（P1-selfreview-persist，2026-11-30）
//
// 现象：04:00 rotateSessionContext 设了 pendingSelfReview（换代后首次自然醒给一句「刚换了会话，
// 自己翻翻记忆」），但 saveSocialV2State 是字段白名单，漏了这个字段 → social-v2.json 里没有；
// 进程一重启标记就丢，她 07:00 首醒没有提示、也不去查记忆（管理员反馈的「换代后不查记忆」）。
// 另一个隐患：takeSelfReviewLine 在 dry 预览时也会消费标记（预览接口/nightly-audit 每天 04:10 调）
// → 真唤醒前提示被预览吃掉。代码现在已支持 dry 只读，本测试一起锁住。
//
// 覆盖：
//   1. rotate → save → 模拟重启 load → 首醒 prompt 含「刚换了会话」提示，消费一次后清掉并落盘；
//   2. dry 构建 prompt 只读不清（标记仍在）；非 dry 才消费；
//   3. save/load 白名单序列化/反序列化幂等；旧 state 缺字段默认 false/0 不报错；
//   4. 真实 state 副本生产态验收：当前文件确实没有该字段（根因证据）→ 标记写入后能在文件里看到、
//      再 load 回来；消费后落盘为 false。全程只碰副本，不碰 live state、不调 live dry。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };
const GROUP = 'group:456';
const OWNER = '1000000001';
const REVIEW_LINE = '【刚醒，脑子还有点迷糊】';

async function makeHarness({ savedSocial = null, groups = ['456'], ownerQQ = OWNER } = {}) {
  const h = await bridgeHarness({
    config: {
      ownerQQ,
      allow: { private: [ownerQQ], groups },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
    },
    files: savedSocial ? { 'state/social-v2.json': savedSocial } : {},
  });
  h.setMode('reserved2');
  h.setReady(true);
  return h;
}
const readStateFile = (h) => JSON.parse(fs.readFileSync(path.join(h.temp, 'state/social-v2.json'), 'utf8'));

// ── 1. rotate → save → 模拟重启 load → 首醒 prompt 含提示并消费一次 ────────────
{
  const h = await makeHarness();
  let saved = null;
  try {
    h.state.sessions[GROUP] = 'session-old-1';
    const rotated = await h.rotateSessionContext(GROUP, { reason: 'test' });
    assert.equal(rotated.ok, true, `换代应成功：${JSON.stringify(rotated)}`);
    const st = h.getSocialV2State(GROUP);
    assert.equal(st.pendingSelfReview, true, '换代后内存标记应为 true');
    assert.ok(Number(st.resetMarkedAt) > 0, 'resetMarkedAt 应有时间戳');
    saved = readStateFile(h);
    assert.equal(saved.conversations[GROUP].pendingSelfReview, true, '换代后保存的文件里必须有 pendingSelfReview:true');
    assert.ok(Number(saved.conversations[GROUP].resetMarkedAt) > 0, '文件里 resetMarkedAt 也要有');
  } finally { await h.close(); }

  // 模拟重启：用换代后落盘的文件重新加载（此时还没消费标记）
  const h2 = await makeHarness({ savedSocial: saved });
  try {
    const st2 = h2.getSocialV2State(GROUP);
    assert.equal(st2.pendingSelfReview, true, '重启 load 后 pendingSelfReview 必须还在');
    const prompt1 = h2.buildWakePromptV2(GROUP, 'diary', 0, [], { dry: false });
    assert.ok(prompt1.includes(REVIEW_LINE), '首醒 prompt 应包含「刚换了会话/刚醒」提示');
    assert.equal(st2.pendingSelfReview, false, '真实唤醒后标记应被消费');
    assert.equal(readStateFile(h2).conversations[GROUP].pendingSelfReview, false, '消费后应落盘为 false');
    const prompt2 = h2.buildWakePromptV2(GROUP, 'diary', 0, [], { dry: false });
    assert.equal(prompt2.includes(REVIEW_LINE), false, '第二次唤醒不应再出现换代提示');
    ok('rotate → save → 模拟重启 load：pendingSelfReview 在文件里、首醒 prompt 含「刚换了会话」提示，消费一次后清掉并落盘');
  } finally { await h2.close(); }
}

// ── 2. dry 只读不清；非 dry 才消费 ──────────────────────────────────────────
{
  const h = await makeHarness();
  try {
    const st = h.getSocialV2State(GROUP);
    st.pendingSelfReview = true;
    st.resetMarkedAt = Date.now() - 1000;
    h.saveSocialV2State();
    const dryPrompt = h.buildWakePromptV2(GROUP, 'diary', 0, [], { dry: true });
    assert.ok(dryPrompt.includes(REVIEW_LINE), 'dry 预览也应看到换代提示（只是不消费）');
    assert.equal(st.pendingSelfReview, true, 'dry 构建后标记必须仍在');
    assert.equal(readStateFile(h).conversations[GROUP].pendingSelfReview, true, 'dry 构建不应把标记改成 false');
    // takeSelfReviewLine 直接 dry 也不清
    const lineDry = h.takeSelfReviewLine(GROUP, { dry: true });
    assert.ok(lineDry.includes(REVIEW_LINE));
    assert.equal(st.pendingSelfReview, true, 'takeSelfReviewLine(dry:true) 不清标记');
    // 非 dry 消费
    const lineReal = h.takeSelfReviewLine(GROUP, { dry: false });
    assert.ok(lineReal.includes(REVIEW_LINE));
    assert.equal(st.pendingSelfReview, false, 'takeSelfReviewLine(dry:false) 才消费');
    assert.equal(readStateFile(h).conversations[GROUP].pendingSelfReview, false, '消费后落盘 false');
    ok('dry 构建/预览只读不清（标记保持 true，文件不变）；只有非 dry 真实唤醒才消费');
  } finally { await h.close(); }
}

// ── 3. 白名单幂等 + 旧 state 兼容 ───────────────────────────────────────────
{
  // 3a. 旧 state 没有字段：load 不报错，默认 false/0；save 后字段出现且为默认值
  const legacy = {
    conversations: {
      [GROUP]: {
        agentToken: 'tok-legacy-1',
        recentMessages: [],
        unread: [],
        wakeConfig: { infinite: true, sleepUntil: null },
      },
    },
  };
  const hOld = await makeHarness({ savedSocial: legacy });
  let savedOld = null;
  try {
    const st = hOld.getSocialV2State(GROUP);
    assert.equal(st.pendingSelfReview, false, '旧 state 缺字段 → 默认 false');
    assert.equal(st.resetMarkedAt, 0, '旧 state 缺字段 → resetMarkedAt 默认 0');
    hOld.saveSocialV2State();
    savedOld = readStateFile(hOld);
    assert.equal(savedOld.conversations[GROUP].pendingSelfReview, false, 'save 后字段应存在且为 false（白名单已补）');
    assert.equal(savedOld.conversations[GROUP].resetMarkedAt, 0);
  } finally { await hOld.close(); }

  // 3b. 真值往返幂等：true + resetMarkedAt 落盘 → load 回来一致
  const h1 = await makeHarness({ savedSocial: savedOld });
  let savedTrue = null;
  try {
    const st = h1.getSocialV2State(GROUP);
    st.pendingSelfReview = true;
    st.resetMarkedAt = 1796000000123;
    h1.saveSocialV2State();
    h1.saveSocialV2State();   // 连续保存不应改变值
    savedTrue = readStateFile(h1);
    assert.equal(savedTrue.conversations[GROUP].pendingSelfReview, true);
    assert.equal(savedTrue.conversations[GROUP].resetMarkedAt, 1796000000123);
  } finally { await h1.close(); }
  const h2 = await makeHarness({ savedSocial: savedTrue });
  try {
    const st = h2.getSocialV2State(GROUP);
    assert.equal(st.pendingSelfReview, true, 'load 回 true');
    assert.equal(st.resetMarkedAt, 1796000000123, 'load 回 resetMarkedAt');
    h2.saveSocialV2State();
    assert.deepEqual(readStateFile(h2).conversations[GROUP].pendingSelfReview, true, '再次 save/load 幂等');
    // 静态核对：白名单确实包含这两个字段（防以后又被删）
    const src = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
    assert.ok(src.includes('pendingSelfReview: st.pendingSelfReview === true'), 'saveSocialV2State 白名单应含 pendingSelfReview');
    assert.ok(src.includes('pendingSelfReview: val.pendingSelfReview === true'), 'loadSocialV2State 应读回 pendingSelfReview');
  } finally { await h2.close(); }
  ok('白名单序列化/反序列化幂等；旧 state 缺字段兼容（false/0、不报错）；静态核对 save/load 都含 pendingSelfReview');
}

// ── 4. 真实 state 副本生产态验收（只碰副本；不用 dry 碰 live）────────────────
{
  const realConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const realSocial = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8'));
  const ownerQQ = String(realConfig.ownerQQ || OWNER);
  const key = `private:${ownerQQ}`;
  const groupKeys = Object.keys(realSocial.conversations || {}).filter((k) => k.startsWith('group:'));
  // 4a. 根因证据：当前 live state 文件（04:00 换代之后）里确实没有 pendingSelfReview 字段
  const before = fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8');
  assert.equal(before.includes('"pendingSelfReview"'), false, '根因：当前 live state 里没有 pendingSelfReview（白名单漏字段）');
  assert.equal(before.includes('"resetMarkedAt"'), true, 'resetMarkedAt 已在白名单（对照）');
  // 4b. 真实副本：标记 → save → 文件可见 → 再 load 仍在 → 首醒消费 → 落盘 false
  const h = await bridgeHarness({
    config: {
      ownerQQ,
      allow: { private: [ownerQQ], groups: groupKeys.map((k) => k.split(':')[1]) },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
    },
    files: { 'state/social-v2.json': realSocial },
  });
  let saved = null;
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const st = h.getSocialV2State(key);
    st.pendingSelfReview = true;
    st.resetMarkedAt = Date.now();
    h.saveSocialV2State();
    saved = readStateFile(h);
    assert.equal(saved.conversations[key].pendingSelfReview, true, '真实副本保存后文件里应出现 pendingSelfReview:true');
    assert.ok(Number(saved.conversations[key].resetMarkedAt) > 0);
    // 其它会话字段不受影响
    for (const gk of groupKeys) assert.ok(saved.conversations[gk], `真实副本其它会话 ${gk} 应保留`);
  } finally { await h.close(); }

  const h2 = await makeHarness({ savedSocial: saved, groups: groupKeys.map((k) => k.split(':')[1]), ownerQQ });
  try {
    const st2 = h2.getSocialV2State(key);
    assert.equal(st2.pendingSelfReview, true, '真实副本 save→load 后标记仍在');
    const prompt = h2.buildWakePromptV2(key, 'diary', 0, [], { dry: false });
    assert.ok(prompt.includes(REVIEW_LINE), '真实副本首醒 prompt 应含换代自查提示');
    assert.equal(st2.pendingSelfReview, false);
    assert.equal(readStateFile(h2).conversations[key].pendingSelfReview, false, '消费后真实副本落盘为 false');
  } finally { await h2.close(); }
  ok('真实 state 副本生产态验收：当前文件无 pendingSelfReview（根因）→ 标记 save 后文件可见 → load 仍在 → 首醒提示消费后落盘 false（全程只碰副本）');
}

console.log(`\n全部通过：${n} 项`);
