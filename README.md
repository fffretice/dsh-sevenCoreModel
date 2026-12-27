# yourDaughter · SevenCoreModel

> A persona agent that lives in a QQ group — built on seven coupled cores.
> Personality, rules, memory, emotion, causality, language and experience, plus the mechanisms that
> turn a chat model into someone who is *continuously there* instead of answering on demand.

[中文文档](README.zh.md) · [Install](INSTALL.md) · [Character authoring](docs/CHARACTER.md) · [Automation & sub-agents](docs/AUTOMATION.md) · [Windows guide](docs/INSTALL-Windows.md) · [macOS guide](docs/INSTALL-macOS.md)

This is not another "LLM wired to a chat app" framework. It gives the model an identity,
a memory that forgets, a circadian rhythm, and two hands (QQ + Bilibili) — and it makes
all of those things **interact**, so behaviour changes with state instead of being executed.

Current release: **2.3.0**.

## What's new in 2.3.0 — Remembering the “unless”

A role that remembers only the first half of a sentence gets more wrong the better its memory is. Version 2.3 pays attention to the second half: does the condition still hold, who said it, and does that old lesson still count?

- **Remember the “unless”.** A long usage taught to the character is kept whole when it fits; if it does not fit in a private chat, the prompt points back to review it. Older records missing the second half are marked as uncertain.
- **Understand the joke before joining it.** When a new word comes up again in the same group, a candidate meaning that was researched with evidence can help the character understand the sentence. It is not yet confirmed usage, so it does not rush to use it.
- **Give an old lesson a chance to change its mind.** Someone speaking right after in a group may be talking about something else; checking the quote helps decide who is replying to whom. If the only evidence behind a lesson is withdrawn, earlier pass records cannot keep it active by themselves.

Try it yourself: teach the character a usage with an exception in a private chat, then try a normal case and an exception case a few turns later. Actual replies depend on the model and character card you choose.


> Upgrade note: group-chat thinking may reference memories from broader sources; private-chat and group-chat inputs are not guaranteed to be isolated at the model-input layer. Check your memory permissions before enabling.

## What's new in 2.2.2 — Maintenance: inbox keys, 04:00 rotation, archive dedupe, config drift

A maintenance release for the edges that show up after a few days of running. No new features; the
release notes from 2.2.0/2.2.1 stay as written.

- **Inbox dedupe keys include the conversation.** The memory inbox hash was `date|senderId|text|mediaKey`,
  so the same person saying the same thing in two different groups (or in a DM and a group) on the same
  day could be swallowed as a duplicate. The key now includes the conversation/group id and
  `findDuplicate` compares it too; old keys are still matched as a fallback, so existing inbox rows are
  neither re-deduplicated nor re-written. Same-session duplicates still collapse. (`src/memory-card.js`;
  `test-memory-card` 46/46.)
- **04:00 rotation cleans up after the old session.** `rotateSessionContext` now does what `retireSession`
  already did: unsubscribes the old session's events (`api.events.forget`), disarms the pending wake lease,
  clears per-key caches/last-send/active-wait/rate-limit timestamps and old model/tool ledgers, and cancels
  that key's pending/queued prompt work — while keeping the wake config, memory and agent token (a
  rotation is not a retirement). A session that is busy at 04:00 is no longer skipped for the whole day:
  idle sessions rotate first, busy keys are stored as `pending` in `state/session-rotate.json` and retried
  on the 5-minute heartbeat until they clear; a real mode/owner change still retires. (`src/bridge.js`.)
- **Full-archive duplicates stop recurring.** `memory-full-dedupe.mjs` is the dry-run-by-default tool for
  the append-only full archive (exact classification of same-id rows, `evictedAt` twins, double
  `archivedAt`, identical rows and content conflicts; `--apply --yes` backs up, writes a manifest and can
  `--rollback`; refuses to overwrite if the file changed since the backup). On the reference archive the
  one-off pass took 19,129 rows → 18,271 with 0 duplicate rows; the bridge side now refuses to append a
  second `evictedAt` copy when the victim already carries `fullArchivedAt` (throttled log, unarchived
  victims still append). (`scripts/memory-full-dedupe.mjs`, `src/bridge.js`; `test-memory-full-dedupe` 3/3,
  `test-issue-regressions`.)
- **Config drift and log rotation.** `config.example.json` is now the key-complete template
  (1,019 lines on the reference tree; 1,016 here after public defaults); `scripts/config-drift.mjs`
  compares live `config.json` against it read-only, reports missing/extra/changed keys plus sensitive
  leaks, masks credential values and always exits 0 (`--json` for machines). **`config.json` is the
  source of truth — the example is a template**; do not copy the template over live. `shadow-runner.sh`
  and `recent-events.mjs` now rotate their append-only logs when they exceed 5 MB (one backup kept), so a
  long-running install no longer grows a 10 MB+ log. (`scripts/config-drift.mjs`,
  `scripts/test-config-drift.mjs` 7/7, `scripts/test-log-rotation.mjs` 5/5.)
