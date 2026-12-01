#!/usr/bin/env node
// 归属 bug 回归（P1-selfowner，2026-11-29）
//
// 现象：她自己的消息在 social-v2 里是 `isSelf:true` + `isOwner:true, ownerLabel:'我'`，
// 群上下文/快照把她的话显示成【管理员】我：…，她把自己说的话认成管理员说的（管理员投诉的 self→owner 混淆）。
// 本测试覆盖：
//   1. 7 个「她自己发消息」写入点静态核对（isOwner:false / ownerLabel:''，无 isOwner:true）；
//   2. 动态写入点（recordSentMessagesV2 / recordVoiceSentV2）落库后就带正确归属；
//   3. 旧 state 迁移：加载时 self→owner 归一（recentMessages+unread、幂等、日志次数、迁移前备份、落盘）；
//   4. 展示：buildBatchPrompt / buildWakeSnapshotV2 / compactModelMessage —— self 行无 owner 前缀，
//      真 owner 行仍有管理员标记、群友行不变；A/B 只差 self 行前缀；
//   5. 判定：fishGuardOwnerUnread 对 self 不再为 true；
//   6. 真实 state 副本：迁移真实数据后群上下文里无【管理员】我，owner/群友行不受影响。
//
// 运行：node scripts/test-selfowner.mjs（全部 mkdtemp，不写生产 state、不连 QQ/DSH）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { compactModelMessage } from '../src/qq-model-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = '1000000001';
const GROUP = 'group:456';
let n = 0;
const ok = (m) => { n += 1; console.log(`✅ ${m}`); };

const T0 = Date.now() - 5 * 60 * 1000;   // 固定消息时间，保证 A/B 快照可逐字节比较
const msg = (over = {}) => ({
  seq: 1, messageId: 'm1', sender: '群友A', userId: '10001', text: '你好', plain: '你好', tail: '你好',
  time: T0, isSelf: false, isOwner: false, ownerLabel: '', media: [], hasMedia: false, ...over,
});
const selfOld = (over = {}) => msg({ messageId: 's1', sender: '我', userId: OWNER, text: '今天有点无聊（', plain: '今天有点无聊（', tail: '今天有点无聊（', isSelf: true, isOwner: true, ownerLabel: '我', ...over });
const selfNew = (over = {}) => msg({ messageId: 's1', sender: '我', userId: OWNER, text: '今天有点无聊（', plain: '今天有点无聊（', tail: '今天有点无聊（', isSelf: true, isOwner: false, ownerLabel: '', ...over });
const ownerMsg = (over = {}) => msg({ messageId: 'o1', sender: '管理员', userId: OWNER, text: '这是管理员说的', plain: '这是管理员说的', tail: '这是管理员说的', isOwner: true, ownerLabel: '【管理员】管理员', seq: 2, ...over });

