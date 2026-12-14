// 身份硬编码回归（2026-12-09）
//
// 起因：DSH 预设里曾写死一条「截图里出现你的头像/昵称……那就是你自己；拿不准时按
// 『可能是自己』处理」——角色反复把别人发的「招牌词 / 蓝发招牌词娘」认成自己，这条
// 自动认领就是硬源头。管理员批准删掉，改成「先核对账号/UID，能确认再认」。
//
// 这个测试钉四件事（纯静态，不连 DSH、不连 QQ、不联网、不改任何文件）：
//   1) 预设权威源 dsh/agent-presets/qq-chat-v2/agent.cordis.yml 不含旧话术；
//   2) 生成物 plugins/surfcore/presets/qq-chat-v2.patch.yml 同样不含（防止源改了没重跑生成脚本，
//      或有人手改生成物把旧话术带回来）；
//   3) 写死的外貌/默认形象描述（DeepSeek 招牌词 / 默认 Q 版形象）不回来，
//      qq_get_self_image 的说明保持「以实际看到的头像为准」；
//   4) 代码侧（bridge / purpose-engine / bili-memory / self-identity / mcp-snowluma-safe）不再把
//      招牌词/招牌词/DeepSeek 当她的身份：isDirectedAtAi 只认通用 AI 词、图片+关键词免概率捷径删除、
//      FISH_RE/fishRecent 鱼话题特判删除、selfNickname 不再兜底 deepseek、默认关键词不再含鱼词、
//      身份认领文案改成「先核对账号/UID/主页锚点，拿不准先问」。
//
// 用法：node scripts/test-identity-hardcodes.mjs

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

// ═══════════════════════════════════════════════════════════════════════════
// 预设侧
// ═══════════════════════════════════════════════════════════════════════════

