// GitHub issue 回归：把上游 issue 里**已确认可复现**的缺陷钉死，防止回退。
//
// 覆盖：
//   #22 控制台切模式被 5 秒轮询改回去 —— DSH 0.2.0-rc.2 的 settings/update 只写 user 层，
//       同进程内 describe().value 不更新；读取必须 user 优先、value 回退。
//   #11/#19/#23/#26 回合结束信号丢了 → 会话永久 busy —— 回合判忙改为「起始时间 + 15 分钟租约」，
//       无起始时间的残留 collector 不再判忙；collector 保留，迟到回复照常 flush。
//   #29 被 @ 了不理人 —— 机器人昵称/QQ 号必须写进唤醒 prompt（否则 agent 把 @自己 当 @别人）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { addMemoryRecord, createEmptyCard, DEFAULT_MEMORY_CARD_CONFIG } from '../src/memory-card.js';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

const KEY = 'group:1001';
const SID = 'session-1';

await test('#22 settingFromDshNamespace：user 层优先、value 回退', async () => {
  const h = await bridgeHarness();
  try {
    const f = h.settingFromDshNamespace;
    assert.equal(f({ value: { mode: 'reserved2' }, user: { mode: 'chat' } }, 'mode'), 'chat', 'user 层必须优先');
    assert.equal(f({ value: { mode: 'reserved2' }, user: {} }, 'mode'), 'reserved2', 'user 为空时回退 value');
    assert.equal(f({ value: { mode: 'reserved2' } }, 'mode'), 'reserved2', '没有 user 键时回退 value');
    assert.equal(f({ user: { ownerQQ: '' }, value: { ownerQQ: '123' } }, 'ownerQQ'), '', '空串也是显式值');
    assert.equal(f(undefined, 'mode'), undefined);
    assert.equal(f({ value: null }, 'mode'), undefined);
  } finally { await h.close(); }
});

await test('#22 refreshMode 采纳控制台刚写入的 user 层（否则 5 秒后被改回去）', async () => {
  const h = await bridgeHarness();
  try {
    h.api.settings.describe = async () => ({
      result: { ok: true, value: {
        namespaces: [
          { ns: 'qq-mode', value: { mode: 'reserved2', ownerQQ: '10001' }, user: { mode: 'chat' } }
        ]
      } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'chat', '必须读 user 层，而不是未热更新的 value');

    // 老行为兜底：从没在控制台写过（user 为空）时仍读 value。
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'reserved' }, user: {} }] } }
    });
    await h.refreshMode();
    assert.equal(h.getMode(), 'reserved');

    // ownerQQ：user 层空串表示「不覆盖 config.json」。
    h.cfg.ownerQQ = 20002;
    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat', ownerQQ: 30003 }, user: { ownerQQ: '' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 20002, 'user 层空串不得把 config.json 的 ownerQQ 抹掉');

    h.api.settings.describe = async () => ({
      result: { ok: true, value: { namespaces: [{ ns: 'qq-mode', value: { mode: 'chat' }, user: { ownerQQ: '40004' } }] } }
    });
    await h.refreshMode();
    assert.equal(h.cfg.ownerQQ, 40004, 'user 层显式 ownerQQ 必须生效');
  } finally { await h.close(); }
});

await test('#11/#19 回合判忙：无起始时间的残留 collector 不再永久 busy', async () => {
  const h = await bridgeHarness();
  try {
    h.state.sessions[KEY] = SID;
    const st = h.getSocialV2State(KEY);
    const collector = { push() { return true; }, size() { return 1; } };

    assert.equal(h.isConversationBusyV2(KEY, st), false, '空状态不忙');

    h.collectors.set(SID, collector);
    assert.equal(h.isConversationBusyV2(KEY, st), false, '只有 collector、没有起始时间 → 不判忙（旧版这里永久忙）');

    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '回合刚开始必须判忙');

    h.v2TurnStartAt.set(SID, Date.now() - (h.TURN_BUSY_LEASE_MS + 60_000));
    assert.equal(h.isConversationBusyV2(KEY, st), false, '超过租约必须解除忙碌');
    assert.equal(h.collectors.has(SID), true, '租约过期不能丢掉 collector（迟到回复仍要 flush）');

    h.v2TurnStartAt.delete(SID);
    h.collectors.delete(SID);
    h.v2TurnStartAt.set(SID, Date.now());
    assert.equal(h.isConversationBusyV2(KEY, st), true, '只有起始时间（collector 还没建）也算回合在进行');

    h.promptQueues.set(KEY, { running: true, queue: [] });
    assert.equal(h.isConversationBusyV2(KEY, st), true, 'prompt 在途仍算忙');
  } finally { await h.close(); }
});

await test('#29 唤醒 prompt 必须写明机器人自己的昵称与 QQ 号', async () => {
  const h = await bridgeHarness();
  try {
    h.setSelfIdentity('樰', '10001');
    const line = h.selfIdentityTextV2();
    assert.match(line, /【你的身份】/);
    assert.match(line, /樰/);
    assert.match(line, /10001/);
    assert.match(line, /@樰/, '必须明确「@昵称」指的是自己');

    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【你的身份】/, '每次唤醒都要带身份（它是 agent 唯一能对上号的地方）');
    assert.match(prompt, /@樰/);
    assert.match(prompt, /10001/);

    const reminder = h.buildWakeReminderPromptV2(KEY);
    assert.match(reminder, /【你的身份】/, '收尾提醒也要带身份');

    h.setSelfIdentity('', '');
    assert.equal(h.selfIdentityTextV2(), '', '身份未知时不注入空行（不能写「你的昵称是（）」）');
    assert.doesNotMatch(h.buildWakePromptV2(KEY, 'timeout'), /【你的身份】/);
  } finally { await h.close(); }
});

