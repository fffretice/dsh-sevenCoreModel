#!/usr/bin/env node
// 因果核 v1 → v2 迁移（2026-11-19）
//
// 背景：v1 的 bySource/byStyle/byTime/calibration 把「没开口」的行动也算进分母，
// 回应率被 silent/came 稀释（drive 显示 35.8%，真实约 70%）。v2 改成只算已开口。
// 旧计数不可比，所以迁移时封存到 archivedStats，新口径从零开始；
// 但节流/游标字段（lastPromptDay/lastIgnoredAt/...）必须保留，否则上线当天她会多收提示。
//
// 用法：
//   node scripts/migrate-causal-v2.mjs --dry-run   只看迁移前后对照，不落盘
//   node scripts/migrate-causal-v2.mjs             真迁移（先备份到 backups/）
//
// 停桥接后跑，跑完重启桥接。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeState, CAUSAL_VERSION } from '../src/causal-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'state', 'causal.json');
const DRY = process.argv.includes('--dry-run');

function sumBySource(stats) {
  return Object.values(stats?.bySource || {}).reduce((a, b) => a + (Number(b.n) || 0), 0);
}
function fmtBySource(stats, limit = 12) {
  const entries = Object.entries(stats?.bySource || {}).sort((a, b) => (b[1].n || 0) - (a[1].n || 0)).slice(0, limit);
  return entries.map(([k, v]) => `  ${k}: n=${v.n || 0} replied=${v.replied || 0} noReply=${v.noReply || 0}`).join('\n');
}

if (!fs.existsSync(FILE)) {
  console.error(`找不到 ${FILE}`);
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const beforeVersion = Number(raw.version || 1);
if (beforeVersion >= CAUSAL_VERSION) {
  console.log(`已经是 v${beforeVersion}，无需迁移。`);
  process.exit(0);
}
const migrated = normalizeState(raw);

console.log(`因果核 v${beforeVersion} → v${CAUSAL_VERSION}`);
console.log(`  迁移前：bySource 样本 ${sumBySource(raw.stats)}，log ${(raw.log || []).length} 条，pending ${(raw.pending || []).length} 条`);
console.log(`  迁移后：bySource 样本 ${sumBySource(migrated.stats)}（应 0），log ${migrated.log.length} 条，pending ${migrated.pending.length} 条`);
console.log(`  归档 archivedStats：${migrated.archivedStats ? '有，样本 ' + sumBySource(migrated.archivedStats.stats) + '（from v' + migrated.archivedStats.fromVersion + '）' : '无'}`);
console.log(`  节流保留：lastPromptDay=${migrated.stats.lastPromptDay || '(空)'} lastIgnoredAt=${migrated.stats.lastIgnoredAt || 0} lastStylePromptAt=${migrated.stats.lastStylePromptAt || 0}`);
console.log(`  校准账：saidYes=${JSON.stringify(migrated.stats.calibration.saidYes)} saidNo=${JSON.stringify(migrated.stats.calibration.saidNo)}（应都是 0）`);
console.log('');
console.log('  迁移前 bySource：');
console.log(fmtBySource(raw.stats));
console.log('');
console.log('  迁移后 bySource：');
console.log(fmtBySource(migrated.stats) || '  （空）');

if (DRY) {
  console.log('\n[dry-run] 未落盘。去掉 --dry-run 执行真迁移。');
  process.exit(0);
}

// 备份
const bkDir = path.join(ROOT, 'backups', `causal-v1-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(bkDir, { recursive: true });
fs.copyFileSync(FILE, path.join(bkDir, 'causal.json'));
console.log(`\n已备份到 ${bkDir}/causal.json`);

// 落盘（先写临时文件再 rename，避免半截 JSON）
const tmp = FILE + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(migrated, null, 2));
fs.renameSync(tmp, FILE);
console.log(`已写入 ${FILE}（version=${migrated.version}）`);
