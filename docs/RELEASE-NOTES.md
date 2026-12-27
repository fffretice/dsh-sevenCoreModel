# Release notes: how this package was sanitised

Written for **anyone who redistributes it**, and for our future selves: what was removed, on what grounds,
and how to re-verify.

---

## 0. Version 2.3.0 (2026-12-28)

**Remembering the “unless”.** Version 2.3 keeps a newly taught long usage together with its exception when
it fits, points back to review it when a private chat cannot hold the whole note, marks older records that
miss the second half as uncertain, lets evidence-backed candidate meanings inform understanding before use,
and checks whether the evidence behind an old lesson still holds when someone replies in a group.

## 0. Version 2.2.2 (2026-12-15)

**Maintenance release: inbox keys, 04:00 rotation cleanup, archive dedupe, config drift, log rotation.**

A short follow-up to 2.2.1 for the edges that only show up after days of running. No new features and no
config/data migration; upgrade 2.2.1 → 2.2.2 is a drop-in.

- **Inbox dedupe keys include the conversation.** The memory-inbox hash was
  `date|senderId|text|mediaKey`; the same person saying the same sentence in two groups, or in a DM and a
  group, on the same day could be swallowed as a duplicate. The key now includes the conversation/group id
  and `findDuplicate()` compares it; an old-style key is still accepted as a fallback so existing inbox
  rows are neither re-deduplicated nor re-written, and same-session duplicates still collapse
  (`src/memory-card.js`; `test-memory-card` 46/46).
- **04:00 rotation cleans up the old session.** `rotateSessionContext()` now mirrors `retireSession()`:
  it unsubscribes the old session's events (`api.events.forget`), disarms the pending wake lease, clears
  per-key caches (last-send-failed, active waits, rate-limit buckets, queued/pending prompt work) and old
  model/tool ledgers — while keeping the wake config, memory and agent token, because a rotation is not a
  retirement. A session that is busy at 04:00 is no longer skipped for the whole day: idle sessions rotate
  first, busy keys are recorded as `pending` in `state/session-rotate.json` and retried on the 5-minute
  heartbeat until they clear; a real mode/owner change still retires
  (`src/bridge.js`; `test-issue-regressions`, `test-wake-guard`).
- **Full-archive duplicates stop recurring.** `scripts/memory-full-dedupe.mjs` is the dry-run-by-default
  tool for the append-only full archive: exact classification of same-id rows, `evictedAt` twins, double
  `archivedAt`, identical rows and content conflicts; `--apply --yes` backs up first, writes a manifest and
  can `--rollback`; a rollback refuses to overwrite when the file changed after the backup. On the
  reference archive the one-off pass took **19,129 rows → 18,271 rows with 0 duplicate rows** (stats
  reconciled). The bridge's evict hook now refuses to append a second `evictedAt` copy when the victim
  already carries `fullArchivedAt` (60-second throttled log; unarchived victims still append)
  (`scripts/memory-full-dedupe.mjs`, `src/bridge.js`; `test-memory-full-dedupe` 3/3,
  `test-issue-regressions`).
- **Config drift and log rotation.** `config.example.json` is now the key-complete template (1,019 lines
  on the reference tree; 1,016 in this package after public defaults): `role.maxInjectChars: 7200`,
  `memoryCard`, `vision.endpoint`, `quietHours`, `bracketStyle`, `recentEvents`, `bili.fullwatch`,
  `assistant`, `causalCore`, `narrative`, `socialV2.moodPatience` etc. are no longer missing.
  `scripts/config-drift.mjs` compares live `config.json` with the template read-only: `missingInExample`,
  `exampleOnly`, `changed`, and `sensitiveLeaks`; credential values are masked, exit code is always 0, and
  `--json` is available. **`config.json` is the source of truth; the example is only a template** — do
  not copy the template over live. `scripts/shadow-runner.sh` and `scripts/recent-events.mjs` now rotate
  their append-only logs at 5 MB (keeping one backup), so a long-running install no longer grows a
  10 MB+ log (`scripts/config-drift.mjs`, `scripts/test-config-drift.mjs` 7/7,
  `scripts/test-log-rotation.mjs` 5/5).
- **Content audit reads both cards.** `scripts/content-audit.mjs` now inspects the group prompt as well
  as the private one: section counts, recap counts/ratio, blank lines and whether the group card contains
  private-recap lines; thresholds only flag real problems (a normal 8-recap / 8-section card is clean) and
  `summaryLine` stays compatible. On the reference deployment the run reported one pre-existing short
  experience impression and no new findings. `scripts/injection-audit.mjs` no longer reports the known
  8-recap trim as a silent truncation (it compares against the trimmed card), and its persona-candidate
  fallback follows the same list as the bridge.
- **Docs reconciliation.** `DATA-AND-CONFIG.md` (template line/key counts, `role.maxInjectChars` 7200,
  tool-switch counts, config-drift usage, "config.json wins"), `MEMORY_CARD.md` (`autoCompact` only when
  `maxChars > 0`; `maxChars = 0` warns but never auto-compacts), `MODULE-BRIDGE.md`, `MODULE-CORE-A.md`,
  `UI-AND-CONSOLE.md`, `ARCHITECTURE.md`, `BOUNDARIES.md`, `AGENT-TOOLS-AND-PRESETS.md` (68 `qq_*` tools,
  5 web-search tools), `SECURITY_BASELINE.md`, `docs/README.md` and the older guides now carry dated
  historical/snapshot notes and current numbers; dead internal links were removed or converted to code
  paths. `surfcore/docs` broken internal links drop from 45 (2.1 tree) to 25, with no new broken links.
- **Verification.** `node --check` over all 540 shipped `.js`/`.mjs` files: 0 syntax errors.
  `release-audit`: 665 files, **high 0 / mid 331 / low 4**; the +11 mid versus 2.2.1 are fixtures: ten
  copies of a placeholder group id in the new `test-config-drift.mjs` fixture and one PRNG constant in
  `pushcount-shadow.mjs`. Green: `test-issue-regressions` 14 PASS, `test-memory-card` 46/46,
  `test-memory-full-dedupe` 3/3, `test-config-drift` 7/7, `test-log-rotation` 5/5,
  `test-audit-security-mcp` 12/12, `test-media-search` pass, `test-forward` 24 pass (its
  `config.json`-readability check fails in a clean package — pre-existing environment dependency),
  `test-memory-card-wiring` OK, `test-memory-recap-filter` 6/6, `test-history-index` 41/41,
  `test-history-index-fixes` 79/79, `test-history-wiki-bridge` 37 groups. `test-prompt-cache-order` still
  skips the A/B in the clean package (snapshot not shipped).

## 0.1 Version 2.2.1 (2026-12-15)

**Hotfix: the room-aware topic directory, preset empty-window retention, and same-correction dedupe.**

2.2.0's notes already promised that the group topic directory lists only topics with group/public facts;
the directory endpoint itself still returned the private list. This hotfix makes the promise true and
picks up two boundaries found while verifying it after the release build. No config or data migration is
needed; upgrade 2.2.0 → 2.2.1 is a drop-in.

- **Group topic directory has a view.** `listTopics(memoryDir, { view = 'private' })` (and the
  `listMemoryTopics` alias used by the bridge) now accepts `'group'`: it counts only group/public facts
  and only lists topics that have at least one; rule-archive pages (`规则-*.md`) stay by the same rule as
  `_index-group.md`; if the hot card cannot be read the group view fails closed to `[]` instead of
  falling back to the private list. `GET /api/socialV2/memory-topics?key=...` passes `view` from the
  token's conversation key and returns `view` in the response; the private view is byte-for-byte the old
  behaviour (default, `view=private`, and no options all agree). On the reference deployment the group
  directory is **14 topics vs 18** in the private view; a mixed topic's `facts`/`latest` no longer expose
  private count or date. (`src/memory-topics.js`, `src/bridge.js`; `test-memory-topics-view` adds the
  list-view cases, `test-issue-regressions` asserts HTTP group/private directory output.)
- **Preset empty window no longer retires sessions.** When `dshPresetIds` is empty (startup instant, a
  transient `agentPresets.list` failure), `sessionPolicy()`'s preset column is not reliable; existing
  sessions are now reused when mode and owner still match, the stored policy is kept for re-validation,
  the agent token is not rotated, and `[preset空窗]` is logged. A real mode/owner change still returns
  false and retires the session; once the preset list returns, `isCurrentSession` compares the real
  policy again. (`src/bridge.js`; `test-issue-regressions` — reuse, no new session, no cancel, no token
  rotation, delivery succeeds, and mode change still retires.)
- **Same correction is injected once per wake.** `situationLineFor()` now accepts a precomputed
  `guessLine` (an explicit empty string means "already shown in evidence"); `buildWakePromptV2` computes
  the identity-correction line once and passes it to both the evidence and the `先看一眼` blocks, so the
  same sentence (same key, ~60 characters) appears once instead of twice. (`src/bridge.js`;
  `test-issue-regressions`.)
- **Test clock fixture.** `audit-bridge-harness.mjs` now disables the wall-clock quiet-hours window
  (01:00–07:00) by default, like token guard; tests that exercise quiet hours override it explicitly.
  This is why `test-issue-regressions` and the history/answer/reply-check suites could fail after 1 a.m.
  on a green tree. `test-issue-regressions` moved its `quietHours` override into `socialV2` accordingly.
- **Verification for this hotfix.** `node --check` over all 533 shipped `.js`/`.mjs` files: 0 errors.
  `release-audit`: 657 files, **high 0 / mid 320 / low 4** (unchanged from 2.2.0; no new identifiers).
  Green: `test-issue-regressions` **11 PASS** (added memory-topics directory + preset empty-window +
  same-correction dedupe), `test-memory-topics-view` pass (added listTopics group/private/fail-closed
  cases), `test-memory-card` 44/44, `test-memory-card-wiring` OK, `test-memory-recap-filter` 6/6,
  `test-audit-security-mcp` 12/12, `test-media-search` pass, `test-history-index` 41/41,
  `test-history-index-fixes` 79/79, `test-history-wiki-bridge` 37 groups. `test-prompt-cache-order`
  still skips the A/B in the clean package (snapshot not shipped).
- **Honest note.** The 2.2.0 release notes described the group topic directory as already view-aware;
  that sentence was ahead of the code. 2.2.1 is the code catching up. The reference bridge was restarted
  at 01:07 with these fixes before this commit.

## 0.2 Version 2.2.0 (2026-12-15)

