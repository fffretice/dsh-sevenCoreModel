/**
 * B站 出站身份闸（2026-10-23 用户要求：只准自己互认，不许泄露主人和别人的信息）。
 *
 * 为什么在工具层：
 *   · B站 评论/动态是**公开面**，一旦把主人的 QQ 号、主人的 B站 mid、或对齐表里
 *     别人的账号贴出去，就再也收不回来；
 *   · 提示词里的「不许泄露」只是概率约束，正则才是确定性的。
 *
 * 受保护的东西（只认这些，避免误伤普通数字）：
 *   · 主人：合体层 `admin.qq` / `admin.biliMid`、仓库 `config.json` 的 `ownerQQ`（旧格式投影，
 *     合体层没写 admin 时兜底，2026-12-14 补）、`bili.config.json` 的 `owner.mid`；
 *   · 别人：`alignments.json` 里每个 link 的各平台 id（QQ 号 / B站 mid / 贴吧 uid）；
 *   · 任何「QQ / 群号 + 数字」形态（即使不在名单里，那也是在往外递联系方式）。
 * 明确**不拦**：她自己的 B站 mid（公开资料）、昵称（会撞、误伤成本高）、普通数字。
 *
 * 只负责「要不要发」，不做内容改写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SURFCORE_DIR } from './state-paths.mjs';
import { findIdentityLeaks, formatIdentityLeakError } from '../../../../src/identity-guard.js';
import { adminFromSources } from '../../../../src/admin-identity.js';

// 仓库根目录：从本文件（plugins/surfcore/tools/lib）向上四层。
// 仓库 config.json 的 ownerQQ 是旧格式投影；合体层 admin 为唯一真相，缺失时用它兜底。
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEFAULT_REPO_CONFIG = process.env.SURFCORE_REPO_CONFIG || path.join(REPO_ROOT, 'config.json');

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/**
 * 收集「不许出现在 B站 出站文本里」的 ID。
 * @param {{surfcoreDir?:string, repoConfigPath?:string}} options 覆盖配置目录/仓库配置（测试用）
 * @returns {string[]}
 */
export function collectProtectedIdentities({ surfcoreDir = SURFCORE_DIR, repoConfigPath = DEFAULT_REPO_CONFIG } = {}) {
  const unified = readJson(path.join(surfcoreDir, 'config.json'), {}) ?? {};
  const bili = readJson(path.join(surfcoreDir, 'bili.config.json'), {}) ?? {};
  const align = readJson(path.join(surfcoreDir, 'alignments.json'), {}) ?? {};
  const repoConfig = readJson(repoConfigPath, {}) ?? {};
  // 合体层 admin 显式写了就以它为准（空串也算明确清空）；没写时回退仓库 config.json 的 ownerQQ。
  const admin = adminFromSources({ unified, qq: repoConfig, bili });
  const owner = bili && typeof bili.owner === 'object' && bili.owner ? bili.owner : {};
  const self = bili && typeof bili.self === 'object' && bili.self ? bili.self : {};
  const selfMid = String(self.mid ?? '').trim();
  const ids = new Set();
  const add = (value) => {
    const s = String(value ?? '').trim();
    if (!/^\d{4,15}$/.test(s) || s === selfMid) return;
    ids.add(s);
  };
  add(admin.qq);
  add(admin.biliMid);
  add(owner.mid);
  for (const link of Array.isArray(align.links) ? align.links : []) {
    const identities = link && typeof link.identities === 'object' ? link.identities : {};
    for (const identity of Object.values(identities)) add(identity && identity.id);
  }
  return [...ids];
}

/**
 * 出站前检查。命中就抛 Error（调用方负责打印并中止发送）。
 * @param {string} text 准备发出去的正文
 * @param {{surface?:string, surfcoreDir?:string, ids?:string[], repoConfigPath?:string}} options
 */
export function assertOutboundIdentitySafe(text, { surface = 'B站 内容', surfcoreDir, ids, repoConfigPath } = {}) {
  const protectedIds = Array.isArray(ids) ? ids : collectProtectedIdentities({ surfcoreDir, repoConfigPath });
  const hits = findIdentityLeaks(text, { ids: protectedIds });
  if (!hits.length) return { ok: true, hits };
  throw new Error(formatIdentityLeakError(hits, surface));
}