- **Content audit looks at both cards.** `content-audit.mjs` now checks the group prompt as well as the
  private one: section counts, recap counts/ratio, blank lines, and whether the group card contains
  private-recap lines; thresholds only flag real problems (a normal 8 recaps / 8 sections card is clean),
  and the existing `summaryLine` stays compatible. On the reference deployment the run reported one
  pre-existing short experience impression and no new findings. `injection-audit.mjs` no longer treats
  the known 8-recap trim as a silent truncation (comparison is against the trimmed card), and its
  persona-candidate fallback follows the same list as the bridge.
- **Docs reconciled.** `docs/guides/DATA-AND-CONFIG.md` (template line/key counts, `role.maxInjectChars`
  7200, tool-switch counts, config-drift usage), `MEMORY_CARD.md` (`autoCompact` only when
  `maxChars > 0`; `maxChars = 0` only warns), `MODULE-BRIDGE.md`, `MODULE-CORE-A.md`, `UI-AND-CONSOLE.md`,
  `ARCHITECTURE.md`, `BOUNDARIES.md`, `AGENT-TOOLS-AND-PRESETS.md` (68 `qq_*` tools, 5 web-search tools),
  `SECURITY_BASELINE.md`, `docs/README.md` and the older guides now carry dated historical/snapshot notes
  and up-to-date numbers; dead internal links were removed or converted to code paths. `surfcore/docs`
  broken internal links drop from 45 (2.1 tree) to 25, with no new links broken.

Upgrade: **2.2.1 → 2.2.2** (drop-in, no config or data migration). `config.example.json` grew new
keys; run `node scripts/config-drift.mjs` against your live file if you want the diff. Full notes:
[docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md).

## What's new in 2.2.1 — Hotfix for the room-aware topic directory and the preset window

A short follow-up to 2.2.0. It makes three boundaries real that 2.2.0's notes had already promised or
that showed up only after the release build:

- **The group topic directory has a view now.** `GET /api/socialV2/memory-topics` and `listTopics()`
  take the conversation view: a group session only lists topics that have `group`/`public` facts, and
  its `facts`/`latest` counts reflect those facts only — a private-only topic's name, count and date are
  not exposed (rule-archive pages stay, matching `_index-group.md`). The private view is unchanged; if
  the hot card is unreadable the group view fails closed to `[]`. On the reference deployment the group
  directory is 14 topics vs 18 for the private view. (`src/memory-topics.js`, `src/bridge.js`;
  `test-memory-topics-view`, `test-issue-regressions`.)
- **An empty preset window no longer retires sessions.** When DSH's preset list is momentarily empty
  (startup, a failed `agentPresets.list`), `sessionPolicy()` can no longer be compared reliably; existing
  sessions are now reused, tokens are not rotated, and a `[preset空窗]` line is logged. A real mode or
  owner change still retires the session, and the check is re-applied once the preset list returns.
  (`src/bridge.js`; `test-issue-regressions`.)
- **A correction is injected once per wake.** When the same identity correction matches both the
  evidence block and the `先看一眼` block, `buildWakePromptV2` computes it once and passes the line
  through; the same sentence (same key, ~60 chars) appears once instead of twice. (`src/bridge.js`.)
- **Test clock fix.** The bridge test harness disables the wall-clock quiet-hours window
  (01:00–07:00) by default, exactly as it already does for token guard; tests that exercise quiet hours
  override it explicitly, so `test-issue-regressions` and the history/answer/reply-check suites no longer
  flake when run after 1 a.m. (`scripts/audit-bridge-harness.mjs`.)

No configuration or data migration is needed. Upgrade: **2.2.0 → 2.2.1** (drop-in). Full notes:
[docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md).

## What's new in 2.2 — Same person, different rooms

**2.2 is a boundary release.** She still lives one life, but what she is *shown* and what she may *say*
now depend on the room she is in. The same pass fixed the quiet places where the system was fooling
itself: a preview that consumed one-shot reminders, a group session that was handed the private memory
card, an initial prompt that was computed and never delivered, and an image reply that could push an MCP
tool result past DSH's 10 MiB ceiling. Every claim below is checkable in the named file and its test.

- **The room decides the memory.** `qq_get_prompt`, role hints and `memory-card-prompt-qq*.md` take the
  conversation key: a group reads its own card, a DM reads the private one, and a missing group card stays
  empty — it never falls back to the private card. `GET /api/socialV2/memory-topic` takes `view=group|private`;
  the group view drops private facts and private recap lines, and a private-only topic returns 404.
  `rebuildTopics()` skips recap notes, so daily recaps can no longer become "facts" in a topic page (on the
  reference deployment 137 recap notes had piled up and 24 private recap lines had leaked into a group
  topic page). See `src/memory-topics.js`, `src/bridge.js`, `test-issue-regressions` and
  `test-memory-topics-view`.
- **The private recap quota is hers.** The private view now excludes group-origin recaps and drops
  `null`/empty lines *before* slicing: on the reference card it went from 2 private recaps / 19 empty-ish
  lines to 8 private recaps across 8 sections. The recap injection cap is 8 (was 20) in both the renderer
  and the bridge read (`trimRecapForPrompt(8)`), so a 17-line recap written back by the plugin can no
  longer flood a 3,100-character card.