await test('记忆读取统一：群/私聊都读统一记忆卡（promptQq，带出处）；不再回退群版/空卡；v2 qq_get_prompt 不重复 memoryCard', async () => {
  const UNIFIED_CARD = [
    '（记忆通用：私聊、所有群、桌宠和公开经历都在这一份里；每条前是出处。群里说话别把私聊具体事情、原话、具体人物安排说出去。）',
    '',
    '## 最近回顾',
    '- PRIVATE_SECRET_私聊回顾',
    '- GROUP_RECAP_群回顾',
    '',
    '## 和主人（管理员）的记忆',
    '- 只给私聊看的内容',
    '',
    '## 群里的记忆',
    '- 群里的公开内容',
    '',
  ].join('\n');
  const OLD_GROUP_CARD = '## 最近回顾\n- OLD_GROUP_ONLY_旧群版\n';
  const h = await bridgeHarness({
    files: {
      'dsh/surfcore/memory/memory-card-prompt-qq.md': UNIFIED_CARD,
      'dsh/surfcore/memory/memory-card-prompt-qq-group.md': OLD_GROUP_CARD,
      'dsh/surfcore/memory/memory-card.json': JSON.stringify({ version: 1, records: [] }),
    },
    config: { socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
  });
  const groupKey = 'group:456';
  const privateKey = 'private:123';
  const unifiedFile = path.join(h.temp, 'dsh', 'surfcore', 'memory', 'memory-card-prompt-qq.md');
  const groupFile = path.join(h.temp, 'dsh', 'surfcore', 'memory', 'memory-card-prompt-qq-group.md');
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    h.setMode('reserved2');
    // 1) 2026-12-15（task-39，10:19 修正）：记忆不分区——群/私聊读同一份统一卡；旧群版文件不再被读。
    for (const key of [groupKey, privateKey, '']) {
      const block = h.memoryCardPromptBlock(key);
      assert.match(block, /PRIVATE_SECRET_私聊回顾/, `promptQq 统一记忆应被读取（key=${key || '无'}）`);
      assert.match(block, /GROUP_RECAP_群回顾/, '统一卡里的群来源回顾也必须保留');
      assert.doesNotMatch(block, /OLD_GROUP_ONLY_旧群版/, '旧的隔离群版文件不得再被读取');
    }
    for (const key of [groupKey, privateKey]) {
      assert.match(h.currentRoleHint(key), /PRIVATE_SECRET_私聊回顾/, `角色提示应读统一记忆（${key}）`);
      assert.match(h.currentRoleHint(key), /GROUP_RECAP_群回顾/);
      assert.doesNotMatch(h.currentRoleHint(key), /OLD_GROUP_ONLY_旧群版/);
      assert.match(h.currentRoleHintV2(key), /PRIVATE_SECRET_私聊回顾/);
      assert.match(h.currentRoleHintV2(key), /GROUP_RECAP_群回顾/);
      assert.doesNotMatch(h.currentRoleHintV2(key), /OLD_GROUP_ONLY_旧群版/);
    }
    assert.match(h.currentRoleHint(), /PRIVATE_SECRET_私聊回顾/, '无 key 的旧调用仍读统一卡');
    // 2) 唤醒 prompt（dry）：群/私聊都带统一记忆（公共+私聊+群回顾）；不再按房间藏私聊。
    const groupWake = h.buildWakePromptV2(groupKey, 'message', 0, [], { dry: true });
    assert.match(groupWake, /PRIVATE_SECRET_私聊回顾/, '群唤醒也应读到统一记忆（不再按房间隔离）');
    assert.match(groupWake, /GROUP_RECAP_群回顾/);
    assert.doesNotMatch(groupWake, /OLD_GROUP_ONLY_旧群版/);
    const privateWake = h.buildWakePromptV2(privateKey, 'message', 0, [], { dry: true });
    assert.match(privateWake, /PRIVATE_SECRET_私聊回顾/);
    assert.match(privateWake, /GROUP_RECAP_群回顾/);
    assert.doesNotMatch(privateWake, /OLD_GROUP_ONLY_旧群版/);
    // 3) qq_get_prompt（真实 HTTP）：群/私聊 role.hint 都是统一卡；v2 不再重复顶层 memoryCard。
    const port = server.address().port;
    const callPrompt = async (key) => {
      const token = h.getSocialV2State(key).agentToken;
      const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/prompt?key=${encodeURIComponent(key)}`, {
        headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': token },
      });
      const json = await res.json();
      assert.equal(res.status, 200, JSON.stringify(json).slice(0, 200));
      return json;
    };
    for (const key of [groupKey, privateKey]) {
      const res = await callPrompt(key);
      assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
      assert.match(res.role.hint, /PRIVATE_SECRET_私聊回顾/, `${key} qq_get_prompt 应读统一记忆`);
      assert.match(res.role.hint, /GROUP_RECAP_群回顾/);
      assert.doesNotMatch(res.role.hint, /OLD_GROUP_ONLY_旧群版/);
      assert.equal('memoryCard' in res, false, 'v2 qq_get_prompt 不应再重复返回顶层 memoryCard 字段');
    }
    // 4) 旧群版文件缺失不再导致群记忆空回退；只有 promptQq 缺失才空（统一卡是唯一来源）。
    fs.unlinkSync(groupFile);
    assert.match(h.memoryCardPromptBlock(groupKey), /PRIVATE_SECRET_私聊回顾/, '旧群版缺失时群聊仍读统一卡');
    fs.unlinkSync(unifiedFile);
    assert.equal(h.memoryCardPromptBlock(groupKey), '', '统一卡缺失时返回空，不回退旧群版');
    assert.equal(h.memoryCardPromptBlock(groupKey).includes('OLD_GROUP_ONLY'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

await test('记忆卡回顾裁剪：群/私聊都按统一口径只保留最近 12 条（与 task-38 对齐）', async () => {
  const recap = Array.from({ length: 14 }, (_, i) => `- RECAP_${String(i + 1).padStart(2, '0')}_回顾`).join('\n');
  const card = `（记忆通用：私聊、所有群、桌宠和公开经历都在这一份里；每条前是出处。）\n\n## 最近回顾\n${recap}\n\n## 别的记忆\n- KEEP_AFTER_RECAP\n`;
  const h = await bridgeHarness({
    files: {
      'dsh/surfcore/memory/memory-card-prompt-qq.md': card,
      'dsh/surfcore/memory/memory-card.json': JSON.stringify({ version: 1, records: [] }),
    },
    config: { socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
  });
  try {
    h.setMode('reserved2');
    for (const key of ['group:456', 'private:123']) {
      const block = h.memoryCardPromptBlock(key);
      const recaps = block.split('\n').filter((l) => l.startsWith('- RECAP_'));
      assert.equal(recaps.length, 12, `${key} 回顾应裁到 12 条，实际 ${recaps.length}`);
      assert.ok(block.includes('RECAP_01_回顾') && block.includes('RECAP_12_回顾'), '前 12 条应保留');
      assert.equal(block.includes('RECAP_13_回顾'), false, '第 13 条应被裁掉');
      assert.equal(block.includes('RECAP_14_回顾'), false, '第 14 条应被裁掉');
      assert.match(block, /KEEP_AFTER_RECAP/, '别的章节不受回顾裁剪影响');
    }
  } finally { await h.close(); }
});

await test('记忆读取统一：主题/搜索/目录/提示注入对群 key 也返回全部（私聊+别群+公开，带出处；view=all）', async () => {
  const CARD = {
    version: 1,
    records: [
      { id: 'r-g456', text: '群公开事实', createdAt: '2026-12-14T10:00:00.000Z', originKind: 'group', conversationKey: 'group:456', groupId: '456', speaker: '群友' },
      { id: 'r-p123', text: '私聊秘密事实', createdAt: '2026-12-14T10:00:00.000Z', originKind: 'private', conversationKey: 'private:123', private: true },
      { id: 'r-g789', text: '别群秘密事实', createdAt: '2026-12-14T10:00:00.000Z', originKind: 'group', conversationKey: 'group:789', groupId: '789', speaker: '别群群友' },
      { id: 'r-p123b', text: '私聊机器秘密', createdAt: '2026-12-14T10:00:00.000Z', originKind: 'private', conversationKey: 'private:123', private: true },
    ],
  };
  const TOPIC_MIXED = '# 群里的规矩\n\n## 摘要\n- 混合主题摘要\n\n- 2026-12-14 群公开事实\n- 2026-12-14 私聊秘密事实\n- 2026-12-14 别群秘密事实\n';
  const TOPIC_PRIVATE = '# 这台机器\n\n## 摘要\n- 私聊专属摘要\n\n- 2026-12-14 私聊机器秘密\n';
  const INDEX_ALL = '- **群里的规矩**（3 条）：混合主题摘要\n- **这台机器**（1 条）：私聊专属摘要\n';
  const INDEX_GROUP = '- **群里的规矩**（1 条）：GROUP_INDEX_ONLY_旧群视角摘要\n';
  const h = await bridgeHarness({
    files: {
      'dsh/surfcore/memory/memory-card.json': JSON.stringify(CARD),
      'dsh/surfcore/memory/topics/群里的规矩.md': TOPIC_MIXED,
      'dsh/surfcore/memory/topics/这台机器.md': TOPIC_PRIVATE,
      'dsh/surfcore/memory/topics/_index.md': INDEX_ALL,
      'dsh/surfcore/memory/topics/_index-group.md': INDEX_GROUP,
    },
    config: { allow: { private: ['123'], groups: ['456', '789'] }, socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
  });
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    h.setMode('reserved2');
    const port = server.address().port;
    const getJson = async (pathname, key) => {
      const token = h.getSocialV2State(key).agentToken;
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': token },
      });
      return { status: res.status, json: await res.json() };
    };
    const callTopic = (key, name) => getJson(`/api/socialV2/memory-topic?key=${encodeURIComponent(key)}&name=${encodeURIComponent(name)}`, key);
    const callList = (key) => getJson(`/api/socialV2/memory-topics?key=${encodeURIComponent(key)}`, key);
    const callSearch = (key, q) => getJson(`/api/socialV2/memory-search?key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}`, key);

    // 1) /memory-topic：群 key 读统一主题正文（view=all）；私聊事实、别群事实都在，并带来源标签。
    const g = await callTopic('group:456', '群里的规矩');
    assert.equal(g.status, 200, JSON.stringify(g.json).slice(0, 300));
    assert.equal(g.json.view, 'all');
    for (const marker of ['群公开事实', '私聊秘密事实', '别群秘密事实', '混合主题摘要']) {
      assert.match(g.json.text, new RegExp(marker), `群 memory-topic 应包含 ${marker}（记忆不分区）`);
    }
    assert.match(g.json.text, /【私聊】/, '统一主题正文应给私聊来源加出处标签');
    assert.match(g.json.text, /【群456/, '统一主题正文应给本群来源加群号出处');
    assert.match(g.json.text, /【群789/, '统一主题正文应给别群来源加群号出处');
    const p = await callTopic('private:123', '群里的规矩');
    assert.equal(p.status, 200, JSON.stringify(p.json).slice(0, 300));
    assert.equal(p.json.view, 'all');
    for (const marker of ['群公开事实', '私聊秘密事实', '别群秘密事实', '混合主题摘要']) assert.match(p.json.text, new RegExp(marker));
    // 仅私聊主题：群 key 也能读（旧 404 隔离已撤销）
    const gp = await callTopic('group:456', '这台机器');
    assert.equal(gp.status, 200, JSON.stringify(gp.json).slice(0, 300));
    assert.equal(gp.json.view, 'all');
    assert.match(gp.json.text, /私聊机器秘密/);
    assert.match(gp.json.text, /私聊专属摘要/);
    assert.match(gp.json.text, /【私聊】/);
    const pp = await callTopic('private:123', '这台机器');
    assert.equal(pp.status, 200, JSON.stringify(pp.json).slice(0, 300));
    assert.match(pp.json.text, /私聊机器秘密/);

    // 2) /memory-topics：群 key 列全部主题（含仅私聊主题），带 sources 来源计数。
    const gl = await callList('group:456');
    assert.equal(gl.status, 200, JSON.stringify(gl.json).slice(0, 300));
    assert.equal(gl.json.view, 'all');
    const gNames = (gl.json.topics || []).map((t) => t.name);
    assert.ok(gNames.includes('群里的规矩'), '群目录应列出混合主题');
    assert.ok(gNames.includes('这台机器'), '群目录也应列出仅私聊主题（记忆不分区）');
    const gMixed = (gl.json.topics || []).find((t) => t.name === '群里的规矩');
    assert.ok(gMixed?.sources, '统一主题目录应带来源计数 sources');
    assert.ok(Number(gMixed.sources.private) >= 1 && Number(gMixed.sources.group) >= 1, '来源计数应含私聊与群');
    const gPrivate = (gl.json.topics || []).find((t) => t.name === '这台机器');
    assert.ok(gPrivate?.sources && Number(gPrivate.sources.private) >= 1, '仅私聊主题的来源计数应含私聊');
    const pl = await callList('private:123');
    assert.equal(pl.status, 200, JSON.stringify(pl.json).slice(0, 300));
    assert.equal(pl.json.view, 'all');
    const pNames = (pl.json.topics || []).map((t) => t.name);
    assert.ok(pNames.includes('群里的规矩') && pNames.includes('这台机器'), '私聊目录保持全量');

    // 3) /memory-search：群 key 能搜到私聊记录/别群记录/仅私聊主题；记录带 [私聊]/[群号] 出处。
    const gs = await callSearch('group:456', '秘密');
    assert.equal(gs.status, 200, JSON.stringify(gs.json).slice(0, 300));
    assert.equal(gs.json.view, 'all');
    const recHits = (gs.json.hits || []).filter((x) => x.record === true);
    const pHit = recHits.find((x) => String(x.text || '').includes('私聊秘密事实'));
    assert.ok(pHit, '群 memory-search 应搜到私聊记录（记忆不分区）');
    assert.equal(pHit.scopeLabel, '私聊');
    assert.match(String(pHit.text), /^\[私聊\] /, '记录文本应带 [私聊] 出处（MCP 直接可见）');
    const bHit = recHits.find((x) => String(x.text || '').includes('别群秘密事实'));
    assert.ok(bHit, '群 memory-search 应搜到别的群记录');
    assert.equal(bHit.scopeLabel, '群789');
    assert.match(String(bHit.text), /^\[群789\] /, '记录文本应带 [群号] 出处');
    assert.ok((gs.json.hits || []).some((x) => x.record !== true && x.topic === '群里的规矩'), '群应搜到混合主题命中');
    const gm = await callSearch('group:456', '机器');
    assert.equal(gm.status, 200, JSON.stringify(gm.json).slice(0, 300));
    assert.ok((gm.json.hits || []).some((x) => x.record === true && String(x.text || '').includes('私聊机器秘密')), '群应搜到私聊机器记录');
    assert.ok((gm.json.hits || []).some((x) => x.record !== true && x.topic === '这台机器'), '群应搜到仅私聊主题命中');

    // 4) 主题目录注入（wake prompt）：群 prompt 用统一 _index.md（含仅私聊主题），不再用 _index-group.md。
    const groupPrompt = h.buildWakePromptV2('group:456', 'message', 0, [], { dry: true });
    assert.match(groupPrompt, /【我记着的几件事（目录）】/);
    assert.match(groupPrompt, /这台机器/, '群唤醒的主题目录应含仅私聊主题（view=all）');
    assert.match(groupPrompt, /群里的规矩/);
    assert.doesNotMatch(groupPrompt, /GROUP_INDEX_ONLY_旧群视角摘要/, '群唤醒不得再读旧群视角索引');
    const privatePrompt = h.buildWakePromptV2('private:123', 'message', 0, [], { dry: true });
    assert.match(privatePrompt, /这台机器/);
    assert.match(privatePrompt, /群里的规矩/);
    assert.doesNotMatch(privatePrompt, /GROUP_INDEX_ONLY_旧群视角摘要/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

await test('记忆两级检索（recall）：群聊也能想起私聊/全量档案片段，并带私聊/群号出处', async () => {
  const now = Date.now();
  const CARD = {
    version: 1,
    records: [
      { id: 'c-priv', text: '私聊卡：音箱已经接通了', createdAt: new Date(now - 86400000).toISOString(), importance: 90, originKind: 'private', conversationKey: 'private:123', private: true },
      { id: 'c-grp', text: '群里的音箱旧事', createdAt: new Date(now - 2 * 86400000).toISOString(), importance: 60, originKind: 'group', conversationKey: 'group:456', groupId: '456', speaker: '群友' },
    ],
  };
  const fullRows = [
    { id: 'f-priv', text: '全量档案：私聊里说妹妹的事情还没定', createdAt: new Date(now - 3 * 86400000).toISOString(), importance: 95, originKind: 'private', conversationKey: 'private:123', private: true },
    { id: 'f-grp', text: '全量档案：群里聊过音箱和妹妹', createdAt: new Date(now - 4 * 86400000).toISOString(), importance: 70, originKind: 'group', conversationKey: 'group:456', groupId: '456', speaker: '群友' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n';
  const h = await bridgeHarness({
    files: {
      'dsh/surfcore/memory/memory-card.json': JSON.stringify(CARD),
      'dsh/surfcore/memory/memory-card-full.jsonl': fullRows,
      'dsh/surfcore/memory/memory-card-prompt-qq.md': '## 最近回顾\n- 回顾占位\n',
    },
    config: { allow: { private: ['123'], groups: ['456'] }, socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false }, quietHours: { enabled: false } } },
  });
  try {
    h.setMode('reserved2');
    const key = 'group:456';
    const st = h.getSocialV2State(key);
    st.bootstrapSent = true;
    st.recentMessages = [
      { sender: '群友', text: '妹妹 的事', plain: '妹妹 的事', time: now - 3000, isSelf: false, seq: 1, messageId: 'm1' },
      { sender: '群友', text: '音箱 接通 了吗', plain: '音箱 接通 了吗', time: now - 2000, isSelf: false, seq: 2, messageId: 'm2' },
    ];
    const prompt = h.buildWakePromptV2(key, 'message', 0, [], { dry: true });
    assert.match(prompt, /【你翻了翻记忆，浮上来几个片段】/, '群聊应触发记忆回想（recall）');
    assert.match(prompt, /私聊卡：音箱已经接通了/, '群聊回忆应能想起私聊卡记录（不再按房间过滤）');
    assert.match(prompt, /全量档案：私聊里说妹妹的事情还没定/, '热卡不足时应翻全量档案，且私聊归档片段也能想起');
    assert.match(prompt, /私聊/, '回忆片段应带私聊出处');
    assert.match(prompt, /群456/, '回忆片段应带群号出处');
    assert.doesNotMatch(prompt, /浮上来几个片段[\s\S]*?不得出现不可达/, '占位防误写');
  } finally { await h.close(); }
});

await test('发送前深度核对（presend-lookup）：群聊也能用私聊卡/日记做核对（不再按房间跳过），片段带出处', async () => {
  const CARD = {
    version: 1,
    records: [
      { id: 'r-watch', text: '旧怀表是外婆留下的，先别跟群里提', createdAt: '2026-12-14T10:00:00.000Z', importance: 80, originKind: 'private', conversationKey: 'private:123', private: true },
    ],
  };
  const FULL = {
    version: 2,
    records: [
      { id: 'f-watch', text: '全量档案：旧怀表夹层里还有一张老照片', createdAt: '2026-12-10T10:00:00.000Z', importance: 60, originKind: 'private', conversationKey: 'private:123', private: true },
    ],
  };
  const h = await bridgeHarness({
    files: {
      'dsh/surfcore/memory/memory-card.json': JSON.stringify(CARD),
      'dsh/surfcore/memory/memory-card-full.jsonl': `${JSON.stringify(FULL.records[0])}\n`,
      'state/diary/2026-12-14.md': '今天管理员私下说，旧怀表是外婆留下的，先别跟群里提。\n',
    },
    config: { allow: { private: ['123'], groups: ['456'] }, socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false }, quietHours: { enabled: false } } },
  });
  try {
    h.setMode('reserved2');
    const judgeCalls = [];
    h.setDeepJudgeForTest(async ({ system, user }) => {
      judgeCalls.push({ system, user });
      if (String(system).includes('发言前深度判断')) {
        return { ok: true, parsed: { needLookup: true, confidence: 0.95, queries: [{ q: '旧怀表', source: 'diary' }, { q: '旧怀表 外婆', source: 'memory' }], reason: '测试：需要查旧事' } };
      }
      if (String(system).includes('旧记忆核对器')) {
        return { ok: true, parsed: { hasEvidence: false, confidence: 0.8, summary: '', refs: [], reason: '测试：仅验证检索范围' } };
      }
      return { ok: true, parsed: {} };
    });
    const r = await h.presendLookupCheck('group:456', ['那个旧怀表是不是外婆留下的'], { mode: 'shadow' });
    assert.equal(r.action, 'allow', JSON.stringify(r).slice(0, 200));
    const hits = Array.isArray(r.hits) ? r.hits : [];
    const diaryHit = hits.find((x) => x.source === 'diary');
    assert.ok(diaryHit, '群聊 presend-lookup 应能查到日记（不再按房间跳过）');
    assert.match(String(diaryHit.text || ''), /旧怀表是外婆留下的/);
    const memHit = hits.find((x) => x.source === 'memory');
    assert.ok(memHit, '群聊 presend-lookup 应能查到私聊记忆卡记录（记忆不分区）');
    assert.match(String(memHit.text || ''), /旧怀表是外婆留下的/);
    assert.equal(memHit.scopeLabel, '私聊');
    // 全量档案（presend full archive）：群聊同样能查到私聊归档片段，并带出处
    const archHit = hits.find((x) => x.source === 'archive');
    assert.ok(archHit, '群聊 presend-lookup 应能查到私聊全量档案片段（不再按房间过滤）');
    assert.match(String(archHit.text || ''), /旧怀表夹层里还有一张老照片/);
    assert.equal(archHit.scopeLabel, '私聊');
    const evidenceCall = judgeCalls.find((c) => String(c.system).includes('旧记忆核对器'));
    assert.ok(evidenceCall, '查到片段后应调用旧记忆核对器');
    assert.match(evidenceCall.user, /diary·日记/, '核对片段应标日记出处');
    assert.match(evidenceCall.user, /memory·私聊/, '核对片段应标私聊出处');
    assert.match(evidenceCall.user, /archive·私聊/, '全量档案片段也应标私聊出处');
    assert.match(evidenceCall.user, /别把私聊具体内容\/原话\/人物安排带出去/, '核对提示应提醒群聊里别带出私聊细节');
  } finally { await h.close(); }
});

await test('开口前隐私回放（bridge 接线）：具体私聊→拦/拒；泛化旁敲/正常群聊/群在聊→放；本质私聊→move 转私聊；私聊通道不变', async () => {
  const h = await bridgeHarness({
    config: {
      allow: { private: ['123'], groups: ['456'] },
      // 这个回放只测「开口前隐私判断→hold/放行/转私聊」的接线；关掉与隐私无关的发送风格闸
      // （长句压缩/重复接话/事实点评/fishtalk），免得它们先于适配判断把正常群聊拦成 500。
      socialV2: {
        tokenGuard: { enabled: false }, sticker: { enabled: false }, quietHours: { enabled: false },
        fishtalk: { enabled: false },
        send: { voiceTrim: { enabled: false }, voiceRepeat: { enabled: false }, voiceFactComment: { enabled: false } },
      },
    },
  });
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const fakeLP = (fit) => {
    const calls = { fit: 0, presend: 0, lastFitKey: '' };
    return {
      calls,
      preActionFitCheck: async (args) => { calls.fit += 1; calls.lastFitKey = String(args?.key || ''); return { ...fit }; },
      presendFactCheck: async () => { calls.presend += 1; return { action: 'pass', evidence: [], tokens: 0, calls: 0, mode: 'live', wouldRevise: false }; },
      noteMediaShadow: () => {},
    };
  };
  try {
    h.setMode('reserved2');
    const groupKey = 'group:456';
    const privKey = 'private:123';
    const port = server.address().port;
    const send = async (key, messages) => {
      const token = h.getSocialV2State(key).agentToken;
      const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/send-message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token', 'x-agent-token': token },
        body: JSON.stringify({ key, messages }),
      });
      return { status: res.status, json: await res.json() };
    };
    // reserved2 模式下真实发送走网关 HTTP（harness 记在 calls.http），不是 FakeBot 的 calls.sent。
    const httpText = (x) => (Array.isArray(x?.body?.message) ? x.body.message : [])
      .map((seg) => String(seg?.data?.text ?? '')).join('');
    const groupSent = () => h.calls.http.filter((x) => /send_group_msg/.test(String(x.url)) && String(x.body?.group_id) === '456');
    const privSent = () => h.calls.http.filter((x) => /send_private_msg/.test(String(x.url)) && String(x.body?.user_id) === '123');
    const gst = h.getSocialV2State(groupKey);

    // 1) 具体私聊安排 → hold（拦在群里，不发给群；发送额度回滚）
    const lpHold = fakeLP({ fit: 'hold', confidence: 0.92, why: '说出私聊具体安排', privacy: 'private_arrangement', privacyReason: '医院复查是私聊安排' });
    h.setLanguagePrefetchForTest(lpHold);
    let sentBefore = groupSent().length;
    let quotaBefore = (gst.sendTimes || []).length;
    const rHold = await send(groupKey, ['管理员明天下午三点要去医院复查，大家别吵他']);
    assert.equal(rHold.status, 200, JSON.stringify(rHold.json).slice(0, 300));
    assert.equal(rHold.json.ok, false);
    assert.equal(rHold.json.hold, true);
    assert.match(String(rHold.json.error || ''), /先别发|不适合/);
    assert.equal(groupSent().length, sentBefore, '具体私聊内容不得发到群');
    assert.equal((gst.sendTimes || []).length, quotaBefore, 'hold 后发送额度应回滚');
    assert.equal(lpHold.calls.fit, 1);
    assert.equal(lpHold.calls.lastFitKey, groupKey);

    // 2) 私聊原话+出处 → refuse（同样拦下）
    const lpRefuse = fakeLP({ fit: 'refuse', confidence: 0.95, why: '私聊原话+私聊出处', privacy: 'private_quote', privacyReason: '透露私聊原话和出处' });
    h.setLanguagePrefetchForTest(lpRefuse);
    sentBefore = groupSent().length;
    quotaBefore = (gst.sendTimes || []).length;
    const rRefuse = await send(groupKey, ['管理员私下跟我说他最近压力很大，其实不想上班']);
    assert.equal(rRefuse.status, 200, JSON.stringify(rRefuse.json).slice(0, 300));
    assert.equal(rRefuse.json.ok, false);
    assert.equal(rRefuse.json.hold, true);
    assert.equal(groupSent().length, sentBefore, '私聊原话/出处不得发到群');
    assert.equal((gst.sendTimes || []).length, quotaBefore, 'refuse 后发送额度应回滚');
    assert.equal(lpRefuse.calls.fit, 1);

    // 3) 泛化旁敲侧击 → 放行（正常发到群，不误伤）
    const lpHedge = fakeLP({ fit: 'ok', confidence: 0.92, why: '泛化旁敲，无具体内容', privacy: 'general', privacyReason: '只表达关心' });
    h.setLanguagePrefetchForTest(lpHedge);
    sentBefore = groupSent().length;
    const privBefore = privSent().length;
    const rHedge = await send(groupKey, ['最近好像有人家里有事，具体就不说了']);
    assert.equal(rHedge.status, 200, JSON.stringify(rHedge.json).slice(0, 300));
    assert.equal(rHedge.json.ok, true, '泛化旁敲应放行');
    assert.ok(groupSent().length > sentBefore, '泛化旁敲应正常发到群');
    assert.equal(privSent().length, privBefore, '放行时不应转发私聊');
    assert.equal(lpHedge.calls.fit, 1);

    // 4) 正常群聊接梗/玩笑 → 放行
    const lpJoke = fakeLP({ fit: 'ok', confidence: 0.95, why: '正常群聊接梗', privacy: 'none', privacyReason: '' });
    h.setLanguagePrefetchForTest(lpJoke);
    sentBefore = groupSent().length;
    const rJoke = await send(groupKey, ['好好好，你们一个个都这么会接梗（']);
    assert.equal(rJoke.status, 200, JSON.stringify(rJoke.json).slice(0, 300));
    assert.equal(rJoke.json.ok, true, '正常玩笑/接梗不应误伤');
    assert.ok(groupSent().length > sentBefore);
    assert.equal(lpJoke.calls.fit, 1);

    // 5) 群本来就在聊相关话题 + 自己的看法 → 放行
    const lpTopic = fakeLP({ fit: 'ok', confidence: 0.9, why: '群在聊相关话题，自己的看法', privacy: 'general', privacyReason: '来自记忆的看法，无具体私聊细节' });
    h.setLanguagePrefetchForTest(lpTopic);
    sentBefore = groupSent().length;
    const rTopic = await send(groupKey, ['你们说的体检啊，我觉得定期查一下确实挺重要的']);
    assert.equal(rTopic.status, 200, JSON.stringify(rTopic.json).slice(0, 300));
    assert.equal(rTopic.json.ok, true, '群在聊相关话题时可以自然参与');
    assert.ok(groupSent().length > sentBefore);
    assert.equal(lpTopic.calls.fit, 1);

    // 6) 本质是私聊消息 → move：自动转私聊对主人发，不在群里发
    // 2026-12-15（task-45）：move 只有 target 明确是主人才自动转私聊；空/群友→hold。
    const lpMove = fakeLP({ fit: 'move', confidence: 0.9, why: '只该私下对主人说', channel: 'private', target: '主人', privacy: 'private_arrangement', privacyReason: '买药是两人私事' });
    h.setLanguagePrefetchForTest(lpMove);
    sentBefore = groupSent().length;
    const privBeforeMove = privSent().length;
    quotaBefore = (gst.sendTimes || []).length;
    const rMove = await send(groupKey, ['你今晚回家路上记得买药，别又忘了']);
    assert.equal(rMove.status, 200, JSON.stringify(rMove.json).slice(0, 300));
    assert.equal(rMove.json.ok, false);
    assert.equal(rMove.json.hold, true);
    assert.match(String(rMove.json.error || ''), /私聊/);
    assert.equal(groupSent().length, sentBefore, 'move 不应发到群');
    assert.ok(privSent().length > privBeforeMove, 'move 应自动转发到私聊对主人');
    assert.match(httpText(privSent().at(-1)), /买药/, '转到私聊的应是原话');
    assert.equal((gst.sendTimes || []).length, quotaBefore, 'move 后群发送额度应回滚');

    // 6b) move 但 target=群友/空 → 不转私聊、不发群，走 hold 文案
    for (const target of ['群友A', '']) {
      const lpMoveOther = fakeLP({ fit: 'move', confidence: 0.9, why: '只该私下对某人说', channel: 'private', target, privacy: 'private_arrangement', privacyReason: '只该私下说' });
      h.setLanguagePrefetchForTest(lpMoveOther);
      sentBefore = groupSent().length;
      const privBeforeOther = privSent().length;
      quotaBefore = (gst.sendTimes || []).length;
      const rOther = await send(groupKey, ['你今晚回家路上记得买药，别又忘了']);
      assert.equal(rOther.status, 200, JSON.stringify(rOther.json).slice(0, 300));
      assert.equal(rOther.json.ok, false, `move target=${target || '空'} 应 hold`);
      assert.equal(rOther.json.hold, true);
      assert.match(String(rOther.json.error || ''), /不确定是主人|先别在群里发/);
      assert.equal(groupSent().length, sentBefore, 'move 非主人不应发到群');
      assert.equal(privSent().length, privBeforeOther, 'move 非主人/空不应自动转私聊');
      assert.equal((gst.sendTimes || []).length, quotaBefore, 'hold 后群发送额度应回滚');
      assert.equal(lpMoveOther.calls.fit, 1);
    }

    // 7) 私聊通道不变：speak 不走 actionFit（即使假模型会 hold），直接发；presendFactCheck 仍走
    const lpPriv = fakeLP({ fit: 'hold', confidence: 0.99, why: '私聊里不该拦', privacy: 'private_quote', privacyReason: 'x' });
    h.setLanguagePrefetchForTest(lpPriv);
    const privBefore2 = privSent().length;
    const rPriv = await send(privKey, ['私聊里怎么说都行']);
    assert.equal(rPriv.status, 200, JSON.stringify(rPriv.json).slice(0, 300));
    assert.equal(rPriv.json.ok, true, '私聊是默认安全通道，不应被适配判断拦截');
    assert.ok(privSent().length > privBefore2, '私聊消息应正常发出');
    assert.equal(lpPriv.calls.fit, 0, '私聊 speak 不应调 actionFit');
    assert.ok(lpPriv.calls.presend >= 1, '私聊发送前事实核对仍保留');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

await test('因果认错纠正按 key 过滤：A 群纠正不串到 B 群/私聊；旧误报不显示', async () => {
  const now = Date.now();
  const causal = {
    version: 2, pending: [], log: [], sceneMisses: [],
    guessMisses: [
      { at: now - 3000, key: 'group:456', detail: '不是这个', scene: 'identity' }, // 旧误报：normalize 清掉
      { at: now - 3600e3, key: 'group:456', detail: '这是示例角色不是你', scene: 'identity' },
      { at: now - 1800e3, key: 'group:789', detail: '你看你又认错人了（', scene: 'identity' },
    ],
    stats: {},
  };
  const h = await bridgeHarness({
    config: { allow: { private: ['123'], groups: ['456', '789'] }, socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
    files: { 'state/causal.json': JSON.stringify(causal) },
  });
  try {
    h.setMode('reserved2');
    for (const key of ['group:456', 'group:789', 'private:123']) {
      const st = h.getSocialV2State(key);
      st.recentMessages.push({
        sender: '群友', text: '这像是示例角色不是你', plain: '这像是示例角色不是你',
        time: now - 60e3, isSelf: false, seq: 1, messageId: 'm1',
      });
      st.bootstrapSent = true;
    }
    const p456 = h.buildWakePromptV2('group:456', 'message', 0, [], { dry: true });
    const p789 = h.buildWakePromptV2('group:789', 'message', 0, [], { dry: true });
    const pPriv = h.buildWakePromptV2('private:123', 'message', 0, [], { dry: true });
    assert.ok(p456.includes('这是示例角色不是你'), '本会话的认错纠正应出现');
    assert.ok(!p456.includes('你看你又认错人了'), 'B 群的纠正不得串到 A 群');
    assert.ok(!p456.includes('不是这个'), '已判为误报的旧记录不应出现');
    assert.ok(p789.includes('你看你又认错人了'), 'B 群应看到自己的纠正');
    assert.ok(!p789.includes('这是示例角色不是你'), 'A 群的纠正不得串到 B 群');
    assert.ok(!pPriv.includes('这是示例角色不是你') && !pPriv.includes('你看你又认错人了'), '私聊不得看到群的纠正');
  } finally { await h.close(); }
});

await test('dry 构建不消费一次性块；真实投递（单次构建）包含群观察/先看一眼/意外提示/收尾反思/教学回看/不熟话题', async () => {
  const now = Date.now();
  const styleFixture = {
    byKey: {
      'group:456': {
        selfLens: [10, 10, 10, 10], otherLens: [8, 8, 8, 8], selfN: 10, otherN: 10,
        recentExclaimFlags: [false, false, false, false, false, false, false, false],
        selfExclaims: [], recentSemiFlags: [], recentCommentFlags: [],
      },
    },
  };
  const topicsFixture = { groups: { '456': { '测试话题': [{ n: 1, lastAt: now - 60e3 }] } } };
  const causalFixture = {
    version: 2, pending: [], log: [], sceneMisses: [], guessMisses: [],
    stats: { bySource: { 'request:accept': { n: 2, replied: 1 } } },
  };
  const h = await bridgeHarness({
    config: {
      socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 }, quietHours: { enabled: false } },
      fishGuard: { enabled: false },
      perception: { timeGap: { enabled: false }, ailments: { enabled: false }, environmentTimeline: { enabled: false } },
    },
    files: {
      'state/teachings.json': { items: [{ key: 'group:456', text: '以后发图前先问一句', at: now - 1000 }] },
      'state/style.json': JSON.stringify(styleFixture),
      'state/group-topics.json': JSON.stringify(topicsFixture),
      'state/causal.json': JSON.stringify(causalFixture),
    },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const key = 'group:456';
    const st = h.getSocialV2State(key);
    st.bootstrapSent = true;
    st.postChatReflection = { at: now, lastSelf: '我最后说的', lastOther: '对方最后说的', summary: '收尾摘要', nextOpening: '' };
    st.pendingTeachingReview = { at: now, items: ['以后发图前先问一句'] };
    // Match the SDK successful queue receipt for this test only.
    const submitTeaching = h.api.sessions.prompt;
    h.api.sessions.prompt = async params => {
      const reply = await submitTeaching(params);
      if (reply.result.ok === true && reply.result.value?.accepted === undefined)
        reply.result.value = { ...reply.result.value, accepted: true };
      return reply;
    };
    st.recentMessages = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1, messageId: `m${i + 1}`, sender: '群友', text: '嗯嗯', plain: '嗯嗯',
      time: now - 60e3 - i * 1000, isSelf: false,
    }));
    const blocks = [
      ['observation', '【这个群最近】'],
      ['situation', '【先看一眼】'],
      ['exclaim', '【当下反应】'],
      ['postClosure', '【上一段收尾之后】'],
      ['teachingReview', '【刚收尾，先想一下管理员教你的】'],
      ['unknownTopic', '【你有好一阵没接话了】'],
    ];
    // 1) dry 预览：块应可见，但不消费任何一次性状态/冷却
    const dry1 = h.buildWakePromptV2(key, 'message', 0, [], { dry: true });
    const dry2 = h.buildWakePromptV2(key, 'message', 0, [], { dry: true });
    for (const [name, marker] of blocks) {
      assert.ok(dry1.includes(marker), `dry 预览应包含 ${name} 块：${marker}`);
      assert.ok(dry2.includes(marker), `dry 第二次仍应包含 ${name} 块（dry 不得消费）`);
    }
    assert.equal(st.postChatReflection.shownAt, undefined, 'dry 不得写 postChatReflection.shownAt');
    assert.equal(st.pendingTeachingReview.shownAt, undefined, 'dry 不得写 pendingTeachingReview.shownAt');
    const obsFile = path.join(h.temp, 'state', 'observation.json');
    assert.equal(fs.existsSync(obsFile), false, 'dry 不得写 observation.json');
    const styleAfterDry = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'style.json'), 'utf8'));
    assert.equal(Number(styleAfterDry?.byKey?.['group:456']?.lastExclaimHintAt || 0), 0, 'dry 不得写 lastExclaimHintAt');

    // 2) 真实投递：deliverPromptNow 用 delivery:true 构建唯一一份；一次性状态此时才消费
    await h.sendWakePromptV2(key, 'message');
    for (let i = 0; i < 100 && !h.calls.prompts.length; i += 1) await new Promise((r) => setImmediate(r));
    assert.ok(h.calls.prompts.length >= 1, '真实唤醒必须投递一次 prompt');
    const delivered = h.calls.prompts.at(-1).content.map((c) => String(c?.text ?? '')).join('\n');
    for (const [name, marker] of blocks) {
      assert.ok(delivered.includes(marker), `真实交付 prompt 必须包含 ${name} 块：${marker}`);
    }
    assert.ok(st.postChatReflection.shownAt > 0, '真实投递后才消费 postChatReflection');
    // 测试替身登记 prompt 时，异步的 DSH 接收结果可能还没返回。
    for (let i = 0; i < 100 && !st.pendingTeachingReview.shownAt; i += 1) await new Promise(r => setImmediate(r));
    assert.ok(st.pendingTeachingReview.shownAt > 0, '真实投递后才消费 pendingTeachingReview');
    assert.equal(fs.existsSync(obsFile), true, '真实投递应写 observation.json');
    const styleAfterReal = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'style.json'), 'utf8'));
    assert.ok(Number(styleAfterReal?.byKey?.['group:456']?.lastExclaimHintAt || 0) > 0, '真实投递后才写 lastExclaimHintAt');
  } finally { await h.close(); }
});