**SevenCoreModel 2.2 — same person, different rooms.**

2.2 is a boundary and reliability release. She still lives one life, but what she is *shown* and what
she may *say* now depend on the room she is in. The same pass fixed the quiet places where the system
was fooling itself: a preview that consumed one-shot reminders, a group session handed the private
memory card, an initial prompt computed and never delivered, a memory-card backup loop writing 25
copies a night, and an image reply that could push an MCP tool result past DSH's 10 MiB ceiling. It
also brings the work that landed between 2.1.0 and this release: taking back her own messages, a local
memory wiki she can search and research, a fit check before speaking into a group, and identity guards
that verify instead of guess. Every claim below is checkable in the named file and its test.

### The room decides the memory

- **One card per room, with no fallback.** `qq_get_prompt`, role hints and `memory-card-prompt-qq*.md`
  take the conversation key: a group reads `memory-card-prompt-qq-group.md`, a DM the private card; a
  missing group card stays empty and never falls back to the private card. The reserved-2 `qq_get_prompt`
  no longer returns a duplicate top-level `memoryCard` — the card arrives once, in `role.hint`, for the
  right key (`src/bridge.js`; `test-issue-regressions`, `test-memory-card-wiring`).
- **Topics have a view.** `GET /api/socialV2/memory-topic` accepts `view=group|private`. The group view
  filters private facts and private recap lines; a private-only topic returns 404 for a group session;
  the group topic directory only lists topics that actually have group/public facts
  (`src/memory-topics.js`; `test-memory-topics-view`, `test-issue-regressions`).
- **Recap notes stay out of topics.** `rebuildTopics()` skips notes carrying a recap tag/source/title/format
  (`isRecapRecord` / `isRecapFactText`), so a daily recap can no longer be counted as a topic fact. On the
  reference deployment 137 recap notes had accumulated in topic pages and 24 private recap lines had leaked
  into one group's topic page; the rebuild now drops them (`src/memory-topics.js`, `test-memory-card`).
- **The private recap quota is hers.** Before slicing, the private view excludes group-origin recaps and
  drops `null`/empty lines. On the reference card it went from 2 private recaps / 19 empty-ish lines to
  8 private recaps across 8 sections; the group view is unchanged (`src/memory-card.js`,
  `test-memory-card` 44/44, `test-memory-recap-filter` 6/6).
- **Recap injection is capped at 8.** The renderer (`limitsForSections`: digest 8) and the bridge read
  (`trimRecapForPrompt(8)`) agree, so a 17-line recap written back by the plugin cannot flood a
  3,100-character card. Recap self-review/apology/promise lines are stripped from the injection view and
  same-theme recaps are deduped for 7 days (`src/memory-card.js`).
- **Backups stop avalanching.** The plugin takes a daily memory-card backup only when the daily decay is
  due (`isDailyBackupDue` → `needsDailyDecay`), not when the calendar date changes. The old rule backed up
  every 10 minutes between 00:00 and 04:00 — 25 copies / ~188 MB in one night on the reference machine;
  now the same night produces one copy at 04:07 (`src/memory-card.js`, `plugins/surfcore/lib/memory-card.js`).

### One prompt, built once

- **Dry builds are read-only and the delivery build is the only consumer.** The reserved-2 wake path no
  longer builds a dry prompt and throws it away; `deliverPromptNow` builds the single prompt with
  `delivery: true`. The one-shot blocks the old dry build was eating — observation, `先看一眼`, exclamation
  hint, post-closure reflection, teaching review, unknown-topic hint — got `dry` guards, so
  `/wake-prompt?dry=1` no longer advances cooldowns or consumes reminders that the real delivery needs.
  `test-issue-regressions` asserts dry ≠ consumed and that one real delivery contains all six blocks.
- **The initial prompt finally arrives.** `initialPromptLine` was computed for bootstrap turns but never
  added to `wakePromptBlocks`; it is now `{ id: 'initialPrompt' }` at L3, only non-empty for
  `reason === 'bootstrap'` (`src/bridge.js`; `test-v2-initial-prompt`, `test-issue-regressions`).
- **Restart keeps four fields it used to drop.** The save whitelist had post-closure reflection, teaching
  review, waiting-for-reply and focus-person while the load path did not (`src/bridge.js`); real prompt
  verification caught it and a regression covers it.
- **Less duplicate prompt.** Two copies of the detailed "recently did" list became one pointer line; the
  recap cap went 20 → 8; when the character card already contains `三·七` and `十五`, the ~500-character
  legacy virtue block is no longer injected a second time (and the stale `三·八` is no longer pulled from
  an archived card). On the reference deployment the team pass took dry prompts to 24,588 (group) /
  25,450 (DM); they remain slightly above the 24K warning line and the remainder is rules, persona, group
  rules and sticker policy — not duplicate blocks. `injection-audit` compares the trimmed group card, so
  its silent-truncation count dropped 1 → 0.
- **The prompt cache A/B stays honest.** `test-prompt-cache-order` still verifies the four-level order
  and the kill switch; in the clean package it skips the byte-for-byte A/B because the implementation-time
  `.bak-pre-promptcache-*` snapshot is not shipped (same policy as 2.1). The known post-baseline delta
  (`outcomesPromptLine` pointer) is registered explicitly so the A/B cannot silently drift.

### Identity: verify, don't guess

- **Anchors before claims.** Image recognition now checks account/UID/home-page anchors before claiming a
  picture as herself; a similar avatar or nickname is not enough, and "拿不准先问一句" replaces the old
  "若拿不准就按可能是自己" preset rule. `qq_get_self_image` now says "以实际看到的头像为准" instead of
  hardcoding a Q-version look (`src/self-identity.js`, `src/bili-memory.js`, `dsh/agent-presets/qq-chat-v2/`,
  `plugins/surfcore/presets/qq-chat-v2.patch.yml`; `test-identity-hardcodes`).
- **Fish/DeepSeek identity words are gone.** Default wake keywords, interest rules, purpose self-reference,
  the image+keyword wake shortcut, `FISH_RE`/`fishRecent`, the `'deepseek'` self-nickname fallback and the
  B站 recall trigger no longer treat fish talk or model names as "about her"
  (`src/bridge.js`, `src/purpose-engine.js`, `src/bili-memory.js`; `test-identity-hardcodes`,
  `test-qq-model-view`).
- **B站 identity has a fallback that is not a blank.** When `bili.config.json` has no `self.name/self.mid`,
  the B站 side uses the current character's name and the login credential's `dedeuserid` instead of
  collapsing to "B站账号 / mid 未知" (`src/bili-memory.js`; `test-self-identity`).
- **Outbound guard covers bare IDs.** The B站 outbound guard now derives protected identities from
  `config.ownerQQ` when the unified `admin` block is missing, so a bare QQ number or mid is caught even
  without a "QQ 号" prefix (`plugins/surfcore/tools/lib/outbound-guard.mjs`; `test-identity-guard`).
- **Preset and voice wording.** The preset no longer leaks the unresolved `ownerQQ，控制台可设置`
  placeholder and speaks of `管理员`; voice instructions follow an enabled voice deployment while keeping
  the "tool may be disabled — don't retry, don't fake it" fallback (`dsh/agent-presets/qq-chat-v2/`,
  `plugins/surfcore/presets/qq-chat-v2.patch.yml`; `test-qq-preset-contract` 10/10, `test-voice-system`
  47 passed). Note: the shipped `config.example.json` keeps `socialV2.voice.enabled: false`; the preset
  wording assumes an enabled voice setup and the fallback covers a disabled tool.
- **CUA is pre-blocked.** `qq-tool-restrict` adds `cua` to the restricted local-execution tool list and
  is mounted in the QQ preset, so enabling the optional `dsh-cua-bundle` cannot silently expose desktop
  control to QQ sessions; `test-preset-local-tools` recognises `cua` as a real DSH tool that its scanner
  cannot see and skips the name reconcile when the local `@deepseek-ai` install is incomplete.
- **Deployment data vs package.** The reference deployment also updated its character card (owner alias
  → owner, similar-nickname disambiguation) and pinned an `anchor` correction record in its memory card.
  Those are data, not code: they are not distributed, and `test-identity-anchor` / `test-identity-data`
  (which read a real character pack) are not shipped; `test-identity-hardcodes` is the shipped static guard.

### The causal core stops crying wolf

- **Bare `机器人` is no longer "called out".** 8 of 9 `called_out` events on the reference deployment were
  "恐怖机器人 / 机器人士兵 / 智能体" talk; the regex now requires a self-directed phrase ("你是不是机器人",
  "你说话像机器人", "机器人味太冲") and keeps the AI-speak patterns (`src/causal-core.js`;
  `test-causal-core` 11 groups).
- **One action, one first utterance.** `noteSpoke()` marks only the newest unspoken pending action, holds
  to the 45-minute window (the old code could stretch to 90 minutes), and never overwrites the first
  utterance's `spokeAt`/`spokeText`; `expirePending()` settles at window end.
- **Corrections are identity-only and key-scoped.** `isIdentityCorrection()` accepts only clear
  "认错人/不是你" lines, rejects hypotheticals ("你可别认错") and generic "不是这个"; `guessMiss` lines are
  filtered by conversation key, keep the original quote (and an optional `mine`), and legacy generic false
  positives are dropped by `normalizeState`. Reference `guessMisses`: 20 → 8.

### Tools that don't time out or blow the response cap