- **Backups stop avalanching.** The plugin takes a daily memory-card backup only when the daily decay is
  actually due (`isDailyBackupDue` → `needsDailyDecay`), not when the calendar date changes. The old rule
  backed up every 10 minutes between 00:00 and 04:00 (25 copies / ~188 MB in one night on the reference
  machine); now the same night produces one copy at 04:07.
- **One prompt, built once.** The reserved-2 wake path no longer builds a dry prompt and throws it away.
  `deliverPromptNow` builds the single delivery prompt, and the one-shot blocks the old dry build was
  eating — observation, `先看一眼`, exclamation hint, post-closure reflection, teaching review, unknown-topic
  hint — got `dry` guards so `/wake-prompt?dry=1` previews no longer advance cooldowns or consume reminders
  the real delivery needs. `initialPromptLine` is now actually in `wakePromptBlocks` (L3, bootstrap only);
  restart save/load keeps the four fields it used to drop (post-closure reflection, teaching review,
  waiting-for-reply, focus-person). `test-issue-regressions` (9 PASS) asserts dry ≠ consumed and that one
  real delivery contains all six blocks.
- **The prompt got shorter and honest.** Two duplicate "recently did" lists became a one-line pointer; the
  recap cap went 20 → 8; when the character card already carries `三·七` and `十五`, the ~500-character
  legacy virtue block is no longer injected twice (and the stale `三·八` is no longer pulled from an
  archived card). On the reference deployment the team pass took dry prompts to 24,588 (group) / 25,450
  (DM); they remain slightly above the 24K warning line, and the remainder is rules, persona, group rules
  and sticker policy — not duplicate blocks.
- **Recall what she sent — and take it back.** Every send path records the OneBot `message_id` (text,
  images, stickers, voice; last 500 entries, first 40 characters clipped). `POST /api/socialV2/recall-message`
  and the `qq_recall_message` MCP tool withdraw only her own message, only by id, only with the token of
  the conversation that owns it, inside a default 120-second window (`socialV2.recall.windowMs`); a
  successful `delete_msg` marks `recalledAt`, a failure leaves the entry untouched. `test-recall-message`
  covers recording, cross-key refusal, window expiry, OneBot failure and MCP registration.
- **Memory becomes searchable — and researchable.** A local SQLite history index folds her DSH session
  logs, memory card, inbox, experience, diary, room notes and teaching lines into FTS5 with bigram queries
  (incremental; only her agent cwd; rebuild has backup/rollback). `memory_db_quickSearch` (1s hard timeout,
  30 queries/min per conversation) and `memory_db_deepSearch` (background research: ≤3 min, ≤2 model calls,
  10-minute per-conversation cooldown, 30/day; note ≤800 chars, 24h TTL, injected once and marked used only
  after delivery) are new MCP tools. A "我犯过的错" topic page is built from negative-feedback records with
  a model-first classifier and a vocabulary fallback. See `src/history-wiki.js`, `src/sent-message-ids.js`,
  `scripts/build-history-index.mjs`, `scripts/history-search.mjs`, `scripts/history-research.mjs`,
  `scripts/build-corrections-topic.mjs`, and the `test-history-*` / `test-corrections-*` suites.
- **A fit check before she speaks into a room.** Before a group send, `preActionFitCheck()` asks one model
  call whether this sentence fits this room and returns `ok / move / hold / refuse` (enabled by default;
  `language.prefetch.actionFit`, confidence ≥0.75, 1.8s hard timeout, fail-open). Private-care lines that
  belong in a DM are moved to the owner's private chat; wrong-time lines become a soft revise prompt
  instead of being posted; DMs are not second-guessed. The send-time fact check also got stricter: a
  cross-window revise needs both `repeat` and concrete evidence; greetings only count within the same
  topic and ≤4 hours; fact questions need a candidate; no evidence → pass. `test-language-prefetch` 39/39.
- **Identity: verify, don't guess.** Image recognition now checks account/UID/home-page anchors before
  claiming a picture as herself; a similar avatar or nickname is not enough. The preset's old "若拿不准就按
  可能是自己" rule, the hardcoded "a fish mascot / default Q-version look" lines and the fish/DeepSeek identity
  words are gone from wake keywords, interest rules, purpose self-reference, B站 recall and default
  self-nicknames. B站 identity falls back to the current character name plus the login credential's
  `dedeuserid` when `bili.config.json` has no `self.name/self.mid`. The outbound guard covers
  `config.ownerQQ` even when the unified `admin` block is missing (bare QQ/mid caught, not just
  "QQ 号"-prefixed strings). `qq-tool-restrict` hides `cua` from the QQ tool surface before the optional
  `dsh-cua-bundle` can be enabled. The preset no longer leaks `ownerQQ，控制台可设置` and speaks about
  `管理员`; voice wording follows an enabled voice setup while keeping the "tool may be disabled" fallback.
  Guards: `test-identity-hardcodes`, `test-identity-guard`, `test-self-identity`,
  `test-qq-preset-contract` 10/10, `test-voice-system` 47 passed.
