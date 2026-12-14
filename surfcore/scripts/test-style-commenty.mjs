#!/usr/bin/env node
// 点评式接话软提示的结构测试（2026-12-03）
import { emptyStyle, recordSample, styleLine } from '../src/style-core.js';
const key = 'group:1000000002';
const at = new Date('2026-12-03T23:30:00+08:00').getTime();
function feed(texts) { let st = emptyStyle(); for (const t of texts) st = recordSample(st, { key, self: true, text: t, at }); return st; }
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; } else { fail++; console.log('FAIL', name); } }
const normal = ['这游戏更新了吗','你抽到哪个了','我也想抽','先把任务清完再说','明天再说吧','我这边网络又卡','要不等等看','先攒着'];
const commenty = ['这帽子快比脸大了（','那这脸只能算配件了（','帽子才是本体（','这身全靠帽子撑着吧（','这张的光影做得挺漂亮（','这衣服确实土得挺用力的（','这个谐音梗够坏的（','上班以后手感掉了很正常（','这盒子是要送人的吗（','最后一条才是重点吧（','新高达人设还挺可爱（','这剧情比模型还曲折（'];
// 1) 点评比例高 + 最后连续 → 有提示（且半夜也生效）
let r1 = styleLine(feed([...normal, ...commenty]), { key, at });
ok('点评式触发', r1.line.includes('看一眼、一句短评价'));
// 2) 正常聊 → 不触发
let r2 = styleLine(feed(normal), { key, at });
ok('正常不触发', !r2.line.includes('看一眼、一句短评价'));
// 3) 只有 2 条连续点评 → 不触发（run 门槛 3）
let r3 = styleLine(feed([...normal, '这帽子快比脸大了（', '帽子才是本体（']), { key, at });
ok('连续不足不触发', !r3.line.includes('看一眼、一句短评价'));
// 4) 触发后 3 小时内不重复
let r4 = styleLine(r1.state, { key, at: at + 60 * 1000 });
ok('3小时节流', !r4.line.includes('看一眼、一句短评价'));
console.log(`# pass ${pass}`);
console.log(`# fail ${fail}`);
process.exit(fail ? 1 : 0);