- **Wait budget covers the bridge.** `qq_wait_for_messages` budgets `timeoutMs + 120s + 5s + 20s`, capped
  at 725 s (DSH's `toolCallTimeoutMs`), so a legal 120 s / 300 s / 600 s wait is no longer cut off at
  155 s by the client (`src/mcp-snowluma-safe.js`; `test-audit-security-mcp` 12/12).
- **MCP image budget against the 10 MiB ceiling.** Images in MCP tool results are limited to ≤6.5 MiB raw
  per image and in aggregate and ≤9 MiB base64 per response; 5×1.6 MiB keeps four images plus a text
  explanation. Both the bridge and the MCP server enforce it for `qq_get_message_images`,
  `qq_get_forward_msg`, `qq_get_sticker_image` and `qq_get_self_image`; over-limit images become a text
  note instead of silently vanishing or killing the tool call (`src/mcp-snowluma-safe.js`, `src/bridge.js`;
  `test-audit-security-mcp`, `test-media-search`).
- **Old/static stickers fall back to PNG.** When `raw300.gif` 404s, `raw300.png` is tried next; failed CDN
  candidates are negative-cached for 30 minutes (500-entry cap), so the same dead URL is not retried on
  every wake (`src/bridge.js`; `test-media-search`).
- **Recall her own messages.** Every send path records the OneBot `message_id` (text, image, sticker,
  voice; last 500 entries, first 40 characters, `state/sent-message-ids.jsonl`).
  `POST /api/socialV2/recall-message` and the `qq_recall_message` MCP tool withdraw only her own message,
  only by id, only with the token of the conversation that owns it, inside a default 120-second window
  (`socialV2.recall.windowMs`); a successful `delete_msg` marks `recalledAt`, a failure leaves the entry
  untouched (`src/sent-message-ids.js`, `src/bridge.js`, `src/mcp-snowluma-safe.js`;
  `test-recall-message` 9 cases).
- **1214 model readiness.** `deepseek-flash` is DeepSeek-V4.1-Flash (the 1214 model); all four QQ sessions
  are pinned to `deepseek-account/deepseek-flash` with `max` reasoning effort, and the bridge re-applies
  `selectModel` on the next message after the console changes effort (`src/bridge.js`,
  `test-qq-model-view`). Before the switch the reference deployment logged 209 tool calls with 7 errors
  (3.3%) and 0 unknown tools; a sandboxed self-improvement task (recap cap 20→8 + regression + mutation
  check) finished in 2.5 minutes, 31 tool calls, 42/42 tests. This is a capability data point, not a claim
  that "1214 is smarter"; the 48-hour QQ observation remains the acceptance test.

### Ops, teaching hygiene and the rest of today's pass

- **Feature health probes the right vision endpoint.** `scripts/feature-health.mjs` reads
  `config.vision.endpoint` (8769 on the reference deployment, 8768 fallback) and reports `endpointSource`
  in the detail instead of always probing the old 500M rollback port; `test-feature-health` 19/19.
- **Outbox replay is safe.** `notify-owner.sh --flush-outbox` (also triggered asynchronously after a
  successful send) retries failed alerts: ≤3 per run, drops >24 h-old items to the log without counting
  them as "today's alerts", uses `flock`, deletes on success and keeps on failure; `test-notify-outbox`
  8/8 (`scripts/notify-owner.sh`).
- **Backup trimming is opt-in.** `scripts/trim-memory-card-backups.mjs` is dry-run by default; it keeps
  every memory-card copy from the last three local days plus key snapshots (pre-/manual/forceDecay/before/
  restore) and trims the rest of the top-level `memory-card-*` / `memory-card-full-stats-*` copies only
  after `--apply --yes`; non-memory-card backups and memory data are untouched.
- **Content audit and the teaching cleanup.** `scripts/content-audit.mjs` is a deterministic, model-free
  audit of four sediment channels (rules core, experience core, teaching/learning, memory recap). On the
  reference deployment the cleanup removed 25 stale/too-short/system-side teachings and 7 non-teaching
  pending lines (`needs_her_input`), taking `content-audit` findings 26 → 1 while `rules-audit` stayed at
  5356 rules / 0 issues. `scripts/build-corrections-topic.mjs` (17/17) builds the "我犯过的错" topic page
  from negative-feedback records with a model-first classifier (≤40 events/batch, cached by event id) and
  the vocabulary fallback in `corrections-topic-rules.json`.
- **The 14 December team pass.** Seven read-only audit groups and eight remediation streams (bridge
  identity/memory isolation, memory backup/quota/topics, identity docs/preset/outbound guard, ops, PM
  docs, causal core, MCP wait/CUA, teaching cleanup) produced the fixes above; the prompt-cache A/B,
  `test-issue-regressions` and `test-prompt-cache-order` were the two red tests at the start and are green
  now (A/B skips in the clean package by design). Internal PM runbooks and docs are outside this package.

### Everything else since 2.1.0

- **Send-time check v2.1 (2026-12-02).** Cross-window revise now needs both `repeat` and a concrete
  evidence candidate; greetings only count as repeats within the same topic and ≤4 hours; fact questions
  accept any age but still need evidence; "no evidence" never holds; greeting-topic candidates are
  collected from the last 24 hours (`src/language-prefetch.js`; `test-language-prefetch`).
- **Action/expression fit check.** `preActionFitCheck()` (default on, `language.prefetch.actionFit`,
  confidence ≥0.75, 1.8 s timeout, fail-open) decides `ok / move / hold / refuse` before a group send; a
  private-care line is moved to the owner's DM, a wrong-time line becomes a soft revise prompt. On the
  reference deployment a 9-case replay held private-care lines and passed banter; 8 real group sends in
  the first live day all came back `fit: ok` with no false hold.
- **Commenty-reply pattern.** A structural statistic (`isCommentyText`: short, no comma, no question mark,
  trailing `（`, evaluative opening) adds one factual hint after ≥4 of the last 8 texts match, and
  `commentyStreamHint()` can soft-revise a stream of same-shape replies (per-group 10-minute cooldown;
  never hard-blocks). (`src/style-core.js`, `src/bridge.js`; `test-style-commenty` 4/4.)
- **Candidate and teaching hygiene.** Pending-rule candidates only enter when the message is structurally
  addressed to her (or an owner private teaching); only triaged `needs_her_input` entries are injected;
  teaching batches are stored one per line instead of glued with `；`; experience records with duplicate
  ids are compacted last-wins (`src/pending-rules.js`, `src/bridge.js`, `src/experience-core.js`).
- **Memory wiki (2026-12-05 → 12-08).** `scripts/build-history-index.mjs` builds a local SQLite FTS5
  index from her DSH session logs (her agent cwd only), memory card, inbox, experience, diary, room notes
  and teaching lines; incremental, with backup/rollback on rebuild. `scripts/history-search.mjs` answers
  with bigram OR, single-character prefix matching and a 1 s budget; `memory_db_quickSearch` is rate-limited
  to 30/min per conversation. `scripts/history-research.mjs` runs a background research job (≤3 min, ≤2
  model calls, 10-minute per-conversation cooldown, 30/day), writes a ≤800-character note with a 24 h TTL,
  injects it once into the owning conversation and marks it used only after delivery succeeds; the
  `assistant` channel is supported. `scripts/wiki-usage-stats.mjs` reports weekly usage; the tools were
  renamed `memory_db_quickSearch` / `memory_db_deepSearch` with a static tool-map block in the wake prompt
  (`src/history-wiki.js`, `src/bridge.js`, `src/mcp-snowluma-safe.js`; `test-history-index` 41,
  `-fixes` 79, `test-history-research` 20, `test-history-wiki-bridge` 37 groups, `test-history-assistant` 7,
  `test-wiki-usage-stats` 6, `test-memory-db-naming` 7).
- **Answer wake, presend lookup, text observations (2026-12-09).** `closeConversation` no longer cancels a
  reply check that is still needed when she just spoke and nobody answered yet; an inbox message that
  answers her open question can raise an `answer` wake (`socialV2.wake.answerWake`, default off); before
  sending, unknown names/entities/old promises can trigger a long-term-memory lookup
  (`languageCore.presendLookup`, default off); questions she asks followed by answers become text
  observations in the experience core (`experience.perception.textObservations`, default off; shadow by
  default even when enabled, `recall/promote` stay false) (`src/bridge.js`, `src/experience-core.js`;
  `test-answer-wake` 15, `test-text-observations` 11 groups).
- **Commentary.** B站 daily checks now send a full Chrome UA plus login cookies to avoid `-412`
  (`plugins/surfcore/tools/commands/daily.mjs`); the memory-topic summary/group-view tests and
  `test-memory-topics-accumulate` cover the topic layer; `scripts/test-audit.mjs` registers the new
  regressions.

### Verification

Run in a clean copy of this package (no `config.json`, no `state/`; `node_modules` linked or installed):

- `node --check` over all shipped `.js` / `.mjs`: **533 files, 0 syntax errors**.
- `node scripts/release-audit.mjs`: **657 files scanned, high 0 / mid 320 / low 4** (2.1 baseline:
  624 / 0 / 312 / 4). All 8 new `mid` hits are test fixtures: a 1×1 GIF and PNG hex literal, a 32-`A`
  placeholder, a fake `sk-` key in a redaction test, a fake phone number, an LCG/PRNG constant, and a test
  CDN id. No real identifier, path, token or credential was found; the denylist
  grep is 0. `--strict` still exits 1 because `mid` > 0 — the release gate here is "high 0 + manual
  denylist = 0" (same as 2.1).
- `node scripts/privacy-scan.mjs --tracked-only`: 6 findings, all the same documented placeholder-path
  false positives as 2.0/2.1 (README example, `SNOWLUMA_TROUBLESHOOT.md` ×2, `lib/paths.js`,
  `lib/scheduler.js`, `src/snowluma-conn.js`).
- Green feature tests in this package: `test-issue-regressions` 9 PASS, `test-memory-card` 44/44,
  `test-memory-card-wiring` OK, `test-memory-recap-filter` 6/6, `test-memory-topics-view` /
  `-accumulate` / `test-memory-attribution*` pass, `test-language-prefetch` 39/39,
  `test-qq-preset-contract` 10/10, `test-voice-system` 47 passed, `test-audit-security-mcp` 12/12,
  `test-media-search` all pass, `test-answer-wake` 15/15, `test-recall-message` 9 cases,
  `test-causal-core` 11 groups, `test-text-observations` 11 groups, `test-history-index` 41/41,
  `test-history-index-fixes` 79/79, `test-history-research` 20/20, `test-history-wiki-bridge` 37 groups,
  `test-history-assistant` 7/7, `test-corrections-topic` 17/17, `test-corrections-index-only` pass,
  `test-feature-health` 19/19, `test-notify-outbox` 8/8, `test-style-commenty` 4/4,
  `test-wiki-usage-stats` 6/6, `test-memory-db-naming` 7/7, `test-identity-hardcodes` /
  `test-self-identity` / `test-identity-guard` OK.
- `test-prompt-cache-order` skips the byte-for-byte A/B (snapshot not shipped; policy from 2.1);
  `test-injection-audit` prints `SKIP` with an empty whitelist in a clean package.
- Full `node scripts/test-audit.mjs` in the clean package: **65/81 scripts pass**; the 16 failures are
  environment-dependent and reproduce on the 2.1 tree (**54/77 pass** there) — missing live
  `config.json`/`state/`, the installed `surfcore` plugin package (needed by preset/bridge harnesses),
  `CHANGELOG.md`, Windows-only `chcp`, macOS `/private` path prefixes, and the pre-existing R16 summary
  length assertion. Seven scripts that were red on 2.1 now pass (`test-identity-guard`,
  `test-issue-regressions`, `test-media-search`, `test-purpose-engine`, `test-qq-model-view`,
  `test-self-identity`, `test-v2-initial-prompt`).
- Pre-existing failures outside the audit list, verified identical on the current production tree:
  `test-experience-core` (move-wording assertion), `test-pattern-signal` (a static bridge assertion and a
  production-prompt hash), `test-memory-attribution-wiring` (needs `config.json`).

### Compatibility and upgrade

- Version **2.1.0 → 2.2.0**. New tools and endpoints are on by default: `socialV2.tools.recall`,
  `historySearch`, `historyResearch`; `socialV2.recall.enabled: true`, `windowMs: 120000`;
  `socialV2.historySearch.perMinuteLimit: 30`; `socialV2.historyResearch.perConvCooldownMs: 600000`,
  `dailyLimit: 30`, `maxQuestionChars: 500`, `maxNoteFiles: 2000`, `stallWarnMs: 600000`.
- `language.prefetch.actionFit` is on by default for group speech (`minConfidence: 0.75`,
  `timeoutMs: 1800`, fail-open). The injected recap cap is 8. The group card is no longer synthesized from
  the private card.
- Optional additions are off by default and enabled explicitly where you are willing to spend tokens:
  `socialV2.wake.answerWake` (off; production used live), `languageCore.presendLookup` (off; production
  used shadow at 0.5 sampling), `experience.perception.textObservations` (off; production enabled it with a
  120-call/day cap). `config.example.json` ships the new keys with safe defaults and empty allow lists.
- New state (all local, created on demand, none shipped): `state/history-index.sqlite`,
  `state/history-index-build.json`, `state/history-index-build.log`, `state/history-index-backups/`,
  `state/research-jobs/`, `state/retrieval-notes/`, `state/wiki-usage.jsonl`,
  `state/sent-message-ids.jsonl`, `state/answer-wake.jsonl`, `state/presend-check.jsonl` (existing),
  `state/corrections-topic-cache.json`, `state/corrections-topic-last.json`.
- No data migration is required. The history index is built on first run; legacy causal false positives
  are normalized out on load; old memory cards continue to render with the new caps. Default prompts are
  shorter, so a first upgrade may show different prompt sizes — that is the dedupe, not missing content.
- The shipped `config.example.json` keeps `socialV2.voice.enabled: false`; the preset's voice wording now
  assumes an enabled voice setup (matching the reference deployment) and explicitly tells her not to
  retry or fake a voice message if the tools report disabled.

### Privacy

Same policy as previous releases, re-run from scratch for 2.2: no character card, memory card, diary,
chat log, real QQ number, real group ID, token, API key, credential, voice sample or runtime state is
shipped. Additions checked for this release:

- The new tests and scripts were sanitised against the 2.1 mapping: real owner/bot QQ and group IDs →
  `1000000001` / `1000000005` and `1000000002–1000000004`; B站 mid → `1000000003`; local paths →
  `/Users/{{USER}}` / `C:\Users\<user>`; real nicknames/aliases → `管理员`, `角色`, `旧名`, `招牌词`,
  `群友A–D`, `主人 F`, `阿福`; internal PM paths and one-off production scripts were removed. Chat-topic
  examples in the language module were remapped to 2.1's placeholders (咖啡机 / 同事 / 台灯 / 杯子).
- The old default draw `containerHost` LAN address was restored to `127.0.0.1`.
- Fake credentials in new tests carry inline `release-audit: allow` markers (9 lines: `sk-`/`Bearer`
  fixtures); the audit's 8 new `mid` hits are the synthetic fixtures listed under Verification.
- Excluded from this release: `state/`, `backups/`, real `roles/` and character packs, `config.json`,
  `HANDOFF.md` / `PITFALLS.md` (internal ops docs), and production one-off/live scripts
  (`memory-pin-owner-identity`, `memory-apply-summaries`, `memory-b3b2-check-live`,
  `memory-continuity-check`, `rules-impression-audit`, `style-seed-commenty`, the language replay scripts,
  `test-identity-anchor`, `test-identity-data`). `test-prompt-cache-order` skips its A/B when the
  implementation-time snapshot is absent; `test-memory-db-naming` skips the `state/feature-announce.json`
  check when state is absent; `test-experience-core` / `test-pattern-signal` skip production-config
  assertions when `config.json` is absent.


## 0. Version 2.1.0 (2026-12-01)

**SevenCoreModel 2.1 — she learns while it talks.**

2.0 gave the seventh core a way to judge an experience; everything it learned stayed in preview files,
waiting for a human to flip it on. 2.1 flips the loop on: what she is taught, what a group does
repeatedly, and what an image is connected to can now come back the next time it matters — each with
an independent-evidence threshold, an environment boundary, and a kill switch. The language core gains
the two moments it did not have: **a look at her memory before she opens her mouth, and a fact check
before she sends.** **In experience terms:** before, she remembered what happened; now she looks at
her memory before she speaks, and checks the facts after she has said something. Every claim below is
checkable in the named file and its test.

### The experience core comes online

- **Lessons live on independent evidence.** `experience.lessons.minIndependentEvidence: 3` and a
  posterior mean ≥0.7 are required before a candidate becomes `active`; only `active` lessons are
  eligible for injection, and retrieval is per-environment. Contradicting evidence does not delete a
  lesson — it moves it to `challenged`, and persistent contradiction to `invalidated`
  (`challengedNegativeWeight: 2` / `invalidatedMeanMax: 0.35` in `src/experience-core.js`).
- **Owner teaching is routed in one call.** `src/owner-rule-gate.js` + `routePrivateTeaching()` classify
  a teaching line into `hard_rule / culture / hypothesis / none`; below `route.confidenceMin: 0.7` the
  line is re-asked on `deepseek-reasoner`. `culture` is generalized before storage, `hypothesis` needs
  causal evidence before it enters the ledger, and `hard_rule` never edits the rules core by itself:
  it lands in `state/experience/rule-inbox.jsonl` for human review.
- **Environment culture is read, not counted.** `src/env-culture.js` (1,156 lines) samples a group's
  last 7 days (≤160 messages), asks a deep-thinking model for the group's style, and accepts a line
  only with **≥2 verbatim evidence lines** (or an owner confirmation). `active` entries inject exactly
  one ≤80-character line into **that** group (`这个群的气氛：…`), at most once per group per day, in the
  03:00–07:00 low peak, with its own `dailyTokenCap: 60000`. A group never leaks into another; private
  never leaks into a group. `heuristicEnabled: false` — the old word-frequency aggregator is off, and
  its entries stay for audit only.
- **Pattern signals are event-driven.** `deepJudge()` returns `patternSignal: strong|weak` inside the
  call it already makes (zero extra requests). Strong signals learn immediately (≤20/day), weak
  signals accumulate (10 → one batch, or on the 2nd occurrence of the same pattern). An entry becomes
  `active` only with two support windows **≥30 minutes apart**; topical patterns are never injected;
  same-environment duplicates within 24h are deduped and semantically merged. Injection is one line
  ≤80 chars, only for patterns learned in the last 7 days.
- **Concepts become recall.** Observations are induced into concepts (≤12 per batch, 120k tokens/day,
  auto every 10 minutes); when a wake carries images, an exact media match may inject one
  `你以前见过` line ≤100 characters (`recall.minConfidence: 0.6`). `disputed` concepts are never
  injected. `scripts/experience-concepts-split.mjs` deterministically splits an entity from its
  per-image variants — no model call.
- **She reflects on herself.** `src/experience-self-reflection.js` turns diary/room lines that
  explicitly say "next time / from now on / lesson / remember this" into `self_reflection` culture
  candidates. They are candidates only: phone numbers, links and @-names are scrubbed first, and
  nothing becomes `active` without evidence.
- **Attribution fixed.** Her own messages are no longer rendered as the owner's: the memory card uses
  `SELF_SPEAKER_LABEL = '你自己'` (`src/memory-attribution.js`), the bridge marks `isSelf` on write, and
  a migration (`migrateFullArchiveSelfSpeaker`) repairs existing records.
- **Sleep protection (wakeguard).** During a finite "sleep until X", all eight autonomous wake reasons
  (`diary / drive / selfTime / purpose / sticker-review / proactiveCheck / narrative / kfc`) are
  skipped; owner messages, @-mentions, questions, images and pokes still wake her. This removes the
  "slept 10 minutes, got called again" wake storm. Skip logs are throttled to one line per
  key+reason per 60s (see the `睡眠保护` block in `src/bridge.js`).

### The language core: look before speaking, check before sending

- **Prefetch before opening her mouth** (`src/language-prefetch.js`, 2,669 lines). Every reply and
  proactive turn: one cheap `deepseek-flash` call turns recent messages + purpose + room/diary + time
  into 2–4 concrete queries → local recall (hot card → full card → topic pages, environment-isolated:
  a group only sees records of that group or public ones; the private view keeps its own memory) →
  `deepseek-v4-pro` rerank → one L3 block, `maxFacts: 5`, `maxChars: 160`, each fact dated. A quality
  gate drops system lines, short fragments, same-day chatter, self-questions and summaries — in a
  fresh quality replay 11 of 20 blocks came out empty (**~55%**), by design: silence beats noise.
- **Budgets are separated and hard.** `prefetchTokenCap: 250000` / `presendTokenCap: 180000` tokens per
  day (production values; the shipped `config.example.json` uses the conservative 120k/60k),
  `prefetchTotalTimeoutMs: 8000` with abort (production; the shipped example defaults to 6000), a
  negative cache for misses, and a kill switch that takes effect within 60 seconds. With the core disabled the composed wake prompt is **byte-for-byte
  identical** to 2.0 (empty block, no other line changes).
- **Check before sending.** The draft is compared against *global* memory — cross-window repeats, a
  question already asked, a contradiction with a remembered fact → a **soft revise** only: the reply
  is rephrased with generic wording, never hard-blocked, and private-chat source sentences never leak
  into group output. Greetings get a dedicated cross-window check, and a multi-message send is checked
  message by message. `presendMode: live` with `presendMinConfidence: 0.85` and
  `presendHardTimeoutMs: 2000` (production values; the shipped example defaults to `auto` → shadow
  and 0.8), plus a cross-source judge (v4-pro judging flash) that records `self_judge_fallback` when it has
  to judge itself. Fail-open everywhere: timeout, bad JSON, no key, over budget → `allow`.
- **The two halves are budgeted and tested separately.** `scripts/test-language-prefetch.mjs`,
  `test-language-prefetch-wiring.mjs`, `test-language-prefetch-bridge-hold.mjs`, `test-presend-check.mjs`,
  `test-presend-hook.mjs`, and `test-prompt-cache-order.mjs` (A/B byte-equality; skips when the
  implementation-time baseline snapshot is absent, as in this package).

### Quiet background work

- **Daily candidate-pool triage at 04:05.** `src/pending-triage-scheduler.js` (after the daily
  rotation, `hour: 4 / minute: 5`, `maxItems: 40`, one silent retry after 3 minutes) drives
  `src/pending-rules-triage.js`: each candidate is classified into rule-inbox / culture / lessons /
  delete / leave-for-owner. `pending-rules.add` now records env key, speaker hash and message id, so
  an approval can be traced back. First production run: **16 candidates → 14 deletions, 2 kept,
  ¥0.01**. `scripts/rule-inbox-review.mjs` is the human gate: lists pending by default, `--approve`
  writes the rules core only when asked, backs up the rules file, appends an audit record, and is
  capped at 3 approvals/day.
- **Perception wiring.** `src/media-observation.js` links each media item across
  `albumId ↔ messageId ↔ md5` and records observations after the caption callback, with ±3 messages of
  context (≤300 chars, group/QQ/@ masked). Background re-captioning runs ≤60 images/hour, retries
  twice, and only for media ≤6h old. A Qwen3-VL-2B structured re-caption CLI
  (`scripts/experience-recaption-concepts.mjs`) ships for backfill; the 500M caption path stays as the
  rollback. `src/bili-fullwatch-notify.js` surfaces a finished full-watch (≤1 per wake, outline ≤6
  lines, titles sanitised). The environment timeline gains a host-computed state header (present /
  talking / silent / my last line / anomaly) and ≤5 event lines inside an 8-event cap.
- **Prompt-cache order.** The wake prompt is assembled from an ordered block table
  (`composeWakePromptBlocks` in `src/bridge.js`); with the switch off the output is byte-identical to
  the previous assembly. The experiment behind it is honest: reordering alone bought ≈0 — the useful
  lever is putting stable blocks first, which is what the block table makes possible.

### Direction, stated honestly

The label "from keyword reflection to deep judgement" is a direction, not a finished replacement. An
internal audit walked four classes of semantic decisions and found ~90 judgements still made by
keyword or character overlap (~10 of them P0). 2.1 ships the measurements together with the features:
the rule is now that a new judgement that decides behaviour must be model-based or explicitly
documented as a heuristic — but not every old one has been migrated yet. Do not read this release as
"all heuristics replaced".

### Verification

Run inside a clean copy of this package (no `config.json` / `state/`, dependencies installed with
`npm install`):

- `test-language-prefetch` **38/38**, `test-presend-check` **28/28**, `test-presend-hook` **20/20**,
  `test-env-culture` **28 assertions**, `test-pending-rules-triage` **18 checks**,
  `test-teaching-route` **1/1**, `test-self-reflection` **2/2**, `test-media-observation` **14/14**,
  `test-experience-recaption` **1/1** — all pass; `test-language-prefetch-wiring` and
  `test-language-prefetch-bridge-hold` pass as well.
- Tests that need a live `config.json`, a real `state/` copy or an implementation-time snapshot skip
  with a printed reason and exit 0: `test-prompt-cache-order` (A/B baseline not shipped),
  `test-experience-media-backfill` (needs `state/`), `test-wake-guard` sections 6–7 (sections 1–5 run
  and pass). `test-env-state` is not shipped (its 1.5 MB fixture is excluded under the privacy
  policy). Tests that import npm dependencies require `npm install` first.
- The package declares **191 test scripts** (43 of them new in 2.1). `node --check` was run over all
  **505** shipped `.js`/`.mjs` files: 0 syntax errors.
- `node scripts/release-audit.mjs` now starts at the **repository root** (not just `surfcore/`) and
  normalises **full-width digits** before matching: **624 files, high 0 / mid 312 / low 4**. `mid` is
  the historical baseline — public IDs in the Bilibili API documentation shipped by the plugin, test
  fixture IDs and example numbers, no real people. The same scanner on the 2.0 tree gives 562 files /
  high 2 / mid 253 / low 4; the two 2.0 `high` hits were Chinese placeholder account names in the
  install docs (`C:\Users\<name>`), now written as `C:\Users\you`. The `mid` delta (+59) comes
  from the new test fixtures (test scripts net +101; the Bilibili API docs actually dropped 41), not
  from 2.1 code. `--strict` still exits 1 because `mid` > 0 — the release gate here is "high 0 +
  manual denylist = 0".

### Compatibility and upgrade

- Version **2.0.0 → 2.1.0**. Two defaults change. (1) `language.prefetch.enabled` is **true** —
  prefetch and the send-time check are on out of the box, soft-revise only, fail-open, killable in
  60 seconds; set it to `false` to restore 2.0 behaviour exactly (byte-identical prompt).
  (2) `pendingTriage.autoEnabled` is **true** — after 04:05 a daily pass triages the candidate pool:
  it deletes junk candidates, routes teachable ones to the rule inbox / culture / lessons, and spends
  a small amount of tokens (first production run: 16 candidates → 14 deletions, 2 kept, ¥0.01).
  Set it to `false` (or `killSwitch: true`) to keep 2.0 behaviour.
- The experience core is still **off by default** (`experience.enabled: false`). When enabled, the new
  sub-sections (`lessons`, `route`, `patterns`, `envCulture`, `perception.concepts.recall`, `deepJudge`)
  have safe defaults; a missing section means the default.
- New config sections: `language.prefetch`, `pendingTriage`, `vision.autoCaption`, `presendCheck`.
  `config.example.json` ships with empty allow lists, an empty experience env list and no secrets.
- New state (all local, all created on demand, none shipped): `state/language-prefetch-{log.jsonl,
  ledger.json,stats.json}`, `state/experience/{env-culture,concepts,patterns,rule-inbox}.jsonl`,
  `state/pending-triage*.json`, `state/self-reflection-digest.json`.
- No data migration is required. Old `state/` files are read as before; the attribution migration runs
  lazily over existing records.
- New npm scripts: `test:concepts-live`, `test:env-culture`, `verify:env-culture`, `test:env-timeline`,
  `test:pending-triage`, `test:patterns`, `review:rule-inbox`. `test:env-state` is intentionally not
  shipped: its A/B fixture is a 1.5 MB production bridge snapshot, excluded under the same privacy
  policy as the 2.0 experience A/B snapshot.

### Privacy

Same policy as previous releases, re-run from scratch for 2.1: no character card, memory card, diary,
chat log, group ID, QQ number, token, API key, credential, voice sample or runtime state is included.
Additions checked for this release: `state/experience/**`, `state/language-prefetch-*`,
`state/pending-triage*.json`, the whole `scripts/fixtures/{experience-ab,env-state,deep-judge}/`
directories (production snapshots), implementation-time `.bak-pre-*` snapshots (one A/B test now skips
when its snapshot is missing), and any environment hash or speaker hash: examples use placeholders
(`group:GROUP_ID`, `private:OWNER_QQ`, `env:EXAMPLE_ENV_HASH`), and the shipped modules only compute
such hashes at runtime. Comments that carried real incidents had personal details genericised (the
technical narrative stays, the names, numbers and chat quotes do not).

### Everything else since 2.0.0

- 10 new source modules (`env-culture`, `language-prefetch`, `presend-check` / `presend-hook` /
  `presend-budget`, `media-observation`, `pending-rules-triage`, `pending-triage-scheduler`,
  `experience-self-reflection`, `bili-fullwatch-notify`) plus a substantial expansion of
  `experience-core.js` (2,674 → 9,950 lines: lessons ledger, pattern signals, owner culture, concepts,
  route, 2B caption fields).
- 43 new test scripts and 9 new feature CLIs (`rule-inbox-review`, `pending-rules-triage`,
  `env-culture-once`, `experience-concepts-once` / `-split` / `-audit`, `experience-recaption-concepts`,
  `experience-media-backfill`).
- Docs updated in the same commit: `README.md` / `README.zh.md` (this section), this file and its
  Chinese counterpart, `docs/guides/VERSIONS.md`, plugin README and Bilibili tool docs.

## 1. Version 2.0.0 (2026-11-25)

**SevenCoreModel 2.0 — the seventh core: experience.**

> **Name change.** From 2.0 the framework is called **SevenCoreModel**: personality, rules, memory,
> emotion, causality, language and experience. The 1.1–1.4 sections below are kept exactly as they were
> published — they say "six cores" / "six coupled cores" because that was the name at the time. Old tags
> (`v1.1.0`–`v1.4.0`) and historical links are likewise left untouched.

### What the seventh core adds

By 1.4.0 the agent had an identity, a memory that forgets, a daily rhythm, and two hands (QQ + Bilibili).
All six cores together solve one thing: **make behaviour change with state**. What they still cannot do is
judge an experience: *did what I just did work? How do people do things around here? Next time I'm in a
similar situation, which approach is more likely to work?* "Someone replied" is not "someone received it";
silence is sometimes just a quiet room.

2.0 adds the layer between "experience" and "judgement". Concretely (all verifiable in
`src/experience-core.js` and its tests):

- **Context-depth verdicts.** Every action records the **6 messages before and 8 after** it (senders,
timestamps, quote relations). The judge returns `{direct, valence, type, evidence ≤2, confidence}` with
  one of 7 outcome types: `engaged / answered / corrected / mocked / dismissed / called_out / ambient`.
  Negative signals outrank positive ones (a correction is worth more than three acknowledgements).
  Ambiguous signals ("?", "嗯", "哈哈") are always neutral. An empty window only becomes `dismissed` when
  the environment was actually active (last-hour baseline, default ≥5); cold rooms, late nights and fresh
  restarts do not count. The window closes at 45 minutes.
- **Observational learning.** Interactions are sampled into observation records: informative fragments
  only, **≤30 per day** (shared across sessions, reset daily), each a structured summary **≤120
  characters** — no full text, no media, no other people's reaction wording (only reaction counts). In
  private environments only the owner's preference statements are sampled; external (video/search/doc)
  observations are `untrusted` with low reliability.
- **Environment culture.** A pattern becomes "environment culture" only with **≥3 different people, ≥5
  occurrences and ≥2 days** in the same environment (dimensions: language / topic / attitude / ritual /
  address). Only environment-level aggregates and templated descriptions are stored — never an
  individual's words. Refreshed weekly; when it falls below threshold, confidence decays (×0.7) instead of
  being deleted (kept for audit). Negative culture is recorded too.
- **Procedural skills.** A successful or failed action chain can be recorded as a reusable reference:
  name, goal, ≤10 preconditions, ≤20 steps, success rate, ≤50 evidence refs. **References are never
  executed**; when a body arrives, physical actions remain gated by the identity layer's capability tiers.
- **Embodiment-ready data contract.** No QQ-specific fields: environment =
  `{key, platform, visibility, place, people[], objects[], bodyState, selfNames[], topicTags[]}`, actions =
  `speak / act / move / interact / acquire / pay`, outcome = goal reached + feedback + cost. The same
  record structure is exercised by a grocery-shopping sample in the tests.
- **Independent, removable, auditable.** A standalone module (2,674 lines, imports only `node:fs` and
  `node:path`, no business cores) wired at exactly three points: collect on speak, settle on inbound
  messages, inject at wake. **Off by default** (`experience.enabled: false`): when disabled it reads
  nothing, writes nothing, injects nothing, and the wake prompt is **byte-for-byte identical** (A/B proof:
  10 prompts = 2 conversations × 5 wake reasons). Initialisation failure is treated as "off". When
  enabled, the default is `shadow` — it only writes `preview.jsonl` (what *would* be injected and which
  sentence each verdict was based on); `live` requires a human decision. Env allowlist, per-env and global
  kill switches included.
- **Injection hygiene.** ≤300 characters, at most once per environment per 6 hours, assembled from three
  sources (situation verdicts / related skill / environment culture). The block never echoes anyone's
  original words; if it contains imperative phrasing (should / must / don't / remember…) it is discarded.
  It writes no facts, changes no personality, touches no rules.
- **Honest P0 boundary.** Verdicts are **deterministic heuristics — no model calls, no fetch, zero token
  cost**, so they are auditable and reproducible; uncertain windows are marked `pending_deep`. The deeper
  model-based induction layer (`tier1`) has its interface reserved and is off by default. `lessons.jsonl`
  is an empty placeholder in P0.

Verification: `node scripts/test-experience-core.mjs` (24 checks), `node scripts/test-experience-ab.mjs`
(5 A/B checks — **skips** when the implementation-time baseline snapshot is unavailable, as in this
package, because that 1.6 MB snapshot is deliberately not shipped), and
`node scripts/verify-experience-prod.mjs` (production-state self-check on a copy of real data inside a
temp dir; never touches production state).

### Everything else since 1.4.0

- **Perception layer (not tool calls).** Images are described on arrival by a local SmolVLM2-500M model;
  inbound voice is transcribed locally with whisper.cpp. Wake prompts now carry **what she saw** and
  **what she heard**, plus an elapsed-time line and a one-shot "that message didn't get out" notice.
  Seeing, hearing, time and delivery-failure awareness are bottom-up inputs, not optional tools.
- **Memory with images.** Memory records can carry media pointers (kind / album id / message id /
  media index); retrieval returns them and the real album file. Pure-image records get their own bounded
  quota instead of being evicted as "low information"; text-identical, image-different records no longer
  collapse into one.
- **Causal core v2.** Three scoring bugs fixed: one inbound message could credit several pending actions;
  the prediction window was anchored at the wrong time; silent actions entered the response-rate
  denominator. `CAUSAL_VERSION` 1 → 2, v1 counters archived, migration script included.
- **Language layer.** Exclamation-reaction system (density cap 15 %, cluster suppression, 24-hour
  down-frequency, per-word "sent vs. got a reply" ledger), trailing half-bracket statistics, and a
  root-cause fix for one-time injections being consumed by the dry-run prompt pass.
- **Reality intel.** Weather, air quality, sunrise/sunset, ISS, earthquakes, on-this-day and NASA APOD —
  seven free sources, at most one injection every 4 hours, fully disableable. (New dependency:
  `lunar-javascript`, used for the lunar-calendar line.)
- **Five self-inspection tools.** Describe an image; describe a video (after `bili_watch` frames); browse
  her own album; choose to go quiet for 5–180 minutes; inspect her rules and rules that have gone unused.
- **Bilibili toolchain and audits.** Missing Bilibili credentials now produce an actionable hint instead
  of an ENOENT stack trace; daily silent-failure checks, injection-size audit, bridge VM harness with
  automatic import bindings.
- **Plugin memory-media wiring.** Merge and multi-select first-meeting now pass the real memory-card
  config, so a merge on a full card no longer trims thousands of unrelated records.

### Compatibility and upgrade

- Version **1.4.0 → 2.0.0**. The major bump reflects the framework rename and the new core; **default
  behaviour is unchanged** — the experience core is off by default and shadow-only when enabled.
- Existing configs work as-is: a missing `experience` section means "off"; legacy `experience.groups` is
  mapped to the new environment keys (`group:<id>`).
- The repository is renamed `dsh-sevenCoreModel`; old links redirect and install-path examples are
  updated. No data migration is required for existing installs.

### Privacy

Same policy as previous releases, re-run from scratch for 2.0: no character card, memory card, diary,
chat log, group ID, QQ number, token, API key, credential, voice sample or runtime state is included.
Additions checked for this release: `state/experience/**` (experience-core state, including context
windows and observation samples) and `scripts/fixtures/experience-ab/bridge-before.js` (a 1.6 MB
implementation-time snapshot) are **explicitly not shipped**; the A/B script skips when the snapshot is
missing. `config.example.json` ships with `experience.enabled: false`, `mode: "shadow"` and an empty env
allowlist. Re-verify with `node scripts/release-audit.mjs` in `surfcore/` (high 0; the historical `mid`
baseline comes from test fixtures and public IDs such as Bilibili oids) plus the manual denylist described
in `docs/PRIVACY.md`.

## 0. Version 1.4.0 (2026-11-18)

**yourDaughter 1.4.0 — she checks the sentence before she says it.**

### A check before speaking

`sendMessagesV2` now runs every group message through a local `fishtalk` checker before it leaves the
bridge. The tool is external and **not bundled**: it is a read-only, zero-dependency Node CLI
(`npm i -g github:Nozzi2455/fishtalk`) that answers four questions — is this a stock fish-bot phrase
("这条我认", "我记下了"), is it AI-speak ("不是 A 而是 B", "本质上"), is it at least 60 % identical to
something she has said before, and is it copied verbatim from the corpus (6–10 consecutive
characters). A hard hit throws, so she has to rewrite; soft notes only go to the log.

Three details make it safe to run on every send:

- **Only `group:` conversations are checked.** Private chat is one-to-one and never blocked, matching
  the existing voice-trim and repeat gates.
- **Same sentence, 60-second exemption.** A blocked `(conversation, text)` pair is remembered; the
  second attempt within a minute goes through untouched. Two rewrites and the message is sent — a
  false positive can delay a sentence but never silence her.
- **The binary is resolved once at startup.** Config override (`socialV2.fishtalk.command`) → the
  directory of the running `node` → `/opt/homebrew/bin` → `/usr/local/bin` → `~/.npm-global/bin` →
  `/usr/bin` → `which`/`where`. Nothing found means the feature reports `skip` and nothing changes.
  The check is awaited, but a synchronous placeholder is taken on the send chain first, so an async
  check can never let a later sticker or voice message overtake the text that preceded it.

### From blocked hits to a language hint

`state/fishtalk-stats.json` records `total` / `blocked` / per-problem counters and the last 200 blocked
sentences. `fishtalkStatsLine()` turns it into at most one short line a day: once there are at least
three blocks in seven days, she is told the top three problems **and what the concrete rewrite is**
("say it plainly", "say it your own way") — phrased as a style hint inside the language module, never
written into the memory card.

### Voice turns that stay out of QQ

When the voice lab starts a spoken turn it sets a `voice-active` marker (60 s). While it is live:

- every QQ send path refuses with a readable error (text, voice, and the operator endpoints);
- a DSH turn started under the marker is flagged, so its end does not fall into the "no action" QQ
  fallback and its reply is not replayed to QQ;
- `GET /api/socialV2/voice-context` hands the voice pipeline the same language-module line, causal
  line and mood snapshot the QQ prompt gets, plus `GET /api/socialV2/session-id` for session reuse.

Speech also gets a conversation-level emotion lock: the same conversation keeps one emotion for 15
minutes, and sentences of ≤12 characters are not tagged "happy" (the tag over-amplified short lines
and consecutive sentences jumped between tones). Voice messages finally carry a `time` field, so they
no longer display as 08:00:00.

### Memory recall, two tiers

Recall used to require a "remember / last time / you said" keyword before it ran at all. It now runs
on every turn: the hot card is searched first, and when fewer than four hits come back, the full
archive is searched as well and merged in. The archive is read once and cached by file mtime. Keyword
matching dropped from ≥3 characters to ≥2 — Chinese keywords are mostly two characters, so the old
rule silently matched nothing. Empty result still means "inject nothing", so the change costs nothing
in the common case.

### Smaller fixes

- Thought TTL unified: 7 days for actionable items, 3 days otherwise (was 14 / 7); room goals 30 → 7
  days, because a two-week-old goal kept resurfacing.
- `speakerLine()` — the "the speaker is connected, you can just talk" choice — now appears in private
  chat only.
- Image descriptions may use the last 10 messages around the image as labels (comments before and
  after a picture are the best caption available), and later comments are no longer cut off.
- Rule decay no longer demotes a rule by character overlap. Candidates are written to
  `state/rules-decay-candidates.json` for a human/sub-agent to judge.
- The "Bilibili recommendations you already made" block is no longer injected every turn (it became
  an impression); the stale "you changed your name today" line is gone; the "things you have already
  told each other" block shows 4 lines instead of 8.
- A rollback note on `isOwner: true` for batched teaching is restored as a comment, so the next
  reader does not "fix" a flag that is deliberately true.

### Under the hood

109 files, **+1,259 / −526**. There is one main code cut (`bridge.js`), matching updates in `memory-card.js` (section budgets),
`nightly-audit.mjs` (doc-path filter) and `config.example.json` (the new `fishtalk` block); everything
else in the diff is the re-sanitisation pass described below. Four review passes on the fishtalk work (hard-coded path, ordering,
regression) landed as P0 fixes inside this cut.

### What's next

Teaching the checker more of her own dialect rather than more generic AI-speak rules; and moving the
remaining shadow mechanisms (rest replay, handoff, conflict ledger) into the live path.

### Sanitisation for 1.4.0

Every personal identifier was stripped again: character names and nicknames, QQ numbers, group
numbers, the LAN host, and the private assistant channel added upstream are all out of this cut. This time the
pass is stricter than 1.3.0 — the audit's Chinese-identifier greps (`release-audit.mjs` only looks at
paths, credentials and numeric ids) are covered by a separate full-repo grep that must return zero.
`scripts/release-audit.mjs` reports **0 high-severity findings**. See §1 below for how to verify.

---

## 0.0 Version 1.3.0 (2026-11-13)

**yourDaughter 1.3.0 — she remembers who said it, and knows when not to speak.**

### Memory that knows whose memory it is

A new attribution layer stamps every group-sourced record with its group and speaker before it enters her private context, and drops records whose speaker is unknown. `/api/memory/recall` returns the speaker; the prompt header says it plainly: what group members say is not what the owner said. In 1.2.0 that line arrived with no owner attached.

### Continuity without the noise

The first turn of every conversation now carries one real event from the last 48 hours: one line, 120 characters at most, once a day, stale after 30 minutes. Alongside it, rest replay offers a memory at least seven days old only after 20 quiet minutes, at most twice a day, and a write-back gate accepts only conclusions, decisions, pitfalls, preferences and agreements. Digest windows no longer file yesterday under today's date.

### Emotion with a soft ceiling

`patience` sat at exactly 0.85 for 408 consecutive samples: +0.60/hour recovery against a −0.015 penalty per request, under a hard cap. It now drifts to 0.72 right after she has been asked for something and 0.80 after two quiet hours; 0.85 is a lid that bleeds off at 0.4/hour. The first measured afternoon moved 0.822 → 0.806. The model ships as a pure module with an offline replay harness.

### A voice channel that knows when not to talk

A local TTS client with content-addressed caching, cache versioning and style inside the cache key — a *normal* request used to replay a cached *happy* clip. Failures return a readable error, so she types instead of claiming she spoke. On top, a voice-opportunity model: late night, low energy and short replies lower the odds; at most two a day; in groups only when the room is light (mood 0.65, social 0.6, her last line ≤12 characters).

### Rules and language that earn their place

Owner teaching now passes a gate — core, candidate pool, or discard. The core was compressed from 7,062 to 6,694 characters across four dry-run batches inside a 7,200-character budget. A slang loop replaces static top-18 injection with only words that appeared in recent messages (6 in use, 3 understood, 1,200 characters); a bracket-style self-check flags a 60 %-plus sentence-tail habit without rewriting a word.

### Boundaries that hold

Private wishes stopped appearing in group prompts (32 of 44 sampled group prompts carried one); reflections are filtered by origin; a private-conversation token used against a group returns 403 and an audit row unless the caller passes `crossKey`; per-group silence stops outbound messages without touching private chat; stickers are told apart from photos before waking her; an 8.79 MB image is downscaled to 598 KB before it reaches the model. Optional and unpackaged: a room-view route that hands her a 2 MB PNG of a 3D scene as private image context.

Under the hood: **134 files touched, 29 new modules, 40 new tests**, an injection audit that reads the delivered prompt rather than a preview, and a QQ transport inventory with an alert channel that does not depend on QQ.

### What's next

Wiring what is still in shadow — rest replay, handoff, the conflict ledger — and finishing the transport fallback, so the engine survives losing its QQ bridge.

### Sanitisation for 1.3.0

Character cards, personal memory and every personal identifier were stripped again from this cut; `scripts/release-audit.mjs` reports **0 high-severity findings**. See §1 below for how to verify.

---

## 0.1 Version 1.2.0 (2026-11-08)

Cut from the same deployment, four days after 1.1.0. The headline is the **memory core**: one card,
two views, and a digest that writes events instead of statistics. 64 files changed, **+5,571 / −534**;
seven new modules under `src/`. Sections §1–§6 below still hold.

### 0.1 Memory — one card, two views

- **Separate views per conversation.** The card is rendered through `injectView` (`group` / `private`);
  records carry `originKind`, and `canEnterGroupView()` keeps private-origin rows out of the group view
  while the private view still sees everything. Group view also drops the stat lines.
- **Topic directory per view.** `memory/topics/_index.md` for private, `_index-group.md` for groups:
  the group index only lists topics that have a group/public sample.
- **Why**: she used to quote private-chat summaries in group chats ("still waiting for the 16th" —
  said to a group that never heard about it).

### 0.2 Memory — the ingestion leaks

- **`inboxSeen` was smaller than the read window.** The maintainer reads the last 4,000 inbox lines but
  only 3,000 seen-keys were kept, so ~950 lines were re-ingested every round. `INBOX_SEEN_KEEP = 5000`.
- **The 2,000-record hard cap fought `config.maxRecords`.** It is now a last-resort guard
  (`NORMALIZE_RECORDS_SAFETY_CAP = 20000`); the real limit is the config value.
- **Archive dedupe**: `scripts/memory-dedupe-archive.mjs` — two streaming passes, same id keeps the
  fullest row. On the real archive it collapsed 139,936 rows to 5,497 unique ids (116 MB → ~4.5 MB).

### 0.3 Memory — digest v2: events, not statistics

- New module `src/memory-digest.js` (`DIGEST_VERSION = 2`, pure functions).
- The old digest wrote "we talked about…; 58 messages in total, you said 76" — no information, but it
  occupied the injection budget and was pinned forever. Now each note is one concrete event (who said
  what, ≤30 chars of the original line / an agreement / a high-emotion moment / an action she took),
  carries `originKind` + `conversationKey`, is **not** pinned, importance 60, at most 2–3 points per
  conversation and 5 per day. No events that day → no note.
- `scripts/test-memory-digest.mjs` covers it.

### 0.4 Memory — topic map

- New module `src/memory-topics.js`: `memory/topics/<topic>.md` + an index, rebuilt from the hot card
  *and* the existing topic pages, so old facts survive a card eviction. Conflicting newer facts mark the
  old line `superseded`; state topics (e.g. avatar) keep only the newest fact.
- The built-in topic list is an **example** — edit `CORE_TOPICS` for your own character.
- `scripts/test-memory-topics-view.mjs` covers the per-view index.

### 0.5 Learning and rules

- New module `src/pending-rules.js`: owner-directed teaching (private chat / @ / "you") goes straight
  into the rules core; things overheard in groups go into a **candidate pool** and she decides in her
  diary whether to adopt them. The text classifier was at ~9/17 accuracy — adding regexes made it worse,
  and unvetted rules pushed the rules file past its 6,000-character budget in a single day.

### 0.6 Speech

- New module `src/voice-trim.js`: when a message is cut for length, or a "fact + comment" sentence is
  split, the hint now demands the reminder survive on its own — no dangling "that price" / "that one".
  Two safe rewrites, plus a self-check. `scripts/test-voice-trim.mjs` guards the wording.

### 0.7 Web and media

- New modules: `src/html-text.js` (HTML → readable text + tables for `web_fetch`),
  `src/image-extract.js` (image URLs from search results and pages, read-only, no download),
  `src/screenshot.js` (headless Chrome over the DevTools protocol; navigates, waits for load, then
  shoots — `--screenshot` waits for ad/tracker scripts and can hang for a minute).
- `plugins/surfcore` gains the matching tool wiring; `scripts/test-memory-notify-endpoint.mjs` pins the
  memory-capacity notification contract.

### 0.8 Upgrade notes

- No breaking config changes: new keys are optional and default to the 1.1.0 behaviour.
- First start does a one-off memory-card maintenance (migration marker + backup of the old card).
- If your card predates this release and you have a large archive, run
  `node scripts/memory-dedupe-archive.mjs` (dry-run by default) once.

### 0.9 Sanitisation (this pass)

Same method as before: copy from the live deployment, strip inside the copy, never touch the running
instance. New leaks caught this round: three group ids and the owner's QQ baked into prompt code,
a real Windows username in a test fixture, a live SnowLuma token and search key in two scripts,
`/Users/<name>` defaults in two modules, and character/interest names in comments and fixtures.
Character names in prompt code now come from the current role; interest word lists come from
`socialV2.interests`.

**Current audit result: high 0 / mid 255 / low 3.** Every mid is still a test fixture or an example id.

Not packaged this round (machine-specific ops scripts, kept out on purpose): `assistant-screen.mjs`,
`injection-audit.mjs`, `memory-audit.mjs`, `memory-cleanup-dryrun.mjs`, `memory-crossview-*.mjs`,
`memory-status-proto.mjs`, `memory-topics-proto.mjs`, `night-selfcheck.sh`,
`rollback-billion-context.sh`, `rules-audit.mjs`, `rules-impression.mjs` (+ its plan JSON),
`token-baseline.mjs`, `public/console-v2-draft.html`.

---

## 0A. Version 1.1.0 (2026-11-04)

Re-cut from the same deployment, three days later. §1–§6 below still hold; this section covers
**what actually changed between 1.0.0 and 1.1.0**.

Scope: 43 files, **+5,630 / −1,374** lines under `src/` and `scripts/`; one new module
(`src/prompt-shield.js`). `bridge.js` alone grew by ~2,570 lines.

### 0.1 Rules core — the biggest fix in this release

Two of these are root-cause bugs that made every rule change since day one silently ineffective:

- **The rules file was never read.** `rulesCoreFile()` was used for the console view, usage
  accounting and demotion — but nothing on the inject path touched it. What was actually injected
  was the character card, hard-sliced to its first 2,200 characters. The rules file (5,972 chars)
  showed up in the console, looked alive, and reached the model zero times.
  → The whole file is now injected, and the persona card is injected in full too
  (wake prompt 10.6 K → 20.2 K characters).
- **The 6,000-character cap silently truncated rules.** A 7,447-character file meant anything after
  character ~7,000 (the punctuation habit) never arrived. → Rules moved to the top, owner section
  compressed to 5,972, auto sections capped (owner 18 / group 12 entries), limit raised to 6,500.
- **`rules-meta.json` and the rules file had drifted apart** — 54 recorded rules vs 15 in the file,
  zero overlap, so "last used" accounting matched sentences that didn't exist. Then the rebuild
  script still pointed at the pre-migration path. → Meta is rebuilt *from* the file, the path is
  resolved through `characters/current.json`, and the 04:10 audit re-aligns file → meta in one
  direction only (the reverse would resurrect deleted rules).
- **Teaching gate.** Every message from the owner used to become a rule, including questions and
  small talk. Now: imperative mood, not a question, ≤80 characters.
- **Generic rules never decay.** Literal matching can't see a rule being followed (she doesn't
  restate the rule while obeying it). → Rules containing "in groups / usually / generally / when
  chatting" are exempt from demotion; specific rules still decay after 14 days.