const TARGETS = [
  ['预设源', 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml'],
  ['生成物', 'plugins/surfcore/presets/qq-chat-v2.patch.yml'],
];

/** 旧的「自动认领自己 / 写死形象」话术。出现任意一条都算回归。 */
const FORBIDDEN = [
  '拿不准时按「可能是自己」',
  '那就是你自己',
  'DeepSeek 招牌词',
  '默认 Q 版形象',
  // 旧句的判定桥：把「与你平台身份一致」直接推导成「是你」。
  '与你平台身份一致',
  // 2026-12-14：安全规则里的 ownerQQ 占位符不得原样进提示词（管理员用「管理员」指代）。
  'ownerQQ，控制台可设置',
];

/** 新口径必须还在（整段删掉同样会让身份判断失去护栏）。 */
const REQUIRED = [
  '【图里可能是你，也可能不是】',
  '能确认是同一个账号/主页',
  '别自动认领',
  'qq_get_self_image 可看你现在的 QQ 头像；以实际看到的为准',
];

let failures = 0;
for (const [label, rel] of TARGETS) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) {
    failures += 1;
    console.error(`❌ ${label}不存在：${rel}`);
    continue;
  }
  const text = fs.readFileSync(file, 'utf8');
  for (const bad of FORBIDDEN) {
    if (text.includes(bad)) {
      failures += 1;
      console.error(`❌ ${label}仍含身份硬编码「${bad}」：${rel}`);
    } else {
      console.log(`✅ ${label}不含「${bad}」`);
    }
  }
  for (const good of REQUIRED) {
    if (text.includes(good)) {
      console.log(`✅ ${label}含新口径「${good.length > 24 ? `${good.slice(0, 24)}…` : good}」`);
    } else {
      failures += 1;
      console.error(`❌ ${label}缺新口径「${good}」：${rel}`);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 代码侧（2026-12-09 identity-hard）
//
// 静态读源码 + 只把 isDirectedAtAi 这个纯函数从源码里截出来求值做行为断言；
// 不初始化 bridge、不读 config/state、不发消息。
// ═══════════════════════════════════════════════════════════════════════════

const readSource = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const BRIDGE = readSource('src/bridge.js');
const PURPOSE = readSource('src/purpose-engine.js');
const BILI = readSource('src/bili-memory.js');
const SELF = readSource('src/self-identity.js');
const MCP = readSource('src/mcp-snowluma-safe.js');

/** 鱼词（身份/兴趣都不该写死成她）。 */
const FISH_IDENTITY = /招牌词|招牌词|鱼娘|鱼灾/;
/** 身份/模型词（不是她的名字，也不是「在说她」的判定词）。 */
const IDENTITY_WORD = /deepseek|深度求索|d指导|d老师|d师傅|ds\b/i;

function expect(ok, message) {
  if (ok) {
    console.log(`✅ ${message}`);
  } else {
    failures += 1;
    console.error(`❌ ${message}`);
  }
}

/** 取源码里从 startMarker 到 endMarker 之间的片段；找不到返回 ''。 */
function section(src, startMarker, endMarker) {
  const i = src.indexOf(startMarker);
  if (i < 0) return '';
  const j = src.indexOf(endMarker, i + startMarker.length);
  if (j < 0) return '';
  return src.slice(i, j);
}

/** 去掉行注释/块注释后再做「代码里还有没有鱼词」这类判断（注释里可以记录历史原因）。 */
function stripComments(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

// 1) isDirectedAtAi：aiMention 只认通用 AI 词；鱼词/DeepSeek 不再判成「在说她」
const aiFn = section(BRIDGE, 'function isDirectedAtAi(', '\n\n  // 活跃期批量检测用的');
expect(aiFn.length > 0, 'bridge.js 仍保留 isDirectedAtAi');
const aiLine = /const aiMention = \/(.+?)\/\.test\(lower\);/.exec(aiFn);
expect(Boolean(aiLine), 'isDirectedAtAi 仍保留 aiMention 判定');
const aiSrc = aiLine ? aiLine[1] : '';
expect(!FISH_IDENTITY.test(aiSrc), 'aiMention 不再包含鱼词（招牌词/招牌词/招牌词）');
expect(!/deepseek|深度求索|d指导|d老师|d师傅|\bds\b/i.test(aiSrc), 'aiMention 不再包含 DeepSeek/DS 身份词');
expect(
  ['claude', 'chatgpt', 'gpt', 'ai', '人工智障', '机器人', '模型'].every((word) => aiSrc.includes(word)),
  'aiMention 保留通用 AI 词（claude/chatgpt/gpt/ai/人工智障/机器人/模型）'
);
// 行为断言：直接执行源码里截出来的纯函数（离线、不依赖 bridge 启动）。
let judge = null;
try {
  judge = new Function(`return (${aiFn.trim()});`)();
} catch (error) {
  expect(false, `isDirectedAtAi 源码可独立求值：${error?.message ?? error}`);
}
if (judge) {
  expect(judge('招牌词好强') === false, '「招牌词好强」不再判成在说她');
  expect(judge('DeepSeek V3 怎么样') === false, '「DeepSeek V3 怎么样」不再判成在说她');
  expect(judge('招牌词今天真可爱') === false, '「招牌词今天真可爱」不再判成在说她');
  expect(judge('你比 DeepSeek 强吗') === true, '「你比 DeepSeek 强吗」仍靠「你…强」判定为在问她');
  expect(judge('你有claude一半强吗') === true, '「你有claude一半强吗」仍判定为在问她');
}

// 2) 图片 + 关键词免概率唤醒：整条硬捷径删除，图片回到正常概率/表情规则
expect(!BRIDGE.includes('keywordHit'), '图片+关键词免概率捷径已删除（keywordHit 不再存在）');
expect(!BRIDGE.includes('图+关键词命中'), '「图+关键词命中→唤醒」日志已删除');
const img = section(BRIDGE, '纯图片消息（2026-10-30）', '[图片] 处理失败');
const imgCode = stripComments(img);
expect(img.length > 0, '纯图片分支仍存在');
expect(!imgCode.includes('关键词'), '纯图片分支不再因近 30 分钟出现关键词绕过概率');
expect(!/招牌词|招牌词|鱼娘|鱼灾/.test(imgCode), '纯图片分支不再有鱼词特判');
expect(!imgCode.includes('let fishy'), '图片分支不再计算 fishy 概率加成');
expect(imgCode.includes('Math.random() < wakeProb'), '图片仍按正常概率唤醒');
expect(imgCode.includes('stickerWakeProbability'), '表情仍按正常表情规则处理');

// 3) FISH_RE / fishRecent：鱼话题不再 1.0 兴趣、不再降低主动开口门槛
expect(!BRIDGE.includes('FISH_RE'), 'FISH_RE 鱼词兴趣特判已删除');
expect(!stripComments(BRIDGE).includes('fishRecent'), 'fishRecent 鱼词特判全部删除（含影子概率日志）');
expect(!BRIDGE.includes('/招牌词|'), 'bridge 源码不再有 /招牌词|.../ 形式的鱼词正则判断');
const interestLine = /const INTEREST_RE = \/(.+?)\/i;/.exec(BRIDGE);
expect(Boolean(interestLine), '普通兴趣 INTEREST_RE 仍保留');
const interestSrc = interestLine ? interestLine[1] : '';
expect(!FISH_IDENTITY.test(interestSrc), 'INTEREST_RE 不再含鱼词');
expect(!/deepseek/i.test(interestSrc), 'INTEREST_RE 不再含 DeepSeek 身份词');
expect(interestSrc.includes('学马氏') && interestSrc.includes('pcr'), 'INTEREST_RE 保留学马/pcr 等普通兴趣');
const recentInterest = section(BRIDGE, 'function recentInterest(', '\nfunction currentDrive(');
const recentInterestCode = stripComments(recentInterest);
expect(recentInterest.length > 0, 'recentInterest 仍存在');
expect(!/FISH_RE|招牌词|招牌词|鱼娘|鱼灾/.test(recentInterestCode), 'recentInterest 不再给鱼话题 1.0 兴趣');
expect(recentInterestCode.includes('INTEREST_RE.test') && recentInterestCode.includes('0.55'), 'recentInterest 保留普通兴趣 0.55');
const drive = section(BRIDGE, '② 群聊（2026-10-31 放开）', "scheduleWakeV2(key, 'drive')");
const driveCode = stripComments(drive);
expect(drive.length > 0, '群聊主动开口（drive）分支仍存在');
expect(!/fishRecent/.test(driveCode), 'drive 群聊主动开口不再有 fishRecent 降门槛');
expect(/needDrive = 0\.5/.test(driveCode), '群聊主动开口的 drive 门槛回到 0.5');
expect(/needQuiet = hot \? 0 : 3/.test(driveCode), '安静门槛只由热聊决定，不再看鱼话题');

// 4) selfNickname：登录兜底不再把 deepseek 当她的名字；网关取到真昵称仍要用
expect(BRIDGE.includes("let selfNickname = '';"), "selfNickname 兜底改为空串（取不到就不按名字匹配）");
expect(!/let selfNickname = 'deepseek'/.test(BRIDGE), "selfNickname 不再兜底 'deepseek'");
expect(
  /selfNickname = String\(login\.nickname\)\.toLowerCase\(\)/.test(BRIDGE),
  '网关登录后仍会写入真实昵称'
);
expect(
  BRIDGE.includes('if (selfNickname && (lower.includes('),
  '空昵称时名字匹配有 guard，不会拿空串误匹配'
);
expect(!BRIDGE.includes("'旧名', 'deepseek'"), 'owner 教学规则默认自我昵称列表也不再含 deepseek');

// 5) 死代码里的写死外貌：删掉；保留「以 qq_get_self_image 实际头像为准」
expect(!BRIDGE.includes('现在的样子：浅蓝短发'), '从未插值的写死外貌字符串已删除');
expect(!/浅蓝短发|白花发饰|半垂眼/.test(BRIDGE), '代码里不再写死她的外貌描述');
expect(BRIDGE.includes('qq_get_self_image 看一眼'), '保留「以 qq_get_self_image 实际头像为准」的普通提示');

// 6) 代码默认关键词：不再带着已删的身份/鱼词
const mustLine = /mustReplyKeywords: \[([^\]]*)\]/.exec(BRIDGE);
expect(Boolean(mustLine), 'bridge.js 仍有默认 mustReplyKeywords');
const mustSrc = mustLine ? mustLine[1] : '';
expect(!IDENTITY_WORD.test(mustSrc), '默认 mustReplyKeywords 不再含 DeepSeek/DS/身份词');
expect(!FISH_IDENTITY.test(mustSrc), '默认 mustReplyKeywords 不再含鱼词');
expect(!/角色/.test(mustSrc), '默认 mustReplyKeywords 不含具体角色名');
const recLine = /recommendedKeywords: \[([^\]]*)\]/.exec(BRIDGE);
expect(Boolean(recLine), 'bridge.js 仍有默认 recommendedKeywords');
const recSrc = recLine ? recLine[1] : '';
expect(!IDENTITY_WORD.test(recSrc), '默认 recommendedKeywords 不再含 DeepSeek/DS/身份词');
expect(!FISH_IDENTITY.test(recSrc), '默认 recommendedKeywords 不再含鱼词');
expect(!/角色/.test(recSrc), '默认 recommendedKeywords 不含具体角色名');

// 7) purpose-engine：NEED_WORDS.identity / SELF_REF_RE 不再把鱼话题当自我指涉
const identityLine = /identity: \[([^\]]*)\]/.exec(PURPOSE);
expect(Boolean(identityLine), 'purpose-engine 仍有 NEED_WORDS.identity');
const identitySrc = identityLine ? identityLine[1] : '';
expect(!FISH_IDENTITY.test(identitySrc), 'NEED_WORDS.identity 不再含鱼词（招牌词/招牌词/招牌词）');
expect(identitySrc.includes("'ai'") && identitySrc.includes("'机器人'"), 'NEED_WORDS.identity 保留通用 AI/机器人判断');
const selfRefLine = /const SELF_REF_RE = \/(.+?)\/;/.exec(PURPOSE);
expect(Boolean(selfRefLine), 'purpose-engine 仍有 SELF_REF_RE');
const selfRefSrc = selfRefLine ? selfRefLine[1] : '';
expect(!FISH_IDENTITY.test(selfRefSrc), 'SELF_REF_RE 不再把鱼话题当自我指涉');
expect(selfRefSrc.includes('ai') && selfRefSrc.includes('机器人'), 'SELF_REF_RE 保留通用 AI/机器人判断');