- **The causal core stops crying wolf.** A bare `机器人` no longer counts as "called out" (8 of 9
  `called_out` events on the reference deployment were "恐怖机器人 / 机器人士兵 / 智能体" talk).
  `noteSpoke()` only marks the newest unspoken pending action and holds to the 45-minute window, never
  overwriting the first utterance. Identity corrections are accepted only when the text actually corrects
  who she is, are scoped to the conversation key, keep the original quote, and old generic "不是这个"
  false positives are dropped on normalize. Reference `guessMisses`: 20 → 8. `test-causal-core` (11 groups).
- **Tools that don't time out or blow the response cap.** `qq_wait_for_messages` budgets
  `timeoutMs + 120s + 5s + 20s`, capped at 725s (DSH's `toolCallTimeoutMs`), so legal 120s/300s/600s waits
  are not cut off at 155s by the client. MCP image results now have a real budget: ≤6.5 MiB raw per image
  and in aggregate, ≤9 MiB base64 per response (5×1.6 MiB keeps four images plus a text explanation),
  enforced on both the bridge and MCP sides for `qq_get_message_images`, `qq_get_forward_msg`,
  `qq_get_sticker_image` and `qq_get_self_image`. Old/static stickers whose `raw300.gif` is 404 now try
  `raw300.png`, and failed CDN candidates are remembered for 30 minutes (500-entry cap) so the same dead
  URL is not retried on every wake. `test-audit-security-mcp` 12/12, `test-media-search`.
- **The 1214 model, measured.** `deepseek-flash` is DeepSeek-V4.1-Flash (the 1214 model); all four QQ
  sessions are pinned to `deepseek-account/deepseek-flash` with `max` reasoning effort, and the bridge
  re-applies `selectModel` on the next message after the console changes effort. Before the switch the
  reference deployment logged 209 tool calls with 7 errors (3.3%) and 0 unknown tools; a sandboxed
  self-improvement task (recap cap 20→8 + regression + mutation check) finished in 2.5 minutes, 31 tool
  calls, 42/42 tests. That is a capability data point, not a claim that "1214 is smarter" — the 48-hour
  QQ observation remains the acceptance test.
- **Ops: health, outbox, backups, teaching hygiene.** `feature-health` reads the vision endpoint from
  `config.vision.endpoint` (8769 on the reference deployment, 8768 fallback) and reports where it came
  from; `test-feature-health` 19/19. `notify-owner.sh --flush-outbox` (plus an async replay after a
  successful send) retries failed alerts: ≤3 per run, drops >24h-old items to the log without counting
  them as today's alerts, uses `flock`, deletes on success and keeps on failure; `test-notify-outbox` 8/8.
  `trim-memory-card-backups.mjs` is a dry-run-by-default CLI that keeps all copies from the last three
  local days plus key snapshots and trims the rest of the memory-card copies (`--apply --yes` required).
  `content-audit.mjs` is a deterministic, model-free audit of four sediment channels; on the reference
  deployment a cleanup of 25 stale teachings and 7 non-teaching pending lines took its findings 26 → 1
  while rules stayed at 0 issues.
- **Also since 2.1.0:** the weekly-style send-time fit check (`preActionFitCheck`) replaced the earlier
  group privacy check; the commenty-reply pattern got a structural hint (`style-core`) and a soft send-time
  revise (`commentyStreamHint`); pending-rule candidates only enter when the message is structurally
  addressed to her, and only triaged `needs_her_input` entries are injected; teaching batches are stored
  one per line instead of glued with `；`; experience records with duplicate ids are compacted last-wins;
  B站 daily checks send a full browser UA + login cookie to avoid `-412`; the memory wiki tools were renamed
  `memory_db_quickSearch` / `memory_db_deepSearch` with a tool-map block in the wake prompt.
- **Honest scope.** No new core, no new platform. The reference deployment still runs a ~24.5–25.5K dry
  prompt. `answerWake`, `presendLookup` and `textObservations` are **off by default** and enabled explicitly
  where they spend tokens (the reference deployment runs answer-wake live, presend-lookup shadow at 0.5
  sampling, text observations with a 120-call cap). A clean-package `test:audit` still has
  environment-dependent failures inherited from 2.1 (missing live `config.json`/`state/`, the installed
  plugin package, `CHANGELOG.md`, macOS `/private` paths, and the pre-existing R16 summary-length check);
  the same failures occur on the 2.1 tree. The release gate is `release-audit` high 0 plus the green list
  in the release notes.

Upgrade: **2.1.0 → 2.2.0** — new tools and history endpoints are on by default (`socialV2.tools.recall`,
`historySearch`, `historyResearch`; `socialV2.recall.windowMs` 120000; search 30/min; research 10-minute
cooldown / 30 per day). The language module's `actionFit` check is on by default for group speech. The
injected recap cap is 8. Optional additions default to off (`socialV2.wake.answerWake`,
`languageCore.presendLookup`, `experience.perception.textObservations`). No data migration is needed; the
history index is built on first run and legacy causal false positives are dropped on load. Full notes:
[docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md).

## What was new in 2.1 — She learns while it talks

**The seventh core leaves shadow mode, and the language core learns to look before it speaks.**
In 2.0 the experience core could judge what just happened, but everything it learned stayed in
preview files. 2.1 closes the loop: what she is taught in a conversation can become an `active`
lesson, a per-group culture line or a recalled concept — each with an independent-evidence
threshold, an environment boundary and a kill switch. The language core gains the two moments it
was missing: **a look at her memory before she opens her mouth, and a fact check before she sends.**

**In experience terms:** before, she remembered what happened; now she glances at her memory before
she speaks, and checks back after she has said something.

- **Lessons go live on independent evidence.** `experience.lessons.minIndependentEvidence: 3` plus a
  posterior mean ≥0.7 turn a candidate into `active`; only active lessons are retrievable, per
  environment, and contradicting evidence moves them to `challenged` / `invalidated` instead of
  deleting them.
- **Teaching is routed, not dumped.** One flash call classifies an owner teaching line into
  `hard_rule / culture / hypothesis / none`; below 0.7 confidence it escalates to
  `deepseek-reasoner`. `hard_rule` waits for human approval (≤3/day), `culture` is generalized,
  `hypothesis` needs causal evidence before it counts.
- **Environment culture is read, not counted.** `src/env-culture.js` (1,156 lines) induces a group's
  style from its last 7 days (≤160 samples) with a deep-thinking call, requires ≥2 verbatim evidence
  lines (or an owner confirmation) before `active`, and injects one ≤80-char line into that group
  only — ≤1/group/day, in the 03:00–07:00 low peak, with its own 60k/day token cap.
- **Pattern signals are event-driven.** The deep judge emits `strong`/`weak` pattern signals in the
  call it already makes (no extra request). Strong: learn immediately (≤20/day); weak: accumulate
  (10 → batch). `active` needs two support windows ≥30 minutes apart; topical patterns never inject;
  semantic duplicates merge instead of piling up.
- **Concepts become recall.** Observations become concepts (≤12 per batch, 120k tokens/day); a wake
  that carries images can inject one ≤100-char `你以前见过` line on an exact media match, while
  `disputed` concepts never inject. `scripts/experience-concepts-split.mjs` splits entity vs variant
  deterministically — zero model calls.
- **She reflects on herself.** Diary/room lines that explicitly say "next time / from now on /
  lesson" become `self_reflection` culture candidates — never `active` without evidence; phone
  numbers, links and @-names are scrubbed first.
- **Before she opens her mouth:** a cheap flash call turns recent messages + purpose + room/time
  into 2–4 concrete queries → environment-isolated recall (hot card → full card → topic pages) →
  rerank → one L3 block of ≤5 dated old facts, ≤160 chars. Separate prefetch/presend budgets
  (250k / 180k tokens/day in production; the shipped example uses 120k / 60k) and an 8s hard abort
  (6s in the example), fail-open, negative cache, kill switch — and a disabled core produces a
  byte-identical prompt. In a fresh quality replay 11 of 20 blocks came out empty (~55%), by design:
  silence beats noise.
- **Before she sends:** the draft is checked against *global* memory for a repeated question, one
  already asked, or a contradiction → soft `revise` only (never a hard block, never leaks a
  private-chat sentence); greetings get a dedicated cross-window check; multi-send is checked
  message by message.
- **Three quiet fixes:** her own messages are no longer labelled as the owner's (the memory card
  renders `你自己`, old records are migrated); QQ sessions stop receiving memory-digest reminders;
  a finite "sleep until X" now blocks all eight autonomous wake reasons while owner and passive
  events still come through — the wake-storm fix.