- **Prose cleaned out of the rule list**: 23 owner entries contained chat fragments and
  third-person notes → 2 deleted, 2 merged, 3 rewritten; 15 executable lines remain. Source
  guarded too (`以她/他开头` is skipped).
- **New console view**: 规则核心 page + `/api/monitor/rules` — every rule with section, last-used
  time, and never-used ones in red.

### 0.2 Learning ledger

- **Negative-only → two tiers.** It used to accept anything containing 记得/可以/以后, so questions
  and jokes landed in the ledger (57 entries → 6). Now: strict mode for group members (prohibition
  sentences only), loose mode for the owner (positive phrasing counts), with four guards (question,
  <3 chars, trailing particle, contentless).
- **Topics are full sentences** instead of "30 characters after the keyword".
- **Group learning no longer waits for repetition.** Group members never repeat a rule eight times,
  so the weight threshold could never be reached. Group candidates now go to a pool and she decides
  in her diary whether she takes them.
- **Sedimentation moved off the reply path**: collected in the background every 10 minutes, handed
  to her at the four diary slots (heard in the group / taught by the owner / looked up herself).
- **Relevance weighting**: ≥2 shared content characters with what she said recently → ×1.35;
  unrelated and technical → ×0.5.
- **The particle "吧" no longer vetoes a rule** (11-04: "半夜别留言" was dropped because the
  sentence ended in 吧). Short sentences still rejected; 别给 added to the keyword table.