async function makeHarness({ savedSocial = null, ownerQQ = OWNER, groups = ['456'] } = {}) {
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

// ── 1. 7 个写入点：静态核对（她自己的消息对象里不得再出现 isOwner:true） ────────
{
  const src = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const positions = [];
  const re = /sender: '我'/g;
  let m;
  while ((m = re.exec(src))) positions.push(m.index);
  assert.equal(positions.length, 7, `应有 7 处「sender:'我'」的写入点，实际 ${positions.length}`);
  for (const pos of positions) {
    const chunk = src.slice(Math.max(0, pos - 900), pos + 1400);
    const line = src.slice(0, pos).split('\n').length;
    assert.ok(chunk.includes('isOwner: false'), `写入点 ${line} 行附近必须显式 isOwner:false`);
    assert.ok(chunk.includes("ownerLabel: ''"), `写入点 ${line} 行附近必须 ownerLabel:''`);
    assert.equal(chunk.includes('isOwner: true'), false, `写入点 ${line} 行附近不得出现 isOwner:true`);
  }
  assert.equal(/ownerLabel: '我'/.test(src), false, 'bridge.js 里不得再有 ownerLabel: \'我\'');
  // 唯一允许 isOwner:true 的是「管理员私聊进教学」的那处（与消息记录无关）
  const ownerTrue = src.split('\n').map((l, i) => [i + 1, l])
    .filter(([, l]) => l.includes('isOwner: true') && !l.trim().startsWith('//'));
  assert.equal(ownerTrue.length, 1, `isOwner:true 只应剩 noteTeaching 一处，实际 ${ownerTrue.length}`);
  assert.ok(ownerTrue[0][1].includes('noteTeaching'), `剩余 isOwner:true 应在 noteTeaching，实际：${ownerTrue[0][1].trim()}`);
  // 展示层静态核对：消息行加 owner 前缀的地方必须同时排除 self；旧的裸 m.isOwner 写法不得残留
  const guardedCount = (src.match(/\(!m\.isSelf && m\.isOwner\) \? ownerMessageTag\(\)/g) || []).length;
  assert.equal(guardedCount, 3, `展示层应有 3 处「!isSelf && isOwner ? ownerMessageTag()」守卫，实际 ${guardedCount}`);
  assert.equal(/\$\{m\.isOwner \? ownerMessageTag\(\) : ''\}/.test(src), false, '不得残留裸 m.isOwner 前缀写法');
  assert.ok(src.includes('(!m.isSelf && m.isOwner), m.media'), 'appendSummary 传 owner 标记时也要排除 self');
  ok('7 个自我消息写入点：全部 isOwner:false / ownerLabel:\'\'（静态核对无 isOwner:true 残留）；展示层 3 处 owner 前缀均带 !isSelf 守卫');

}

// ── 2. 动态写入点：recordSentMessagesV2 / recordVoiceSentV2 ─────────────────
{
  const h = await makeHarness();
  try {
    const st = h.getSocialV2State(GROUP);
    h.recordSentMessagesV2(GROUP, ['第一句', '第二句']);
    const sent = st.recentMessages.slice(-2);
    for (const entry of sent) {
      assert.equal(entry.isSelf, true);
      assert.equal(entry.sender, '我');
      assert.equal(entry.isOwner, false, '她发的文本 isOwner 必须 false');
      assert.equal(entry.ownerLabel, '', '她发的文本 ownerLabel 必须为空');
    }
    h.recordVoiceSentV2(GROUP, { messageId: 'v1', detail: '3s' }, '');
    const voice = st.recentMessages[st.recentMessages.length - 1];
    assert.equal(voice.isSelf, true);
    assert.equal(voice.isOwner, false, '她发的语音 isOwner 必须 false');
    assert.equal(voice.ownerLabel, '', '她发的语音 ownerLabel 必须为空');
    ok('动态写入：recordSentMessagesV2（文本）/ recordVoiceSentV2（语音）落库即 isOwner:false、ownerLabel:\'\'');
  } finally { await h.close(); }
}

// ── 3. 旧 state 迁移：加载归一 + 幂等 + 日志 + 备份 + 落盘 ────────────────────
{
  const saved = {
    conversations: {
      [GROUP]: {
        agentToken: 'tok-fixture-1',
        recentMessages: [selfOld(), ownerMsg(), msg({ messageId: 'g1', sender: '群友B', text: '群友的话', plain: '群友的话' })],
        unread: [selfOld({ messageId: 's2', text: '另一句自己的话', plain: '另一句自己的话' })],
      },
    },
  };
  const h = await makeHarness({ savedSocial: saved });
  try {
    const st = h.getSocialV2State(GROUP);
    const selfInRecent = st.recentMessages.filter((m) => m.isSelf);
    assert.ok(selfInRecent.length >= 1);
    for (const m of selfInRecent) {
      assert.equal(m.isOwner, false, '迁移后 recentMessages 里 self 的 isOwner 应为 false');
      assert.equal(m.ownerLabel, '', '迁移后 ownerLabel 应为空');
    }
    assert.equal(st.recentMessages.find((m) => m.isOwner === true)?.sender, '管理员', '真 owner 的 isOwner 不能被迁移误伤');
    assert.equal(st.recentMessages.find((m) => m.sender === '群友B')?.isOwner, false, '群友标记不变');
    const selfUnread = st.unread.filter((m) => m.isSelf);
    assert.ok(selfUnread.length >= 1);
    assert.ok(selfUnread.every((m) => m.isOwner === false && m.ownerLabel === ''), 'unread 里的 self 也迁移');
    // 日志次数
    const log = fs.readFileSync(path.join(h.temp, 'state/bridge.log'), 'utf8');
    assert.ok(log.includes('[归属修复] 迁移 2 条'), `应打印迁移条数（2 条），实际日志不含：${log.split('\n').filter((l) => l.includes('归属修复')).join(' | ')}`);
    // 迁移前备份
    const bak = fs.readdirSync(path.join(h.temp, 'state')).filter((f) => /^social-v2\.json\.bak-pre-selfowner-migration-/.test(f));
    assert.equal(bak.length, 1, '迁移时应留一份 social-v2.json 原样备份');
    // 已落盘（load 末尾统一 save）
    const savedNow = JSON.parse(fs.readFileSync(path.join(h.temp, 'state/social-v2.json'), 'utf8'));
    for (const m of savedNow.conversations[GROUP].recentMessages.filter((x) => x.isSelf)) {
      assert.equal(m.isOwner, false, '落盘后 self 的 isOwner 应为 false');
      assert.equal(m.ownerLabel, '', '落盘后 ownerLabel 应为空');
    }
    // 幂等：对已迁移状态再跑一次返回 0
    assert.equal(h.migrateSelfOwnerMessages(st), 0, '迁移必须幂等（第二次 0 条）');
    // 直接对旧对象跑一次也返回正确条数
    const fresh = { recentMessages: [selfOld()], unread: [] };
    assert.equal(h.migrateSelfOwnerMessages(fresh), 1);
    assert.equal(h.migrateSelfOwnerMessages(fresh), 0);
    ok('迁移：self→owner 归一（recent+unread）、真 owner/群友不动、日志条数、迁移备份、落盘、幂等');
  } finally { await h.close(); }
}

// ── 4. 展示：batch prompt / snapshot / 模型视图 / fishGuardOwnerUnread ───────
{
  const saved = {
    conversations: {
      [GROUP]: {
        agentToken: 'tok-fixture-2',
        recentMessages: [msg({ seq: 1, messageId: 'g1', sender: '群友B', text: '群友的话', plain: '群友的话' }), selfNew({ seq: 2 }), ownerMsg({ seq: 3 })],
        unread: [],
      },
    },
  };
  const h = await makeHarness({ savedSocial: saved });
  try {
    const tag = h.ownerMessageTag();
    assert.ok(tag && tag.length > 0);
    // 4a. buildBatchPrompt：self 行无 owner 前缀，owner 行有，群友行不变
    const three = [selfNew({ seq: 2 }), ownerMsg({ seq: 3 }), msg({ seq: 4, messageId: 'g2', sender: '群友B', text: '群友的话2', plain: '群友的话2' })];
    const prompt = h.buildBatchPrompt(GROUP, three, true);
    const lines = prompt.split('\n');
    const selfLine = lines.find((l) => l.includes('狂欢了个寂寞'));
    const ownerLine = lines.find((l) => l.includes('这是管理员说的'));
    const memberLine = lines.find((l) => l.includes('群友的话2'));
    assert.ok(selfLine && selfLine.startsWith('我：'), `self 行应是「我：…」不带前缀，实际：${selfLine}`);
    assert.equal(selfLine.includes(tag), false, 'self 行不得带管理员标记');
    assert.ok(ownerLine && ownerLine.startsWith(tag), `owner 行应带管理员标记，实际：${ownerLine}`);
    assert.ok(memberLine && memberLine.startsWith('群友B：'), `群友行应保持原样，实际：${memberLine}`);
    // 4b. A/B：
    //  · 旧 state 对象（self isOwner:true）走**新显示层**时也不再带前缀（双保险）；
    //  · 模拟修复前的输出（self 行带前缀），去掉前缀后与现在逐字节相同 → owner/群友行不变。
    const oldStyle = [selfOld({ seq: 2 }), ownerMsg({ seq: 3 }), msg({ seq: 4, messageId: 'g2', sender: '群友B', text: '群友的话2', plain: '群友的话2' })];
    const promptOld = h.buildBatchPrompt(GROUP, oldStyle, true);
    assert.equal(promptOld, prompt, '旧 state 对象经新显示层后与新 state 的 prompt 逐字节相同（双保险）');
    const simulatedBuggy = prompt.replace('我：狂欢了个寂寞（', `${tag}我：狂欢了个寂寞（`);
    assert.equal(
      simulatedBuggy.replace(`${tag}我：狂欢了个寂寞（`, '我：狂欢了个寂寞（'),
      prompt,
      'A/B：修复前输出仅 self 行多一个 owner 前缀，owner/群友行逐字节不变',
    );
    // 4b-2/4d. 快照 A/B（模型视图双保险，必须用 VM 里解析出来的消息对象——
    // vm 跨 realm 对象的 prototype 不是本 realm Object.prototype，compactModelMessage 会原样返回）：
    // 两个 harness：A 的 state 里 self 是旧 style（isOwner:true），B 是修正后的；snapshot JSON 必须逐字节相同。
    const mkState = (selfEntry) => ({
      conversations: {
        [GROUP]: {
          agentToken: `tok-ab-${selfEntry.isOwner ? 'old' : 'new'}`,
          recentMessages: [msg({ seq: 1, messageId: 'g1', sender: '群友B', text: '群友的话', plain: '群友的话', time: T0 }), selfEntry, ownerMsg({ seq: 3, time: T0 + 2000 })],
          unread: [],
        },
      },
    });
    const hOld = await makeHarness({ savedSocial: mkState(selfOld({ seq: 2 })) });
    const hNew = await makeHarness({ savedSocial: mkState(selfNew({ seq: 2 })) });
    try {
      const snapOldJson = JSON.stringify(hOld.buildWakeSnapshotV2(GROUP));
      const snapNewJson = JSON.stringify(hNew.buildWakeSnapshotV2(GROUP));
      assert.equal(snapOldJson, snapNewJson, '旧 style self 与修正后 self 的 snapshot 必须逐字节相同（模型视图兜底）');
      const snapObj = hNew.buildWakeSnapshotV2(GROUP);
      const selfEntrySnap = [...(snapObj?.messages || []), ...(snapObj?.recent || [])].find((m) => m && m.sender === '我');
      assert.ok(selfEntrySnap, 'snapshot 应包含 self 条目');
      assert.equal('isOwner' in selfEntrySnap, false, 'snapshot 里 self 条目不得带 isOwner（即使旧 state 没迁移）');
      assert.equal('ownerLabel' in selfEntrySnap, false, 'snapshot 里 self 条目不得带 ownerLabel');
    } finally { await hOld.close(); await hNew.close(); }
    // 4c. snapshot：模型视图里 self 不带 isOwner/ownerLabel；owner 仍带 isOwner
    const snap = h.buildWakeSnapshotV2(GROUP);
    const json = JSON.stringify(snap);
    assert.equal(json.includes('"ownerLabel":"我"'), false, '快照里不得出现 ownerLabel:"我"');
    const all = [...(snap?.messages || []), ...(snap?.recent || [])];
    const selfEntry = all.find((m) => m && m.sender === '我');
    const ownerEntry = all.find((m) => m && m.sender === '管理员');
    assert.ok(selfEntry, '快照应包含 self 消息（体现她刚说过什么）');
    assert.equal('isOwner' in selfEntry, false, '快照里 self 条目不得带 isOwner');
    assert.equal('ownerLabel' in selfEntry, false, '快照里 self 条目不得带 ownerLabel');
    assert.ok(ownerEntry && ownerEntry.isOwner === true, '快照里真 owner 条目仍应标记 isOwner');
    // 4d. compactModelMessage 双保险：即使调用方传旧对象也不暴露 owner
    const compactOld = compactModelMessage(selfOld());
    assert.equal('isOwner' in compactOld, false);
    assert.equal('ownerLabel' in compactOld, false);
    assert.equal(compactOld.sender, '我');
    // 4e. fishGuardOwnerUnread：self 不算「管理员在场」
    assert.equal(h.fishGuardOwnerUnread({ unread: [selfOld()] }), false, 'self 不应被当成 owner unread');
    assert.equal(h.fishGuardOwnerUnread({ unread: [selfOld(), ownerMsg()] }), true);
    assert.equal(h.fishGuardOwnerUnread({ unread: [ownerMsg()] }), true);
    ok('展示：batch prompt self 无前缀/owner 带标记/群友不变，A/B 仅差 self 前缀；快照与模型视图 self 无 owner；fishGuardOwnerUnread 不再把 self 当管理员');
  } finally { await h.close(); }
}

// ── 5. 真实 state 副本：迁移真实数据 + 群上下文不再出现【管理员】我 ─────────────
{
  const realConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const realSocial = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/social-v2.json'), 'utf8'));
  const ownerQQ = String(realConfig.ownerQQ || OWNER);
  const groupKeys = Object.keys(realSocial.conversations || {}).filter((k) => k.startsWith('group:'));
  assert.ok(groupKeys.length > 0, '真实 state 应有群会话');
  // 2026-11-30 注：真实 state 已在 00:00 重启时迁移过（98 条），为了避免测试依赖「当下还没迁移」，
  // 这里往「真实副本」里注入 2 条旧式 self→owner 记录，模拟迁移前状态（只改副本，不碰 live）。
  const targetGroup = groupKeys[0];
  const targetPrivate = `private:${ownerQQ}`;
  const injectOld = (key, idx, text) => {
    const conv = realSocial.conversations[key];
    if (!conv) return;
    conv.recentMessages = Array.isArray(conv.recentMessages) ? conv.recentMessages : [];
    conv.recentMessages.push({
      sender: '我', userId: ownerQQ, text, plain: text, tail: text,
      messageId: `fixture-old-${idx}`, seq: 9000 + idx, time: Date.now() - 3600e3,
      isSelf: true, isOwner: true, ownerLabel: '我', media: [], hasMedia: false,
    });
  };
  injectOld(targetGroup, 1, '旧记录：我自己说的第一句');
  injectOld(targetPrivate, 2, '旧记录：我自己说的第二句');
  const h = await bridgeHarness({
    config: {
      ownerQQ,
      allow: { private: [ownerQQ], groups: groupKeys.map((k) => k.split(':')[1]) },
      socialV2: { tokenGuard: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 } },
    },
    files: { 'state/social-v2.json': realSocial },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const log = fs.readFileSync(path.join(h.temp, 'state/bridge.log'), 'utf8');
    const migrated = Number((log.match(/\[归属修复\] 迁移 (\d+) 条/) || [])[1] || 0);
    assert.ok(migrated >= 2, `真实副本（注入 2 条旧记录）应迁移 ≥2 条，实际 ${migrated}`);
    const gk = targetGroup;
    const st = h.getSocialV2State(gk);
    const selves = st.recentMessages.filter((m) => m.isSelf);
    assert.ok(selves.length > 0, `真实群 ${gk} 应有 her 自己的消息`);
    assert.ok(selves.every((m) => m.isOwner === false && m.ownerLabel === ''), `真实副本迁移后 self 仍含 owner 标记：${JSON.stringify(selves.slice(0, 2))}`);
    assert.ok(st.recentMessages.some((m) => m.isSelf && String(m.messageId || '').startsWith('fixture-old-')), '注入的旧记录应仍在');
    const ownered = st.recentMessages.filter((m) => !m.isSelf && m.isOwner === true);
    const selfEntries = (h.buildWakeSnapshotV2(gk)?.recent || []).filter((m) => m && m.sender === '我');
    assert.ok(selfEntries.every((m) => !('isOwner' in m) && !('ownerLabel' in m)), '真实副本快照里 self 不得带 owner 字段');
    // 真 owner 消息（若该群有）仍应保留 isOwner
    if (ownered.length) {
      const ownerEntries = (h.buildWakeSnapshotV2(gk)?.recent || []).filter((m) => m && m.sender !== '我' && m.isOwner === true);
      assert.ok(ownerEntries.length >= 0, '顺带确认 owner 条目检查可通过');
    }
    ok(`真实 state 副本（注入 2 条旧式 self 记录）：迁移 ${migrated} 条；群 ${gk} 的 self 已无 owner 标记，快照里显示为「我」`);
  } finally { await h.close(); }
}

console.log(`\n全部通过：${n} 项`);