- **Daily candidate triage at 04:05.** The pending-rules pool is triaged into rule-inbox / culture /
  lessons / delete / leave-for-owner, and `scripts/rule-inbox-review.mjs` is the human CLI (backup +
  audit log, ≤3 decisions/day). First production run: 16 candidates → 14 deletions, 2 kept, ¥0.01.
- **Perception and hands.** Media observations now link `albumId ↔ messageId ↔ md5` with ±3 messages
  of context; a Qwen3-VL-2B structured re-caption CLI ships with the 500M caption path kept as
  rollback; Bilibili full-watch results notify the next wake (≤1/wake, filtered titles); the
  environment timeline gains a host-computed state header (5 fields) and ≤5 event lines (under an
  8-line cap).
- **Honest scope:** "keyword reflection → deep judgement" is a direction, not a finished migration.
  An internal audit found ~90 keyword/character-overlap judgements (~10 of them P0) still in the
  pipeline; the prompt-cache experiment showed reordering alone buys ≈0 — the real lever is putting
  stable blocks first. 2.1 ships the measurements together with the features.

Upgrade: **2.0.0 → 2.1.0** — two defaults change: the language core's prefetch/presend turn **on**
(soft revise, fail-open, 60s kill switch), and `pendingTriage.autoEnabled` becomes **true**, so from
04:05 a daily pass triages the candidate pool (it deletes junk candidates and spends a small amount
of tokens; set it to false for 2.0 behaviour). The experience core stays off by default and no data
migration is needed. Full notes: [docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md).