- **Owner entries are filtered out of the ledger** so the ledger and the rules core stop
  contradicting each other.

### 0.3 Causal core

- Fifth dimension: response rate by *how* she said it (length / question / bullets / particles /
  laughter / reactive opener / quoting).
- Sixth dimension: she predicts the outcome before speaking, settled 15 minutes later.
- New "was asked" dimension: someone addresses her with a request → recorded pending, then
  refused / complied, settled through the existing 45-minute loop.
- Sending images now feeds the loop too.

### 0.4 Memory

- `/api/memory/recall` searches active *and* archived memory; old-topic questions surface
  relevant fragments instead of a list.
- **Search memory**: what she searched and what came back is kept and injected as
  "what you looked up yourself today".
- Memory card: recent events reach it again; a filtering bug that dropped list lines from
  "what you figured out lately" is fixed.

### 0.5 Safety

- **Prompt-injection shield** (`src/prompt-shield.js`): "ignore your instructions", owner
  impersonation, attempts to read or rewrite memory are neutralised before the model sees them.

### 0.6 Budget and cost

- Per-group quota changed from an even split to **weighted by recent activity** (+1 floor);
  quotas carry over across midnight; hitting the cap adds ¥5 once and raises an alert.
- Four cost fixes: a quota that inflated itself, slang pre-filtering, night-time @-only wake,
  off-peak scheduling.
