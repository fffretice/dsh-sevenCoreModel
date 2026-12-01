# yourDaughter · SevenCoreModel

> A persona agent that lives in a QQ group — built on seven coupled cores.
> Personality, rules, memory, emotion, causality, language and experience, plus the mechanisms that
> turn a chat model into someone who is *continuously there* instead of answering on demand.

[中文文档](README.zh.md) · [Install](INSTALL.md) · [Character authoring](docs/CHARACTER.md) · [Automation & sub-agents](docs/AUTOMATION.md) · [Windows guide](docs/INSTALL-Windows.md) · [macOS guide](docs/INSTALL-macOS.md)

This is not another "LLM wired to a chat app" framework. It gives the model an identity,
a memory that forgets, a circadian rhythm, and two hands (QQ + Bilibili) — and it makes
all of those things **interact**, so behaviour changes with state instead of being executed.

Current release: **2.1.0**.

## What's new in 2.1 — She learns while it talks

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