### Highlights in 2.0

This release renames the framework to **SevenCoreModel** and adds the seventh core: **experience**
(personality / rules / memory / emotion / causality / language / experience). Notes below for 1.1–1.4
keep the wording and tag names of their time — they say "six cores" because that was the name then.

**She no longer only remembers what happened. She starts to understand whether it worked.**
The first six cores make behaviour change with state. They still cannot answer the three questions that
matter after an action: *did it work, how do people do things here, will it work again?* "Someone
replied" is not "someone received it"; silence is sometimes just a quiet room.

The seventh core is a standalone module wired into the bridge at exactly three points (collect on action,
settle on inbound messages, inject at wake). Every claim below is checkable in the code and tests:

- **Context-depth verdicts.** Each action carries the 6 messages before / 8 after it; the judge returns
  one of 7 outcomes (engaged, answered, corrected, mocked, dismissed, called out, ambient) with at most
  2 evidence lines. Negative outranks positive; "?" and "lol" stay neutral; an empty 45-minute window only
  counts as ignored if the room was actually active (activity baseline 5).
- **Observational learning.** At most 30 structured observation summaries per day, each ≤120 characters —
  no full text, no media, no other people's words; private environments sample only the owner.
- **Environment culture.** A pattern needs ≥3 different people, ≥5 occurrences across ≥2 days before it
  becomes "the way things are done here" (language / topic / attitude / ritual / address); only
  environment-level aggregates are stored, refreshed weekly, confidence decays when it falls below threshold.
- **Procedural skills.** Action chains can be recorded as reusable references (goal, ≤10 preconditions,
  ≤20 steps, success rate, evidence refs); never executed — future physical actions stay gated by the
  identity layer.
- **Embodiment-ready.** The data contract has no chat-specific fields: environment is
  `place / people / objects / bodyState`, actions are `speak / act / move / interact / acquire / pay`,
  outcome is goal reached + feedback + cost.
- **Off by default, shadow when enabled, removable.** When disabled it reads nothing, writes nothing,
  injects nothing and the wake prompt is byte-for-byte identical (A/B over 10 prompts). Shadow writes
  previews only; env allowlist, per-env and global kill switches included. Injection ≤300 characters, at
  most once per environment per 6 hours, never echoes original words, dropped if it contains imperatives.

**Honest scope:** P0 verdicts are deterministic heuristics — no model calls, no token cost, auditable and
reproducible; unclear cases are marked for the future deeper layer (`tier1`, off by default). It writes no
facts, changes no personality and touches no rules.

**Also in 2.0:** a perception layer (images described on arrival, voice transcribed locally, elapsed
time and a one-shot "didn't send" notice — inputs, not tools); memories that carry images; causal core v2
(three scoring bugs fixed, stats migrated to v2); the language layer's exclamation-reaction system and a
root-cause fix for one-time injections being consumed; reality intel (7 free sources, ≤1 injection/4h);
five self-inspection tools (see an image, see a video, browse her album, go quiet, inspect her rules); and
an auditable Bilibili/credential toolchain plus daily silent-failure checks.

Upgrade: **1.4.0 → 2.0.0**. Default behaviour is unchanged (the experience core is off by default; a
missing `experience` section means off). The repository is renamed to `dsh-sevenCoreModel`; old links
redirect and install-path examples are updated.

## What was new in 1.4