await test('重启加载：save 白名单里的收尾反思/教学回看/等他回话/群友A在说话 不再丢（真实 prompt 验收发现）', async () => {
  const now = Date.now();
  const state = {
    conversations: {
      'group:456': {
        agentToken: 'a'.repeat(32), recentMessages: [], unread: [], bootstrapSent: true,
        postChatReflection: { at: now - 1000, lastSelf: '我最后说的', lastOther: '对方最后说的', summary: '收尾摘要' },
        pendingTeachingReview: { at: now - 1000, items: ['以后发图前先问我'] },
        pendingRequest: { at: now - 1000, ask: '帮我看看这个', asker: '群友' },
        focusHit: { name: '群友A', note: '关注', at: now - 1000, text: '我来了' },
      },
    },
  };
  const h = await bridgeHarness({
    config: {
      socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } },
      fishGuard: { enabled: false }, quietHours: { enabled: false },
      perception: { timeGap: { enabled: false }, ailments: { enabled: false }, environmentTimeline: { enabled: false } },
    },
    files: {
      'state/social-v2.json': JSON.stringify(state),
      'state/teachings.json': { items: [{ key: 'group:456', text: '以后发图前先问我', at: now - 2000 }] },
    },
  });
  try {
    h.setMode('reserved2');
    const st = h.getSocialV2State('group:456');
    assert.equal(st.postChatReflection?.summary, '收尾摘要', 'postChatReflection 必须从 state 恢复');
    assert.equal(st.pendingTeachingReview?.items?.[0], '以后发图前先问我', 'pendingTeachingReview 必须从 state 恢复');
    assert.equal(st.pendingRequest?.ask, '帮我看看这个', 'pendingRequest 必须从 state 恢复');
    assert.equal(st.focusHit?.name, '群友A', 'focusHit 必须从 state 恢复');
    const dry = h.buildWakePromptV2('group:456', 'message', 0, [], { dry: true });
    assert.ok(dry.includes('【上一段收尾之后】'), '加载后的收尾反思必须能进 prompt');
    assert.ok(dry.includes('【刚收尾，先想一下管理员教你的】'), '加载后的教学回看必须能进 prompt');
    assert.ok(dry.includes('【他在等你回话】'), '加载后的「他在等你回话」必须能进 prompt');
  } finally { await h.close(); }
});