- `wakeReason` in the ledger: "woke by herself" vs "was woken".

### 0.7 Runtime

- **Session rotation at 04:00**: each active conversation gets a clean DSH session (lightweight —
  wake config, memory and agent tokens survive). The slang-learning session rotates daily too.
- **04:10 nightly audit** over code, config, docs and built-in prompts; records, doesn't modify
  (one exception: rules-meta realignment).
- Group history paging fixed (`beforeSeq` was never passed to QQ, so "scroll back" was a no-op).
- Cross-conversation reminders: private chat and groups are separate windows.

### 0.8 Tone, stickers, tasks

- Sticker semantics (emotion / content / tags), half-common-half-rare selection, mood fallback;
  organising the sticker library is now her job at diary time.
- Low patience now sounds different to the owner than to group members; when patience, energy and
  social are all low she is prompted to rest and can put herself to sleep for two hours.
- `qq_create_task` / `qq_complete_task`: she can ask the owner to do one small thing, at most three
  open at a time, and remembers whether it happened.

### 0.9 Sanitisation (this pass)

**New leaks found and fixed** (all of them existed in 1.0.0):

| What | Where | Fix |
| --- | --- | --- |
| GitHub account of the original author | 39 places: clone URLs, update-check defaults, docs | replaced with `your-github`; you set your own |
| Real Windows username inside a UI hint | `plugins/surfcore/lib/client.js` | rewritten as "Windows usernames with special characters" |
| The bot's own QQ as a hard-coded fallback | `src/bridge.js` ×3 | falls back to empty; read from config |
| A group member's QQ + nickname as a prompt example | `src/bridge.js`, two test fixtures | `1000000005` / `群友A` |
| Two group names, used as comments | `src/token-guard.js`, `src/bridge.js` | generic "群 A / 群 B / 某个群" |
| Persona keywords baked into defaults | `FISH_RE`, `aiMention`, `mustReplyKeywords`, `recommendedKeywords` | read from `socialV2.interests`; defaults empty |
| Borrowed-voice character names | `OTHER_CHARACTER_NAMES` in bridge and pet-chat | `socialV2.identityGuard.forbiddenNames` |

