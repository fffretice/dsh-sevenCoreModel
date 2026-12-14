#!/usr/bin/env node
/**
 * test-history-index.mjs — 记忆Wiki P0 自测（≥8 条断言）
 *
 * 覆盖：
 *   1) 构建：多来源解析（session-log / memory-full / inbox / experience / diary / room / narrative / teaching）
 *   2) bigram 命中（中文 2 字词）
 *   3) 去重幂等（重复构建 inserted=0，行数不变）
 *   4) 时间过滤 / conv 过滤 / speaker 过滤 / kind 过滤 / visibility 过滤
 *   5) 脱敏（sk-/Bearer/长 hex 写库前替换）
 *   6) 空查询（按时间倒序列出）
 *   7) 坏输入（日期/limit 非法 → ok:false, exit 1）
 *   8) 超时保护（--timeout 0 → ok:false 超时）
 *   9) 只见 her 的 QQ 会话（cwd 不同的 PM/子智能体会话整份跳过）
 *  10) 真实库冒烟（若 state/history-index.sqlite 存在：表情包/视频查询有结果且带 evidence id）
 *
 * 用法：node scripts/test-history-index.mjs
 * 退出码：全过 0；有失败 1。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUILD = path.join(HERE, 'build-history-index.mjs');
const SEARCH = path.join(HERE, 'history-search.mjs');
const REAL_DB = path.join(ROOT, 'state', 'history-index.sqlite');

const HER_CWD = path.join(ROOT, 'state', 'agents');
const SESSION_DIR_NAME = '--' + HER_CWD.replace(/^[A-Za-z]:/, '').replace(/[/\\]+/g, '-').replace(/^-+|-+$/g, '') + '--';

// ────────────────────────────────────────────────────────────── 断言收集
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}\n`);
}
function eq(name, actual, expected, extra = '') {
  check(name, actual === expected, `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}${extra ? ` ${extra}` : ''}`);
}

// ────────────────────────────────────────────────────────────── 子进程
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024, ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}
function runJson(args, opts = {}) {
  const r = run(process.execPath, args, opts);
  const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
  let json = null;
  try { json = JSON.parse(line); } catch { json = null; }
  return { ...r, json };
}
function build(args) {
  // 构建脚本输出的是多行 pretty JSON；CLI 是单行 JSON，两者分开解析
  const r = run(process.execPath, [BUILD, ...args]);
  let json = null;
  try { json = JSON.parse((r.stdout || '').trim()); } catch { json = null; }
  return { ...r, json };
}
function search(args) {
  // bridge 约定：--json 放最后
  return runJson([SEARCH, ...args, '--json']);
}

// ────────────────────────────────────────────────────────────── 夹具
function w(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function jsonl(rows) { return rows.map((r) => JSON.stringify(r)).join('\n') + '\n'; }

function makeFixture(tmp) {
  const sessionsDir = path.join(tmp, 'sessions', SESSION_DIR_NAME); // build --sessions-dir 直接指向该目录
  const memoryDir = path.join(tmp, 'memory');
  const stateDir = path.join(tmp, 'state');

  // 会话 A：她自己的 QQ 会话（group + private 两个 turn）
  const sessionA = [
    { type: 'session', version: 4, id: 'session-test-a', createdAt: 1793600000000, cwd: HER_CWD },
    { type: 'turn/start', seq: 5, time: 1793600000000, data: { turn: 1 } },
    {
      type: 'user/message', seq: 10, time: 1793600000000, data: {
        content: [{
          type: 'text',
          text: [
            '【当前时间】2026/11/02 10:00:00（Asia/Shanghai）',
            '',
            '【本轮会话】group:1000000002。这一轮所有发送工具里的 key 必须填「group:1000000002」。',
            '',
            // 近况行只在【环境时间线】段内解析（真实 prompt 格式）；不在段内的同形行不计（防注入回灌）。
            '【环境时间线】在场：2 人（活跃）',
            '在聊：今天的视频真好看',
            '- 3 小时前 群友 今天的视频真好看',
            '- 2 小时前 管理员 这个表情包不错',
            '- 1 小时前 你 我也觉得视频好看',
            '',
            '（后面是大段系统提示，不应入库）',
          ].join('\n'),
        }],
      },
    },
    {
      type: 'tool/call', seq: 11, time: 1793600001000, data: {
        turn: 1, callId: 'call_a1', name: 'mcp__snowluma__qq_send_message',
        arguments: JSON.stringify({
          key: 'group:1000000002',
          messages: '发消息测试 Bearer abcdefghijklmnopqrstuvwxyz 和 5eb546d06010d5a2cbeec0369fd511896d112eeaa7f89568',  // release-audit: allow（测试夹具里的假密钥/假令牌，非真实凭据）
        }),
      },
    },
    {
      type: 'tool/result', seq: 12, time: 1793600002000, data: {
        turn: 1,
        message: {
          role: 'tool', isError: true, toolCallId: 'call_a2',
          content: [{ type: 'text', text: 'Error: 发送失败：【说话前检查】你最近 3 条里有 3 条是同型，先停一下。' }],
        },
      },
    },
    {
      type: 'assistant/message', seq: 13, time: 1793600003000, data: {
        turn: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '思考不应入库' },
            { type: 'text', text: '这轮我不发了，先看看群里的视频。' },
          ],
        },
      },
    },
    { type: 'turn/start', seq: 15, time: 1793600100000, data: { turn: 2 } },
    {
      type: 'user/message', seq: 20, time: 1793600100000, data: {
        content: [{
          type: 'text',
          text: [
            '【当前时间】2026/11/03 09:00:00（Asia/Shanghai）',
            '',
            '【本轮会话】private:1000000001。',
            '',
            '【环境时间线】在场：1 人（安静）',
            '- 5 分钟前 管理员 早点睡',
            '- 4 分钟前 你 好，我这就睡',
          ].join('\n'),
        }],
      },
    },
    {
      type: 'tool/call', seq: 21, time: 1793600101000, data: {
        turn: 2, callId: 'call_b1', name: 'mcp__snowluma__qq_send_private_message',
        arguments: JSON.stringify({ userId: '1000000001', message: '好，我这就睡' }),
      },
    },
  ];
  w(path.join(sessionsDir, 'session-test-a', 'session.v4.jsonl'), jsonl(sessionA));

  // 会话 B：cwd 不是她的 agents 目录（PM/子智能体）→ 必须整份跳过
  const sessionB = [
    { type: 'session', version: 4, id: 'session-test-pm', createdAt: 1793600000000, cwd: '/Users/{{USER}}/SurfCore' },
    { type: 'turn/start', seq: 5, time: 1793600000000, data: { turn: 1 } },
    {
      type: 'user/message', seq: 10, time: 1793600000000, data: {
        content: [{ type: 'text', text: '【当前时间】2026/11/02 10:00:00（Asia/Shanghai）\n【本轮会话】group:1000000002\n- 1 小时前 群友 PM不应该被索引' }],
      },
    },
    {
      type: 'tool/call', seq: 11, time: 1793600001000, data: {
        turn: 1, callId: 'call_pm', name: 'mcp__snowluma__qq_send_message',
        arguments: JSON.stringify({ key: 'group:1000000002', messages: 'PM不应该被索引的发送' }),
      },
    },
    {
      type: 'assistant/message', seq: 12, time: 1793600002000, data: {
        turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'PM不应该被索引的笔记' }] },
      },
    },
  ];
  w(path.join(sessionsDir, 'session-test-pm', 'session.v4.jsonl'), jsonl(sessionB));

  // 记忆归档
  w(path.join(memoryDir, 'memory-card-full.jsonl'), jsonl([
    { id: 'mem_test1', source: 'qq-owner', text: '管理员说喜欢看视频剪辑', createdAt: '2026-11-01T10:00:00.000Z', conversationKey: 'private:1000000001', private: true },
    { id: 'mem_test2', source: 'qq-group', text: '群里发的表情包合集 key=sk-abcdefghijklmnopqrstuvwxyz1234', createdAt: '2026-11-02T10:00:00.000Z', conversationKey: 'group:1000000002' },
    { id: 'mem_test3', source: 'pet-owner', text: '宠物相关记忆', createdAt: '2026-11-02T11:00:00.000Z', conversationKey: '' },
  ]));
  // 入站消息
  w(path.join(memoryDir, 'memory-inbox.jsonl.1'), jsonl([
    { at: '2026-11-30T05:24:03.184Z', platform: 'qq', kind: 'group', sender: '群友A', senderId: '1', groupId: '1000000002', isOwner: false, isSelf: false, conversationKey: 'group:1000000002', text: '消息入口的测试视频', private: false },
    { at: '2026-11-30T05:25:00.000Z', platform: 'qq', kind: 'group', sender: '我', senderId: '9', groupId: '1000000002', isOwner: false, isSelf: true, conversationKey: 'group:1000000002', text: '收到啦', private: false },
  ]));

  // 经验纠正（负向入库，正向不入库）
  w(path.join(stateDir, 'experience', 'records.jsonl'), jsonl([
    { id: 'exp_neg', kind: 'self', at: 1793600000000, env: { key: 'private:1000000001', visibility: 'private' }, situation: '测试纠正：别在群里问', outcome: { feedback: { type: 'corrected', valence: -1, direct: true } } },
    { id: 'exp_pos', kind: 'self', at: 1793600000000, env: { key: 'group:1000000002', visibility: 'public' }, situation: '测试正向不应入库', outcome: { feedback: { type: 'engaged', valence: 1, direct: true } } },
  ]));

  // 日记 / 房间 / 叙事
  w(path.join(stateDir, 'diary', '2026-11-02.md'), '# 2026-11-02 日记\n\n## 09:30 · 平静\n\n测试日记内容。\n');
  w(path.join(stateDir, 'room', '2026-11-02.md'), '## 10:00\n\n测试房间内容。\n');
  w(path.join(stateDir, 'narrative.jsonl'), jsonl([
    { date: '2026-11-02', text: '测试叙事内容。', mood: '平静', at: 1793600000000 },
  ]));

  // 教学 / 候选
  w(path.join(stateDir, 'teachings.json'), JSON.stringify({ items: [{ text: '测试教学：先看再发', at: 1793600000000, key: 'private:1000000001' }] }));
  w(path.join(stateDir, 'pending-rules.json'), JSON.stringify({ items: [{ text: '测试候选：重复提问', at: 1793600000000 }] }));

  return { sessionsDir, memoryDir, stateDir, db: path.join(tmp, 'index.sqlite'), report: path.join(tmp, 'build.json') };
}

// ────────────────────────────────────────────────────────────── 主流程
function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'history-index-test-'));
  const fx = makeFixture(tmp);
  const baseArgs = ['--db', fx.db, '--out', fx.report, '--sessions-dir', fx.sessionsDir, '--memory-dir', fx.memoryDir, '--state-dir', fx.stateDir];
  const sargs = ['--db', fx.db];

  // ── 1. 构建
  const b1 = build(baseArgs);
  check('构建成功（exit 0 + ok:true）', b1.status === 0 && b1.json?.ok === true, `status=${b1.status} stdout=${(b1.stdout || '').slice(0, 120)} stderr=${(b1.stderr || '').slice(0, 160)}`);
  const report = b1.json ? JSON.parse(fs.readFileSync(fx.report, 'utf8')) : null;
  check('构建统计落盘（history-index-build.json）', Boolean(report && report.rows && report.coverage), report ? `total=${report.rows.total}` : 'missing');
  eq('夹具总行数', report?.rows?.total, 20, JSON.stringify(report?.rows?.byKind || {}));
  for (const k of ['msg', 'sent', 'fact', 'correction', 'diary', 'room', 'note', 'teaching']) {
    check(`来源类型 ${k} 有入库`, (report?.rows?.byKind?.[k] || 0) > 0, `n=${report?.rows?.byKind?.[k] || 0}`);
  }

  // ── 2. bigram 命中（中文 2 字词）
  const q2 = search([...sargs, '--q', '视频', '--limit', '20']);
  check('中文 2 字词 bigram 命中（视频）', q2.json?.ok === true && q2.json.count >= 3, `count=${q2.json?.count}`);
  const q3 = search([...sargs, '--q', '表情包', '--limit', '20']);
  check('中文 3 字词 bigram OR 命中（表情包）', q3.json?.ok === true && q3.json.count >= 1, `count=${q3.json?.count}`);
  const qLatin = search([...sargs, '--q', 'REDACTED', '--limit', '5']);
  check('英文 FTS 命中脱敏标记（REDACTED）', qLatin.json?.ok === true && qLatin.json.count >= 1, `count=${qLatin.json?.count}`);

  // ── 3. 去重幂等
  const b2 = build(baseArgs);
  const report2 = b2.json ? JSON.parse(fs.readFileSync(fx.report, 'utf8')) : null;
  check('重复构建 insertedThisRun=0（幂等）', typeof report2?.rows?.insertedThisRun === 'number' && report2.rows.insertedThisRun === 0, `actual=${report2?.rows?.insertedThisRun}`);
  eq('重复构建总行数不变', report2?.rows?.total, report?.rows?.total);

  // ── 4. 过滤
  const fConv = search([...sargs, '--conv', 'group:1000000002', '--limit', '50']);
  check('conv 过滤正确', fConv.json?.ok === true && fConv.json.count > 0 && fConv.json.hits.every((h) => h.conv === 'group:1000000002'), `count=${fConv.json?.count}`);
  const fTime = search([...sargs, '--from', '2026-11-03', '--to', '2026-11-03', '--limit', '50']);
  check('时间过滤正确（11-03 当天）', fTime.json?.ok === true && fTime.json.count > 0 && fTime.json.hits.every((h) => h.day === '2026-11-03'), `count=${fTime.json?.count}`);
  const fTime2 = search([...sargs, '--from', '2026-11-02', '--to', '2026-11-02', '--limit', '50']);
  check('时间过滤排除范围外', fTime2.json?.ok === true && fTime2.json.hits.every((h) => h.day === '2026-11-02'), `count=${fTime2.json?.count}`);
  const fSpk = search([...sargs, '--speaker', 'owner', '--limit', '50']);
  check('speaker 过滤正确', fSpk.json?.ok === true && fSpk.json.count > 0 && fSpk.json.hits.every((h) => h.speaker === 'owner'), `count=${fSpk.json?.count}`);
  const fKind = search([...sargs, '--kind', 'fact', '--limit', '50']);
  check('kind 过滤正确', fKind.json?.ok === true && fKind.json.count === 3 && fKind.json.hits.every((h) => h.kind === 'fact'), `count=${fKind.json?.count}`);
  const fVis = search([...sargs, '--visibility', 'group:1000000002', '--limit', '50']);
  check('visibility 过滤正确', fVis.json?.ok === true && fVis.json.count > 0 && fVis.json.hits.every((h) => h.visibility === 'group:1000000002'), `count=${fVis.json?.count}`);

  // ── 5. 脱敏
  const db = new DatabaseSync(fx.db, { readOnly: true });
  const rows = db.prepare('SELECT id, text FROM docs').all();
  const raw = rows.map((r) => String(r.text)).join('\n');
  check('脱敏：sk- 密钥不落库', !/sk-[A-Za-z0-9]{10,}/.test(raw), '');
  check('脱敏：Bearer token 不落库', !/Bearer\s+[A-Za-z0-9]{16,}/.test(raw), '');
  check('脱敏：48 位私聊 token 不落库', !/\b[A-Fa-f0-9]{32,}\b/.test(raw), '');
  check('脱敏：替换标记存在', raw.includes('[REDACTED]'), '');
  const sentRow = rows.find((r) => String(r.text).includes('发消息测试'));
  check('脱敏：发送文本里的 token 被替换', Boolean(sentRow) && /\[REDACTED\]/.test(String(sentRow.text)) && !/5eb546d06010/.test(String(sentRow.text)), sentRow ? '' : 'sent row missing');
  check('大段系统提示未入库', !raw.includes('后面是大段系统提示'), '');
  check('assistant reasoning 未入库', !raw.includes('思考不应入库'), '');
  check('PM/子智能体会话未入库', !raw.includes('PM不应该被索引'), '');
  db.close();

  // ── 6. 空查询 + limit 上限 + 单条 ≤200 + id 唯一
  const qEmpty = search([...sargs, '--limit', '3']);
  const ats = (qEmpty.json?.hits || []).map((h) => h.at);
  check('空查询按时间倒序列出', qEmpty.json?.ok === true && qEmpty.json.count === 3 && ats.every((v, i) => i === 0 || ats[i - 1] >= v), `ats=${ats.join(',')}`);
  const qCap = search([...sargs, '--limit', '500']);
  check('limit 硬上限 50', qCap.json?.ok === true && qCap.json.count <= 50, `count=${qCap.json?.count}`);
  const qAll = search([...sargs, '--limit', '50']);
  const ids = (qAll.json?.hits || []).map((h) => h.id);
  check('单条 text ≤200 字', (qAll.json?.hits || []).every((h) => h.text.length <= 200), `max=${Math.max(0, ...(qAll.json?.hits || []).map((h) => h.text.length))}`);
  check('evidence id 唯一且非空', ids.length > 0 && new Set(ids).size === ids.length && ids.every(Boolean), `n=${ids.length}`);
  check('每条 hit 字段齐全（契约 §3）', (qAll.json?.hits || []).every((h) => ['id', 'at', 'day', 'conv', 'kind', 'speaker', 'text', 'src', 'srcRef', 'visibility'].every((k) => k in h)), '');

  // ── 7. 坏输入
  const bad1 = search([...sargs, '--from', '2026-13-99']);
  check('坏输入：日期非法 → ok:false exit 1', bad1.json?.ok === false && bad1.status === 1, `status=${bad1.status}`);
  const bad2 = search([...sargs, '--limit', 'abc']);
  check('坏输入：limit 非法 → ok:false exit 1', bad2.json?.ok === false && bad2.status === 1, `status=${bad2.status}`);
  const bad3 = search([...sargs, '--speaker', 'nobody']);
  check('坏输入：speaker 非法 → ok:false', bad3.json?.ok === false, '');
  const bad4 = search(['--db', path.join(tmp, 'nope.sqlite'), '--q', 'x']);
  check('坏输入：索引不存在 → ok:false', bad4.json?.ok === false, '');

  // ── 8. 超时保护
  const to = search([...sargs, '--q', '视频', '--timeout', '0']);
  check('超时保护：--timeout 0 → ok:false 超时', to.json?.ok === false && /超时/.test(String(to.json?.error)), `error=${to.json?.error}`);

  // ── 9. 真实索引冒烟（若已构建）
  if (fs.existsSync(REAL_DB)) {
    const r1 = search(['--db', REAL_DB, '--q', '表情包', '--conv', 'group:1000000002', '--limit', '5']);
    check('真实库：表情包+群过滤有结果且带 evidence id', r1.json?.ok === true && r1.json.count > 0 && r1.json.hits.every((h) => h.id && h.conv === 'group:1000000002'), `count=${r1.json?.count}`);
    const r2 = search(['--db', REAL_DB, '--q', '视频', '--limit', '5']);
    check('真实库：中文 2 字词（视频）命中', r2.json?.ok === true && r2.json.count > 0, `count=${r2.json?.count}`);
    const r3 = search(['--db', REAL_DB, '--limit', '1']);
    check('真实库：查询耗时 < 700ms（bridge 1s 硬超时内）', r3.json?.ok === true && r3.json.tookMs < 700, `tookMs=${r3.json?.tookMs}`);
  } else {
    check('真实库冒烟（跳过：未构建）', true, 'state/history-index.sqlite 不存在，先跑 build-history-index.mjs');
  }

  // ── 汇总
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  process.stdout.write(`\n===== ${passed} passed, ${failed} failed, ${results.length} total =====\n`);
  process.stdout.write(`fixture: ${tmp}\n`);
  if (failed) {
    process.stdout.write('失败项：\n');
    for (const r of results.filter((x) => !x.ok)) process.stdout.write(`  - ${r.name} ${r.detail ? `(${r.detail})` : ''}\n`);
  }
  process.exit(failed ? 1 : 0);
}

try {
  main();
} catch (err) {
  process.stderr.write(`测试异常：${err?.stack || err}\n`);
  process.exit(1);
}