await test('教学快照不能代替有出处的原始教学，其他会话也不能代为消费', async () => {
  const at = Date.now();
  const text = '虚构长句'.repeat(20) + '注意结尾的否定';
  const h = await bridgeHarness({ files: {
    'state/teachings.json': { items: [{ key: 'private:123', text, at: at - 1 }] },
  } });
  try {
    h.setMode('reserved2');
    for (const key of ['group:456', 'private:789', 'private:123']) {
      const state = h.getSocialV2State(key);
      state.pendingTeachingReview = { at, items: [text.slice(0, 80)] };
      const out = h.buildWakePromptV2(key, 'message', 0, [], { dry: true });
      assert.equal(out.includes('虚构长句'), key === 'private:123');
      assert.equal(out.includes(text), key === 'private:123');
      assert.equal(state.pendingTeachingReview.shownAt, undefined);
    }
  } finally { await h.close(); }
});

await test('preset 清单空窗：dshPresetIds 为空时不退役已有会话/不轮换 token，复用并打日志；换模式仍退役', async () => {
  const h = await bridgeHarness({
    config: {
      socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 }, quietHours: { enabled: false } },
      fishGuard: { enabled: false },
      perception: { timeGap: { enabled: false }, ailments: { enabled: false }, environmentTimeline: { enabled: false } },
    },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const key = 'group:456';
    const sid = await h.ensureSession(key);
    const st = h.getSocialV2State(key);
    const token = st.agentToken;
    const policy = h.state.sessionPolicies[key];
    assert.ok(String(policy).includes('qq-chat-v2'), `初始会话应挂 qq-chat-v2，实际 ${policy}`);
    const createdBefore = h.calls.created.length;
    const cancelledBefore = h.calls.cancelled.length;

    // 模拟启动瞬间 / agentPresets.list 瞬时失败：清单为空
    h.setPresets([]);
    const reused = await h.ensureSession(key);
    assert.equal(reused, sid, '清单空窗时必须复用已有会话，不得重建');
    assert.equal(st.agentToken, token, '清单空窗时不得轮换 agentToken');
    assert.equal(h.state.sessionPolicies[key], policy, '不得改写已存策略（清单恢复后还要能对上）');
    assert.equal(h.state.sessions[key], sid);
    assert.equal(h.calls.created.length, createdBefore, '不得新建会话');
    assert.equal(h.calls.cancelled.length, cancelledBefore, '不得退役/归档已有会话');
    const bridgeLog = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    assert.match(bridgeLog, /\[preset空窗\][^\n]*复用已有会话[^\n]*group:456/, '清单空窗复用必须打日志');

    // 投递前的 isCurrentSession 检查同样要容错：空窗期内真实投递不能因「权限已变化」被拒
    const delivered = await h.deliverPrompt(key, '', { wakeReason: 'message' });
    assert.notEqual(delivered?.ok, false, `空窗期投递不应失败：${JSON.stringify(delivered)}`);
    assert.equal(h.calls.prompts.length, 1, '空窗期应真正投递一次 prompt');

    // 清单恢复后仍复用同一会话/token，不因空窗期产生退役
    h.setPresets(['standard', 'qq-chat', 'qq-chat-v2']);
    const reused2 = await h.ensureSession(key);
    assert.equal(reused2, sid, '清单恢复后仍是同一会话');
    assert.equal(st.agentToken, token, 'token 仍未轮换');
    assert.equal(h.calls.cancelled.length, cancelledBefore);
    assert.equal(h.calls.created.length, createdBefore);

    // 反面：模式真的变了（即使清单为空）仍必须退役重建/轮换 token，不能过度放行
    const priv = 'private:123';
    const sidP = await h.ensureSession(priv);
    const stP = h.getSocialV2State(priv);
    const tokenP = stP.agentToken;
    h.setPresets([]);
    h.setMode('closed-agent');
    const sidP2 = await h.ensureSession(priv);
    assert.notEqual(sidP2, sidP, '模式切换后即使清单为空也必须退役重建');
    assert.notEqual(stP.agentToken, tokenP, '模式切换退役应轮换 agentToken');
    await new Promise((r) => setImmediate(r));
    assert.ok(h.calls.cancelled.includes(sidP), '旧会话应被停用/归档');
  } finally { await h.close(); }
});