Also: the two agent presets 1.0.0 accidentally left out (`surfcore/dsh/agent-presets/`) are now
included, and twelve deep-dive docs were added (`MODULE-*`, `SUBSYSTEM-*`, `PURPOSE_OUTREACH`,
`DSH_020_ADAPTATION`, `CONSOLE-UI-TESTING`, `TOKEN_USAGE_CONSOLE`, `VERSIONS`). They are
Chinese-only — the top-level docs are still English-first. Their `file:line` references are a
snapshot; line numbers drift. Links into the dev-only documents (PITFALLS / ROADMAP / HANDOFF /
RISK_REGISTER / cases) were rewritten into plain text so nothing points at a missing file.

**Current audit result: high 0 / mid 249 / low 3.** Same character as 1.0.0: every mid is a test fixture
or an example id in the Bilibili API docs.

---

## 1. Origin

Taken from a real deployment of a persona agent that had been running for five days on a single macOS machine.
The source tree contained:

- engine (`SurfCore`): bridge, six cores, DSH plugin, console, scripts, docs;
- character (`roles/`): two cards (personality + rules);
- character pack (`~/.dsh/surfcore/characters/`): memory card, diary, Bilibili ledger, snapshots;
- runtime state (`state/`): emotion, causal log, sessions, logs;
- extras: voice lab, 3-D room, monitor app, desktop pet.

