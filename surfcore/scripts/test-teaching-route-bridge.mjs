#!/usr/bin/env node
// bridge prompt：active owner culture 进 prompt（不是规则行）；关闭 culture 时无该行
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
const row = { id:'culture_style', topic:'别人开玩笑时的回应', impression:'别人开玩笑时可以直接接住，不用上纲上线', detail:'原话', scope:{envKey:'',contextId:'',goalId:'',strategy:''}, source:{type:'owner_teaching',recordId:'',visibility:'public',at:Date.now()}, priority:2, status:'active', createdAt:Date.now(), updatedAt:Date.now() };
const baseConfig = (cultureEnabled, routeEnabled = true) => ({ ownerQQ: 123, allow: { private:['123'], groups:['456'] }, experience: { enabled:true, mode:'live', envs:['group:456'], api:{apiKey:'x'}, deepJudge:{enabled:false,autoRun:false}, lessons:{enabled:false}, ownerCulture:{enabled:cultureEnabled,indexMaxChars:800}, route:{enabled:routeEnabled}, culture:{enabled:false} } });
async function render(cultureEnabled, routeEnabled = true) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'teachrouteprompt-'));
  const h = await bridgeHarness({ config: baseConfig(cultureEnabled, routeEnabled), files: { 'state/experience/culture.jsonl': JSON.stringify(row)+'\n' } });
  const prompt = h.buildWakePromptV2('group:456','message',0,[],{dry:true});
  await h.close(); return prompt;
}
const off = await render(false);
const on = await render(true);
assert.ok(!off.includes('对装玩游戏的 AI'), 'ownerCulture 关闭时 prompt 不出现 culture 行');
assert.ok(on.includes('对装玩游戏的 AI：别的 AI 装玩游戏融入话题时,可以直接阴阳到底'), 'active culture 必须进 prompt');
assert.ok(on.length - off.length <= 80, `culture 增量应很小（实际 ${on.length - off.length}）`);
console.log('全部通过：1 项');