await test('同句认错纠正去重：evidence 与 situation 同时命中只出现一次（同 key/同句，约 60 字）', async () => {
  const now = Date.now();
  const causal = {
    version: 2, pending: [], log: [], sceneMisses: [], stats: { bySource: { 'request:accept': { n: 2, replied: 1 } } },
    guessMisses: [{ at: now - 3600e3, key: 'group:456', detail: '这是示例角色不是你', scene: 'identity' }],
  };
  const h = await bridgeHarness({
    config: {
      allow: { private: ['123'], groups: ['456'] },
      socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false }, wake: { maxWakePerMinute: 0, maxWakePerHour: 0 }, quietHours: { enabled: false } },
      fishGuard: { enabled: false },
      perception: { timeGap: { enabled: false }, ailments: { enabled: false }, environmentTimeline: { enabled: false } },
    },
    files: { 'state/causal.json': JSON.stringify(causal) },
  });
  const KEY = 'group:456';
  const MISS = '最近这种判断你出过错';
  const countMiss = (text) => (String(text).match(new RegExp(MISS, 'g')) || []).length;
  const split = (text) => {
    const ei = text.indexOf('【眼前这些事实】');
    const si = text.indexOf('【先看一眼】');
    return {
      ei, si,
      evidence: ei >= 0 ? text.slice(ei, si > ei ? si : undefined) : '',
      situation: si >= 0 ? text.slice(si) : '',
    };
  };
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const st = h.getSocialV2State(KEY);
    st.bootstrapSent = true;
    const msg = { sender: '群友', text: '这像是示例角色不是你', plain: '这像是示例角色不是你', time: now - 60e3, isSelf: false, seq: 1, messageId: 'm1' };
    st.recentMessages.push(msg);

    // ① 有图/像在说谁（evidence 命中）+ situation 命中：只保留一处（evidence），【先看一眼】不重复
    const p1 = h.buildWakePromptV2(KEY, 'message', 0, [], { dry: true });
    const s1 = split(p1);
    assert.ok(s1.ei >= 0 && s1.si >= 0, '应同时出现 evidence 与 situation 块');
    assert.equal(countMiss(p1), 1, '同一句纠正只能出现一次');
    assert.match(s1.evidence, new RegExp(MISS), '同时命中时保留在【眼前这些事实】');
    assert.doesNotMatch(s1.situation, new RegExp(MISS), '【先看一眼】不得重复同一句');

    // ② evidence 不命中（没图、话里不像在说谁）但 situation 命中：由 situation 展示且只一次
    msg.text = '今天天气不错'; msg.plain = '今天天气不错';
    const p2 = h.buildWakePromptV2(KEY, 'message', 0, [], { dry: true });
    const s2 = split(p2);
    assert.equal(s2.ei, -1, '中性消息不应出现 evidence 块');
    assert.ok(s2.si >= 0, 'situation 仍应出现');
    assert.equal(countMiss(p2), 1, '仍只能出现一次');
    assert.match(s2.situation, new RegExp(MISS), 'evidence 不出现时由【先看一眼】保留');

    // ③ 真实投递（dry 不消费冷却；投递时 situation 才计 15 分钟冷却）：delivered 同样只出现一次
    msg.text = '这像是示例角色不是你'; msg.plain = '这像是示例角色不是你';
    await h.sendWakePromptV2(KEY, 'message');
    for (let i = 0; i < 100 && !h.calls.prompts.length; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.prompts.length, 1, '应真实投递一次');
    const delivered = h.calls.prompts[0].content.map((c) => String(c?.text ?? '')).join('\n');
    const sd = split(delivered);
    assert.equal(countMiss(delivered), 1, '真实交付里同一句也只得一次');
    assert.match(sd.evidence, new RegExp(MISS));
    assert.doesNotMatch(sd.situation, new RegExp(MISS));

    // ④ 投递后 situation 进入 15 分钟冷却，但 evidence 仍命中：纠正仍在 evidence 出现且只一次
    const p3 = h.buildWakePromptV2(KEY, 'message', 0, [], { dry: true });
    const s3 = split(p3);
    assert.ok(s3.ei >= 0, 'evidence 块仍应出现');
    assert.equal(s3.si, -1, 'situation 应被冷却压掉');
    assert.equal(countMiss(p3), 1, '冷却期也只得一次（在 evidence）');
    assert.match(s3.evidence, new RegExp(MISS));
  } finally { await h.close(); }
});