- **She checks the sentence before she sends it.** Every group message now goes through a local
  `fishtalk` checker first (read-only, pure statistics, zero-dependency Node CLI, not bundled): stock
  fish-bot phrasing, AI-speak ("not A but B", "essentially"), ≥60 % overlap with something she has
  said before, and verbatim corpus lines. A hard block throws so she rewrites; soft notes only reach
  the log. The same sentence is exempt for 60 seconds — two rewrites and it goes out, so a false
  positive can't leave her speechless. Group chats only, and the binary is resolved once at startup
  (config override → node's directory → Homebrew → npm global → `which`); not installed means the
  check is silently skipped. Send ordering is preserved: the queue slot is taken synchronously before
  the async check, so text, stickers and voice cannot be reordered.
- **Blocked hits feed the language module.** `state/fishtalk-stats.json` keeps totals and the last 200
  blocked lines; once there are ≥3 in seven days, one line a day tells her the top 3 problems *and how
  real people in the group put it* — a style hint, not a memory record.
- **Voice turns don't leak into QQ.** A `voice-active` marker set by the voice lab makes every QQ send
  path refuse, and a turn started under it is flagged so its end skips the QQ no-action fallback.
  Voice conversations get the language module, causal core and mood snapshot too, plus a
  per-conversation 15-minute emotion lock and a no-"happy" rule for very short lines — consecutive
  sentences stop jumping between tones.
- **Memory recall, two tiers.** The hot card is searched first; when fewer than 4 hits come back the
  full archive is searched as well (cached by mtime). Two-character Chinese keywords now match (the old
  ≥3 rule meant most Chinese keywords never did), and the "do you remember" keyword gate is gone —
  recall runs every turn and costs nothing when it finds nothing.
- **Smaller things.** Thought TTL unified at 7 days (actionable) / 3 days (idle); room goals 30 → 7
  days; the speaker line appears in private chat only; the last 10 messages around an image are passed
  to her as the image's labels; rule decay writes candidates to `state/rules-decay-candidates.json`
  instead of demoting rules by character overlap; the "already recommended" Bilibili list is no longer
  injected every turn; voice messages carry a timestamp; the "things you have already told each
  other" block shows 4 lines instead of 8.

### Highlights in 1.3

- **Memory that knows whose memory it is.** Group-sourced records are stamped with group + speaker
  before they enter her private context; records whose speaker is unknown are dropped. The prompt
  header states it plainly: what a group member said is not what the owner said.
- **Continuity without the noise.** The first turn of every conversation carries one real event from
  the last 48 hours (one line, ≤120 chars, once a day). Rest replay surfaces memories at least seven
  days old only after 20 quiet minutes; a write-back gate accepts only conclusions, decisions,
  pitfalls, preferences and agreements.
- **Emotion with a soft ceiling.** `patience` used to pin at 0.85 for days; it now drifts toward 0.72
  (recently asked) / 0.80 (idle) and recovers on a half-life instead of a step function.
- **A voice channel that knows when not to talk.** Local TTS with content-addressed caching (style in
  the cache key), readable failures that fall back to typing, and a voice-opportunity model: late
  night / low energy / short replies lower the odds; at most two a day.
- **Rules and language that earn their place.** Owner teaching passes a gate (core / candidate pool /
  discard); the rules core was compressed 7,062 → 6,694 chars inside a 7,200 budget; slang injection
  only carries words seen in recent messages; a bracket-style self-check flags a sentence-tail habit
  without rewriting a word.
- **Boundaries that hold.** Private wishes stay out of group prompts; reflections are filtered by
  origin; a private token used against a group returns 403 + audit; per-group silence stops group
  outbound only; stickers are told apart from photos; an 8.79 MB image is downscaled to 598 KB.
  Also new: a read-only memory-DB audit (`scripts/memory-db-audit.mjs`) and an injection audit that
  reads the delivered prompt rather than a preview.

### Highlights in 1.2

- **Memory, two views.** The memory card is rendered per conversation: records carry a structured
  `originKind`, and the group view physically cannot see private-chat rows (plus a topic index built
  from group samples only). No text labels, no reminders — the private side simply never enters the
  group prompt.
- **Digest v2 — events, not statistics.** The daily writer used to say "we talked about X; 58 messages,
  you said 76". It now records concrete events (who said what, an agreement, a high-emotion moment,
  an action she took), unpinned, bounded to 2–3 per conversation and 5 per day.
- **The ingestion leak is gone.** `inboxSeen` (3,000) was smaller than the read window (4,000) so
  ~950 lines were re-ingested every round; the hard 2,000-record cap also fought `config.maxRecords`.
  Both fixed, plus a streaming archive dedupe tool: **139,936 rows → 5,497 unique ids, 116 MB → 4.5 MB**
  on a real archive, idempotent and backed up.
- **Topic map that survives eviction.** Topic pages are merged with facts from the hot card and
  rebuilt index; conflicts mark rows `superseded`, status topics keep only the latest row.
- **Candidate rules.** Group-learned lines no longer race into the rules core: they enter a candidate
  pool she decides on at diary time; only direct teaching goes straight in.
- **Voice trim that stays readable.** Length/compound-sentence interrupts now require the rewritten
  sentence to be self-contained — no dangling "that price" with the premise deleted.
- **New web/media helpers**: `html-text.js` (readable body + tables), `image-extract.js` (image URLs,
  read-only), `screenshot.js` (navigate → settle → capture).

Full changelog: [docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md).

### Highlights in 1.1

- **Rules finally reach the model.** Root cause fix: the rules file (5,972 chars) was only ever
  read by the console — the inject path used a hard-sliced character card, so every rule change
  since day one was invisible to her. The whole file is injected now, the 6,000-char truncation is
  gone, and the console lists every rule with its last-used time.
- **Learning, two tiers.** Prohibition sentences from group members, positive phrasing from the
  owner; full-sentence topics instead of fragments; group learning goes to a candidate pool she
  decides on at diary time, instead of waiting for a repetition that never comes.
- **Prompt-injection shield** — inbound group text is scanned for "ignore your instructions",
  impersonation of the owner, and attempts to read or rewrite memory; hits are neutralised
  before they reach the model (`src/prompt-shield.js`).
- **Search memory** — what she looked up (and what came back) is kept, so she can recall
  "I checked that before" instead of re-searching blindly.
- **Sticker semantics** — stickers carry emotion/content/tags; picking one is matched to the
  current mood instead of cycling the same three.
