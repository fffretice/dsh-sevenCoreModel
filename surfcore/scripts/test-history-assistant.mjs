#!/usr/bin/env node
// 回归：助手通道（key='assistant'）的记忆查询支持（2026-12-05 生产验收发现并修复）。
// 覆盖：快查 scope、深查 scope、笔记可见域自洽、noteUsable、pickPendingNote 匹配。
import assert from 'node:assert/strict';
import {
  buildSearchScope, buildResearchScope, noteVisibilityConsistent, noteUsable,
  pickPendingNote, listPendingNotes
} from '../src/history-wiki.js';

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass += 1; console.log('ok  ', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e?.message ?? e); }
};

t('buildSearchScope({assistant}) 放行且私有可见全部', () => {
  const r = buildSearchScope({ assistant: true });
  assert.equal(r.ok, true);
  assert.equal(r.scope.kind, 'private');
  assert.equal(r.scope.postFilter, false);
});
t('buildSearchScope({ownerKey:"assistant"}) 仍拒绝（防止绕过）', () => {
  const r = buildSearchScope({ ownerKey: 'assistant' });
  assert.equal(r.ok, false);
});
t('buildResearchScope({assistant}) 笔记挂 assistant/private', () => {
  const r = buildResearchScope({ assistant: true });
  assert.equal(r.ok, true);
  assert.equal(r.scope.conv, 'assistant');
  assert.equal(r.scope.visibility, 'private');
});
t('assistant 笔记可见域自洽', () => {
  assert.equal(noteVisibilityConsistent({ conv: 'assistant', visibility: 'private' }), true);
  assert.equal(noteVisibilityConsistent({ conv: 'assistant', visibility: 'public' }), false);
  assert.equal(noteVisibilityConsistent({ conv: 'group:12345678', visibility: 'private' }), false);
});
t('assistant 笔记可用于注入', () => {
  const note = { conv: 'assistant', visibility: 'private', used: false, status: 'ok', note: '测试笔记', expiresAt: Date.now() + 60000 };
  assert.equal(noteUsable(note), true);
  assert.equal(noteUsable({ ...note, used: true }), false);
});
t('pickPendingNote 能匹配 assistant 会话（且不串 QQ 会话）', () => {
  const now = Date.now();
  const entries = [
    { id: 'n1', note: { conv: 'assistant', visibility: 'private', used: false, status: 'ok', note: 'a', expiresAt: now + 60000 } },
    { id: 'n2', note: { conv: 'private:1000000001', visibility: 'private', used: false, status: 'ok', note: 'b', expiresAt: now + 60000 } }
  ];
  assert.equal(pickPendingNote(entries, 'assistant', now)?.id, 'n1');
  assert.equal(pickPendingNote(entries, 'private:1000000001', now)?.id, 'n2');
  assert.equal(pickPendingNote(entries, 'group:1000000002', now), null);
});
t('listPendingNotes 保留 assistant 笔记', () => {
  const now = Date.now();
  const list = listPendingNotes([
    { id: 'n1', note: { conv: 'assistant', visibility: 'private', used: false, status: 'ok', note: 'a', expiresAt: now + 60000 } }
  ], now);
  assert.equal(list.length, 1);
});

console.log(`\nassistant-channel history tests: ${pass} passed, ${fail} failed, ${pass + fail} total`);
process.exit(fail ? 1 : 0);