// 8) bili-memory / self-identity / mcp 的身份认领文案：先核对锚点，不凭头像相似认领
const biliClaim = BILI.split('\n').find((line) => line.includes('我自己的 B 站主页：')) || '';
expect(Boolean(biliClaim), 'bili-memory 仍给出自己的 B站 主页锚点');
expect(!/只要出现这个昵称、我的头像/.test(biliClaim), 'bili-memory 不再「昵称/头像出现就认成自己」');
expect(/核对/.test(biliClaim) && /锚点/.test(biliClaim), 'bili-memory 改为先核对账号/UID/主页锚点');
expect(/拿不准/.test(biliClaim) && /问/.test(biliClaim), 'bili-memory 拿不准要求先问一句');
const recognizeLine = SELF.split('\n').find((line) => line.includes('看图先认自己')) || '';
expect(Boolean(recognizeLine), 'self-identity 仍保留「看图先认自己」规则');
expect(!/那就是\*\*你自己\*\*/.test(recognizeLine), 'self-identity 不再「头像/昵称=你自己」直接认领');
expect(/核对/.test(recognizeLine) && /UID/.test(recognizeLine), 'self-identity 改为先核对账号/UID 锚点');
expect(/拿不准/.test(recognizeLine) && /问/.test(recognizeLine), 'self-identity 拿不准要求先问一句');
const mcpDesc = MCP.split('\n').find((line) => line.includes('看图时先认人再聊内容')) || '';
expect(Boolean(mcpDesc), 'mcp-snowluma-safe 仍有 qq_get_message_images 的看图说明');
expect(!mcpDesc.includes('图里如果出现你自己的账号'), 'mcp 不再「图里出现账号/头像就是你自己」');
expect(/核对账号\/UID\/主页/.test(mcpDesc), 'mcp 改为先核对账号/UID/主页');
expect(/头像或昵称相似/.test(mcpDesc) && /认领/.test(mcpDesc), 'mcp 明确别凭头像/昵称相似认领');

// ── 汇总（预设侧 + 代码侧共用同一个 exitCode） ─────────────────────────────
if (failures) {
  console.error(`\n${failures} 项失败：身份硬编码回归（预设侧 + 代码侧）`);
  process.exitCode = 1;
} else {
  console.log('\nidentity hardcode tests OK（预设侧 + 代码侧）');
}