- **Care beyond chat** — `qq_create_task`: she can ask you to do one small thing (sleep,
  eat, take a walk), and remembers whether you did it.
- **Quotas that follow the room** — per-group quota is distributed by activity level instead
  of split evenly, with quieter nights.
- **Agent presets are included** — `surfcore/dsh/agent-presets/` now ships both `qq-chat` and
  `qq-chat-v2`, so `node scripts/setup-dsh.mjs` has something to install.
- **Deep-dive documentation** — `surfcore/docs/guides/MODULE-*.md` and `SUBSYSTEM-*.md`:
  ~600 KB of line-by-line notes (`file:line`) for the bridge, the cores, the plugin host,
  Bilibili, the desktop pet and the voice path.
- **Configurable, not hard-coded** — interest words, forbidden character names (identity
  guard) and the bot's own QQ now come from `config.json`; nothing personal is baked in.

---

## What you get after installing

Once installed, and once you have written a character card, she will:

- **Speak at her own pace** — not every message gets a reply; more likely to join a burst, quieter in a dead channel.
- **Have affect** — tired means shorter sentences and procrastination; being ignored costs mood; patience bottoming out puts her to sleep.
- **Remember and forget** — memories decay from *vivid* down to *impression*, except the ones that matter (first meetings, promises).
- **Close the loop** — 45 minutes after she says something on her own initiative, the outcome (answered / ignored / called out) is settled and fed back into mood.
- **Claim her own time** — one to three quiet slots a day where she decides what to do, and may decide to do nothing.
- **Keep a diary and a story** — four diary slots a day, plus one nightly entry answering "what kind of person have I been lately".
- **Sound like a person** — sentence length aligned with the group, no bullet lists, no summaries, no status reports.

## Repository layout

```
dsh-sevenCoreModel/
├── INSTALL.md              ← start here
├── AGENTS.md               ← hand this to your DSH agent to install it for you
├── README.md / README.zh.md
├── surfcore/               ← the engine
│   ├── src/                seven cores + bridge (~2 MB of source)
│   ├── roles/              character cards live here (templates: _TEMPLATE.md / _TEMPLATE.规则.md)
│   ├── plugins/            DSH plugin (settings UI, presets, Bilibili tools)
│   ├── dsh/agent-presets/  qq-chat / qq-chat-v2 — installed into DSH by setup-dsh.mjs
│   ├── public/             web console
│   ├── scripts/            install, audit, watchdog scripts
│   └── docs/guides/        deeper documentation (ARCHITECTURE, MODULE-*, SUBSYSTEM-*)
└── docs/
    ├── INSTALL-Windows.md  ← full Windows walkthrough
    ├── INSTALL-macOS.md    ← full macOS walkthrough (SnowLuma runs in Docker)
    ├── CHARACTER.md        ← how to write a character (the part that decides "human or not")
    ├── PRIVACY.md          ← what stays local, what leaves the machine
    ├── SECURITY.md         ← permission model and threat model
    ├── TROUBLESHOOTING.md
    ├── OPTIONAL.md         ← voice, image generation, 3D room: not bundled, here's how
    ├── RELEASE-NOTES.md    ← how this package was sanitised, and how to re-verify
    └── THIRD-PARTY.md
```

**Deliberately not included**: anybody's voice pack, 3D room, ComfyUI/SDXL models, real
memories or diaries, the SnowLuma binary, and any personal identifiers.
See [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md).

---

## Quick start (3 minutes)

Requirements: a machine running [DeepSeek Harness](https://github.com/deepseek-ai) (DSH),
Node.js ≥ 22.13, a spare QQ account, and SnowLuma as the OneBot gateway.

```bash
cd surfcore
npm install

cp config.example.json config.json      # then edit ownerQQ / allow lists / SnowLuma token
node scripts/init-character.mjs --name Daughter --owner <your-qq>
node scripts/setup-dsh.mjs

# restart DSH, then:
npm start
```

Open `http://127.0.0.1:3100/?token=<contents of state/console-token>` and she is online.
Everything after that is writing `roles/Daughter.md` — that file decides whether she reads
as a person.

Full steps: [INSTALL.md](INSTALL.md) · [Windows](docs/INSTALL-Windows.md) · [macOS](docs/INSTALL-macOS.md)

---

## Honest notes

- **What this can do**: keep a language model in a chat group *with persistent state*, such that being ignored genuinely changes how willing she is to speak next time.
- **What this cannot do**: make her conscious, make her love you, or make her "live" while nothing is waking her. Every behaviour is driven by a wake; no wake, no inner life.
- **She is yours**: character card, rules and memory are local files. Edit, back up, delete — and you can keep several (`roles/` holds many, switch from the console).
- **Don't make "sounding human" a KPI.** The more you measure it, the more she performs it, and performance reads worse than stiffness. See the last section of [docs/CHARACTER.md](docs/CHARACTER.md).

## License

Engine: MIT (see [LICENSE](LICENSE)). Third-party components and non-redistributable
assets are covered in [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md).