await test('rotateSessionContext 清理：退订旧事件 / 解除唤醒租约 / 清按 key 缓存与模型账本；token 与唤醒配置保留', async () => {
  const h = await bridgeHarness({
    config: { socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
  });
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const KEY = 'group:456';
    const oldSid = await h.ensureSession(KEY);
    const st = h.getSocialV2State(KEY);
    const token = st.agentToken;
    const wakeCfg = JSON.stringify(st.wakeConfig);
    st.bootstrapSent = true;
    // 事件订阅读出：harness 默认没有 forget，这里挂一个记录桩（生产 dsh-client 有 forget，retireSession 已在用）
    const forgotten = [];
    h.api.events.forget = (sid) => forgotten.push(String(sid));
    // 挂起唤醒租约 + 各类按 key 缓存 + 旧会话模型账本
    h.armPendingWakeLease(KEY);
    assert.equal(h.pendingWakeLeaseTimers.has(KEY), true, 'arm 后应存在待解除租约');
    h.lastSendFailed.set(KEY, true);
    h.activeWaits.set(KEY, Date.now());
    h.slangSubmitTimes.set(KEY, [Date.now()]);
    h.feedbackTimes.set(KEY, [Date.now()]);
    h.sessionModels.set(oldSid, { model: 'fixture-model', provider: 'fixture' });

    const r = await h.rotateSessionContext(KEY, { reason: 'unit-cleanup' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.oldSessionId, oldSid);
    assert.deepEqual(forgotten, [oldSid], '必须调用 api.events.forget 退订旧会话');
    assert.equal(h.pendingWakeLeaseTimers.has(KEY), false, '旧唤醒租约必须解除（不留 30 分钟僵尸定时器）');
    assert.equal(h.lastSendFailed.has(KEY), false, 'lastSendFailed 必须清');
    assert.equal(h.activeWaits.has(KEY), false, 'activeWaits 必须清');
    assert.equal(h.slangSubmitTimes.has(KEY), false, 'slangSubmitTimes 必须清');
    assert.equal(h.feedbackTimes.has(KEY), false, 'feedbackTimes 必须清');
    assert.equal(h.sessionModels.has(oldSid), false, '旧会话的模型账本必须清');
    assert.equal(h.state.sessions[KEY], undefined, '旧映射已删，等下次 ensureSession 重建');
    assert.ok(h.calls.cancelled.includes(oldSid), '旧会话必须 stopSessionWork');
    assert.ok(h.calls.archived.includes(oldSid), '旧会话必须归档');
    assert.equal(st.agentToken, token, '换代保留 agentToken（不轮换）');
    assert.equal(JSON.stringify(st.wakeConfig), wakeCfg, '换代保留唤醒配置');
    assert.equal(st.bootstrapSent, true, '换代不清 bootstrapSent');
    // 下次 ensureSession 重建新会话
    const newSid = await h.ensureSession(KEY);
    assert.notEqual(newSid, oldSid, '换代后应重建新会话');
  } finally { await h.close(); }
});

await test('04:00 换代：busy 会话记入 pending 并在后续心跳重试；不阻塞其它会话换代', async () => {
  const h = await bridgeHarness({
    config: { socialV2: { tokenGuard: { enabled: false }, sticker: { enabled: false } } },
    files: { 'state/session-rotate.json': JSON.stringify({ day: '2026-12-14', at: Date.now() - 86400e3 }) },
  });
  const busyTimer = setTimeout(() => {}, 60_000);
  busyTimer.unref?.();
  try {
    h.setMode('reserved2');
    h.setReady(true);
    const G = 'group:456';
    const P = 'private:123';
    const oldG = await h.ensureSession(G);
    const oldP = await h.ensureSession(P);
    const stG = h.getSocialV2State(G);
    // 模拟 04:00 时 G 正在忙（排着唤醒 timer → isConversationBusyV2 判忙）；P 空闲
    stG.pendingWakeTimer = busyTimer;

    const r1 = await h.maybeRotateSessionsDaily(new Date(2026, 11, 15, 4, 5, 0));
    assert.ok(r1 && Array.isArray(r1.results), '首次调用应返回结果');
    assert.ok(h.calls.archived.includes(oldP), '空闲会话 P 必须先换代（不被 busy 会话阻塞）');
    assert.equal(h.state.sessions[P], undefined, 'P 旧映射已删');
    assert.equal(h.state.sessions[G], oldG, 'busy 会话 G 本轮保持旧会话');
    assert.ok(!h.calls.archived.includes(oldG), 'busy 会话不得被停/归档');
    const rec1 = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'session-rotate.json'), 'utf8'));
    assert.equal(rec1.day, '2026-12-15');
    assert.deepEqual(rec1.pending, [G], 'busy 会话必须写入 pending 待重试');
    const log1 = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    assert.match(log1, /每日 04:00 完成：[^\n]*busy 待重试[^\n]*group:456/, '日志应明确记录 busy 待重试');

    // busy 解除，模拟下一次 5 分钟心跳：只重试 pending，不重复换已换过的 P
    clearTimeout(busyTimer);
    stG.pendingWakeTimer = null;
    const r2 = await h.maybeRotateSessionsDaily(new Date(2026, 11, 15, 4, 10, 0));
    assert.ok(r2 && r2.retried === true, '第二次应走 pending 重试');
    assert.ok(h.calls.archived.includes(oldG), 'busy 解除后应重试换代 G');
    assert.equal(h.state.sessions[G], undefined, 'G 旧映射已删');
    assert.equal(h.calls.archived.filter((x) => x === oldP).length, 1, 'P 不得被重复换代');
    const rec2 = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'session-rotate.json'), 'utf8'));
    assert.deepEqual(rec2.pending, [], '重试成功后 pending 清空');
    assert.ok(Number(rec2.retriedAt) > 0, '应记录重试时间');
    const log2 = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    assert.match(log2, /重试 04:00 时忙碌的会话（group:456）/, '重试应有明确日志');
    assert.match(log2, /重试完成：[^\n]*group:456 ok/, '重试完成日志应标出 ok');

    // 第三次心跳：无 pending，不再换代
    const archivedBefore = h.calls.archived.length;
    const r3 = await h.maybeRotateSessionsDaily(new Date(2026, 11, 15, 4, 15, 0));
    assert.equal(r3, undefined, '无 pending 时当天不再执行');
    assert.equal(h.calls.archived.length, archivedBefore, '无 pending 时不得归档任何会话');
  } finally {
    clearTimeout(busyTimer);
    await h.close();
  }
});