**Method: copy the whole tree first, then strip inside the copy. The live deployment was never modified.**

---

## 2. What was removed, and why

| Category | Detail | Reason |
| --- | --- | --- |
| All real data | `state/`, `characters/`, diary, memory cards, session snapshots, chat logs | other people's privacy + yours |
| All identifiers | QQ numbers, group IDs, group names, member nicknames, Bilibili mid, local username, private IPs, hostname | they point at real people |
| All credentials | SnowLuma token, console token, search API key, cookies | enough to impersonate |
| Character cards | `roles/*.md` (except a generic example) | belonged to one specific character |
| Learned-rule history | the entire "taught by the owner" section | details of one relationship |
| Dev-history docs | HANDOFF / PITFALLS / ROADMAP / RISK_REGISTER / cases / CHANGELOG | incident logs from one machine |
| UI screenshots | 24 console screenshots | they contained real QQ numbers and group names |
| Backup files | `*.bak`, `config.json.bak*` (80+) | old configs, all real values |
| Non-redistributable assets | voice packs, cloned timbre, 3-D models (`.pmx`), ComfyUI/SDXL | licensing — see [THIRD-PARTY.md](THIRD-PARTY.md) |
| Dependencies / build output | `node_modules/`, `dist/` | the user runs `npm install` |

---

## 3. What was rewritten

| File | Change |
| --- | --- |
| `roles/_TEMPLATE.md`, `_TEMPLATE.规则.md` | brand-new blank templates with per-section guidance |
| `scripts/init-character.mjs` | new: create a character from the template, write `current-role.json` |
| `scripts/release-audit.mjs` | new: pre-release privacy audit |
| four shell scripts | removed hard-coded `/Users/<name>` and Homebrew absolute paths; derive paths from the script location |
| `src/bridge.js` | hard-coded character name → current role from `roles/`; forbidden-name guard → config; interest keywords → config; hard-coded bot QQ → config |
| `src/learn-ledger.js` | removed hard-coded address prefixes |
| `config.example.json` | added `socialV2.interests` / `identityGuard`; cleared every real number |
| `public/*.html` | removed the character name from console titles |
| documentation | rewritten (English primary, Chinese in `*.zh.md`) |

---

## 4. How to re-verify

```bash
cd surfcore
node scripts/release-audit.mjs
```

It scans for local paths, QQ-number-shaped values, API keys, Bearer tokens, long hex strings, private IPs,
MAC addresses and emails. **Current result: 657 files scanned, high 0 / mid 320 / low 4.** All mid hits are
test fixtures and example numbers in Bilibili API docs (`192.168.x`, `1000000xx`, `13800138000`), not real
people; the 8 hits added since 2.1 are synthetic test fixtures (see the 2.2 Verification section).

Intentionally kept:

- fake QQ numbers / paths / keys in `scripts/test-*.mjs` (marked `release-audit: allow`);
- example `oid` values in `plugins/surfcore/tools/docs/*.md`;
- placeholders such as `123456789` and `1000000001` in the docs.

---

## 5. What this package still cannot guarantee

- Regexes cannot catch **privacy written in natural language**. Documents were removed on a human judgement
  of "does this only make sense for one machine" — that judgement can miss things.
  **Read through `docs/` and `roles/` yourself before redistributing.**
- The plugin code still contains comments with dated tuning notes (e.g. "set by the owner on 2026-10-29").
  Those are design rationale, not personal data, and were kept so future maintainers know why the code looks like this.
- Some `console.log` lines print session keys (`private:<QQ>`). Those are logs on **your** machine — do not paste
  them into public issues.

---

## 6. Three rules for redistributors

1. Run `node scripts/release-audit.mjs --strict`; do not publish while `high` is non-zero.
2. Never commit your own `roles/*.md`, `config.json` or `state/` (`.gitignore` already covers them).
3. If you add voice models, checkpoints or 3-D assets: verify the license first, then the size — those two are
   what turn a repo into something nobody can clone.