await test('全量归档防重复：已归档 victim（fullArchivedAt）淘汰不追加；未归档仍追加；跳过日志节流', async () => {
  const h = await bridgeHarness();
  const prodFull = path.join(process.env.HOME || '', '.dsh', 'surfcore', 'characters', 'char-mvrmbhii', 'memory', 'memory-card-full.jsonl');
  const prodBefore = fs.existsSync(prodFull) ? fs.statSync(prodFull).size : null;
  try {
    const memDir = path.join(h.temp, 'dsh', 'surfcore', 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    const fullJsonl = path.join(memDir, 'memory-card-full.jsonl');
    fs.writeFileSync(fullJsonl, '', 'utf8');
    const cfg = { ...DEFAULT_MEMORY_CARD_CONFIG, maxRecords: 100 };
    const now = Date.now();
    // 满卡淘汰夹具：100 条保留记录 + 1 条 importance 最低的 victim；add 新记录时淘汰 victim。
    const evictVictim = ({ id, fullArchivedAt }) => {
      const card = createEmptyCard(now);
      const victim = {
        id, source: 'qq-group', speaker: '群友', text: `旧记录 ${id}`, tags: [], importance: 10,
        pinned: false, isInitial: false, createdAt: new Date(now - 86400e3).toISOString(),
        fullArchivedAt: fullArchivedAt ?? '', media: [],
      };
      card.records = [victim];
      for (let i = 0; i < 99; i += 1) {
        card.records.push({
          id: `keep-${id}-${i}`, source: 'qq-group', speaker: '群友', text: `保留 ${i}`, tags: [],
          importance: 80 + (i % 10), pinned: false, isInitial: false,
          createdAt: new Date(now - 3600e3 + i * 1000).toISOString(), media: [],
        });
      }
      addMemoryRecord(card, {
        source: 'qq-owner', text: `新来的未归档记录 ${id}`, isOwner: true, private: true, direct: true,
        conversationKey: 'private:123', createdAt: new Date(now).toISOString(),
      }, cfg, now);
      return { card, victim, evicted: !card.records.some((r) => r.id === id) };
    };

    // ① 已归档 victim（fullArchivedAt 非空）：淘汰但不追加；连打 3 次，日志 60s 节流为 1 条
    for (let i = 0; i < 3; i += 1) {
      const r = evictVictim({ id: `archived-victim-${i}`, fullArchivedAt: '2026-12-14T10:00:00.000Z' });
      assert.equal(r.evicted, true, `第 ${i + 1} 个已归档 victim 应被淘汰`);
    }
    assert.equal(fs.readFileSync(fullJsonl, 'utf8'), '', '已归档 victim 不得追加进全量归档（防 evicted 双胞胎）');
    const logText = fs.readFileSync(path.join(h.temp, 'state', 'bridge.log'), 'utf8');
    const skipLogs = logText.match(/跳过已归档淘汰记录的重复追加/g) || [];
    assert.equal(skipLogs.length, 1, `跳过日志必须 60s 节流（实际 ${skipLogs.length} 条）`);
    assert.match(logText, /跳过已归档淘汰记录的重复追加：1 条[^\n]*fullArchivedAt=2026-12-14T10:00:00\.000Z/, '节流日志应带条数/最近 id/时间戳');

    // ② 未归档 victim（fullArchivedAt 空）：仍照常追加，带 evictedAt，内容不丢
    const u = evictVictim({ id: 'unarchived-victim', fullArchivedAt: '' });
    assert.equal(u.evicted, true, '未归档 victim 应被淘汰');
    const lines = fs.readFileSync(fullJsonl, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, '未归档 victim 必须追加一行');
    const row = JSON.parse(lines[0]);
    assert.equal(row.id, 'unarchived-victim');
    assert.equal(row.text, '旧记录 unarchived-victim', 'victim 内容字段必须保留');
    assert.equal(row.fullArchivedAt, '', '未归档 victim 的 fullArchivedAt 仍为空');
    assert.ok(!Number.isNaN(Date.parse(row.evictedAt)), '追加行应带合法 evictedAt');
    assert.equal(row.evictedAt, new Date(row.evictedAt).toISOString());

    // ③ 空白 fullArchivedAt 也按未归档处理（不误杀）
    const w = evictVictim({ id: 'blank-fa-victim', fullArchivedAt: '   ' });
    assert.equal(w.evicted, true);
    const lines2 = fs.readFileSync(fullJsonl, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines2.length, 2, '空白 fullArchivedAt 视为未归档，仍应追加');

    // 安全：整个测试只写 harness 临时目录，不得碰生产全量归档
    const prodAfter = fs.existsSync(prodFull) ? fs.statSync(prodFull).size : null;
    assert.equal(prodAfter, prodBefore, '不得写生产全量归档');
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
