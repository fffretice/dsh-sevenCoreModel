> English version: [RELEASE-NOTES.md](./RELEASE-NOTES.md)

# 发布说明：这个包是怎么清洗出来的

这份文件写给**要再分发它的人**，也写给未来的自己：说明哪些东西被剥离了、依据是什么、怎么复核。

---

## 零、版本 2.3.0（2026-12-28）

**记住那句「除非」。** 2.3 在容量内把新教的长用法和它的例外一起保存；私聊放不下完整说明时提示回看；旧记录缺后半句时标出不确定性；查过正文、有依据的候选解释先帮角色理解再决定是否使用；判断旧经验是否仍成立时核对群里的引用与证据。

## 零、版本 2.2.2（2026-12-15）

**维护版：inbox 会话键、04:00 换代清理、全量归档去重、配置漂移、日志轮转。**

给 2.2.1 的一个短跟进，收掉跑几天之后才会冒出来的边角问题；没有新功能，也无需配置或数据迁移，
2.2.1 → 2.2.2 直接替换即可。

- **inbox 去重键带上会话。** 记忆 inbox 的 hash 原来是 `date|senderId|text|mediaKey`：同一个人同一天在
  两个群（或私聊+群）说同一句话会被当重复吞掉。现在 key 含会话/群 id，`findDuplicate()` 也按会话比较；
  旧式 key 仍可回退匹配（旧 inbox 既不会被重复吞、也不会重复写），同会话内仍去重
  （`src/memory-card.js`；`test-memory-card` 46/46）。
- **04:00 换代清掉旧会话。** `rotateSessionContext()` 现在对齐 `retireSession()`：退订旧会话事件
  （`api.events.forget`）、解除挂起唤醒租约、清掉按 key 记的缓存（发送失败/活跃等待/限流桶/待投递队列）
  与旧模型/工具账本——同时保留唤醒配置、记忆与 agentToken（换代不是退役）。04:00 时正忙的会话不再
  「当天永久跳过」：先换空闲会话，忙的记进 `state/session-rotate.json` 的 `pending`，之后每 5 分钟心跳
  重试直到清空；真正换模式/owner 仍照常退役（`src/bridge.js`；`test-issue-regressions`、`test-wake-guard`）。
- **全量归档重复行不再复发。** `scripts/memory-full-dedupe.mjs` 是默认 dry-run 的全量归档去重工具：
  精确分类同 id 多行、`evictedAt` 双胞胎、两次 `archivedAt`、完全同行与内容冲突；`--apply --yes` 先备份、
  写 manifest、可 `--rollback`；文件在备份后被追加/改写时回滚会拒绝覆盖。参考归档一次去重
  **19,129 行 → 18,271 行、0 重复**（stats 对账一致）。桥接淘汰钩子对带 `fullArchivedAt` 的 victim 不再
  重复追加 `evictedAt`（日志 60 秒节流，未归档的仍照常追加）
  （`scripts/memory-full-dedupe.mjs`、`src/bridge.js`；`test-memory-full-dedupe` 3/3、`test-issue-regressions`）。
- **配置漂移与日志轮转。** `config.example.json` 补齐为键完整模板（参考树 1,019 行；本包保留公开默认后
  1,016 行）：`role.maxInjectChars: 7200`、`memoryCard`、`vision.endpoint`、`quietHours`、`bracketStyle`、
  `recentEvents`、`bili.fullwatch`、`assistant`、`causalCore`、`narrative`、`socialV2.moodPatience` 等不再
  缺失。`scripts/config-drift.mjs` 只读对比 live `config.json` 与模板：`missingInExample` / `exampleOnly` /
  `changed` / `sensitiveLeaks`；凭据只显示掩码、退出码恒 0、可 `--json`。**以 `config.json` 为准，example
  只是模板**，不要把模板覆盖回 live。`scripts/shadow-runner.sh` 与 `scripts/recent-events.mjs` 的追加日志
  超过 5 MB 自动轮转（保留 1 份备份），长期运行不再堆出 10 MB+ 日志
  （`scripts/config-drift.mjs`、`scripts/test-config-drift.mjs` 7/7、`scripts/test-log-rotation.mjs` 5/5）。
- **内容审计同时看群版卡。** `scripts/content-audit.mjs` 现在同时读群版与私聊版 prompt：section 数、
  回顾条数/占比、空行、群版是否混入私聊回顾；阈值只报真问题（正常的 8 条回顾 / 8 板块不误报），
  `summaryLine` 保持兼容。参考部署实跑仍是 1 条既有经验短印象、无新增误报。`scripts/injection-audit.mjs`
  不再把已知的 8 条回顾裁剪误报成静默截断（按裁后卡比对），人格卡候选与桥接同一份列表。
- **文档对账。** `DATA-AND-CONFIG.md`（模板行/键数、`role.maxInjectChars` 7200、工具开关数、config-drift
  用法、「以 config.json 为准」）、`MEMORY_CARD.md`（`autoCompact` 仅 `maxChars > 0` 生效；`maxChars = 0`
  只告警）、`MODULE-BRIDGE.md`、`MODULE-CORE-A.md`、`UI-AND-CONSOLE.md`、`ARCHITECTURE.md`、
  `BOUNDARIES.md`、`AGENT-TOOLS-AND-PRESETS.md`（68 个 `qq_*` 工具、5 个 web-search 工具）、
  `SECURITY_BASELINE.md`、`docs/README.md` 与旧 guides 补上带日期的历史/快照说明与最新数字；死链删除或
  改代码路径。`surfcore/docs` 内部断链从 45（2.1 树）降到 25，无新增断链。
- **验证。** `node --check` 覆盖全部随包 `.js`/`.mjs`：540 个文件，0 语法错误。`release-audit`：665 个文件，
  **high 0 / mid 331 / low 4**；相对 2.2.1 新增的 11 条 mid 全是夹具：新 `test-config-drift.mjs` 夹具里十处
  同一个占位群号、以及 `pushcount-shadow.mjs` 的一个 PRNG 常量。绿色：`test-issue-regressions` 14 项 PASS、
  `test-memory-card` 46/46、`test-memory-full-dedupe` 3/3、`test-config-drift` 7/7、
  `test-log-rotation` 5/5、`test-audit-security-mcp` 12/12、`test-media-search` 通过、
  `test-forward` 24 项通过（`config.json` 可读性检查在干净包缺配置，属既有环境依赖）、
  `test-memory-card-wiring` OK、`test-memory-recap-filter` 6/6、`test-history-index` 41/41、
  `test-history-index-fixes` 79/79、`test-history-wiki-bridge` 37 组。`test-prompt-cache-order` 在干净包里
  仍跳过 A/B（快照不随包）。

## 零·一、版本 2.2.1（2026-12-15）

**热修：群主题目录按视图、preset 空窗不误退役、同一句纠正去重。**

2.2.0 的发布说明已经写了「群主题目录只列有 group/public 事实的主题」，但目录接口当时仍返回私聊全量。
这个热修补上这句承诺，并收进验证时发现的两处边界。无需配置或数据迁移；2.2.0 → 2.2.1 直接替换即可。

- **群主题目录有了视图。** `listTopics(memoryDir, { view = 'private' })`（以及桥接用的
  `listMemoryTopics` 别名）现在接受 `'group'`：只统计 group/public 事实、只列至少有一条这类事实的主题；
  规则档案页（`规则-*.md`）按 `_index-group.md` 同口径保留；热卡读不到时群视角 fail-closed 返回 `[]`，
  不回退到私聊列表。`GET /api/socialV2/memory-topics?key=...` 按令牌所属会话 key 传 `view` 并在响应里
  返回 `view`；私聊视图行为完全不变（默认、`view=private`、不传 options 三者一致）。参考部署群目录
  **14 个主题 vs 私聊 18 个**；混合主题的 `facts`/`latest` 不再泄露私聊条数或日期。
  （`src/memory-topics.js`、`src/bridge.js`；`test-memory-topics-view` 增加列表视图用例，
  `test-issue-regressions` 断言 HTTP 群/私聊目录输出。）
- **preset 空窗不误退役。** `dshPresetIds` 为空（启动瞬间、`agentPresets.list` 瞬时失败）时，
  `sessionPolicy()` 的 preset 列不可靠；现在只要 mode 与 owner 仍一致就复用已有会话、保留已存策略待
  复核、不轮换 agentToken，并打 `[preset空窗]` 日志。真正换模式/换 owner 仍返回 false 并退役；清单恢复
  后 `isCurrentSession` 重新按真实策略校验。（`src/bridge.js`；`test-issue-regressions` 覆盖复用、
  不新建、不取消、不轮换 token、投递成功、换模式仍退役。）
- **同一句纠正只注入一次。** `situationLineFor()` 现在接受调用方预计算的 `guessLine`（显式空串表示
  「已由 evidence 展示」）；`buildWakePromptV2` 统一算一次身份纠正行并同时传给 evidence 与「先看一眼」
  块，同 key、同一句（约 60 字）只出现一次。（`src/bridge.js`；`test-issue-regressions`。）
- **测试时钟夹具。** `audit-bridge-harness.mjs` 默认关掉 wall-clock 夜间静默（01:00–07:00），与 token
  guard 同处理；真要测夜间静默的用例显式覆盖。这是 `test-issue-regressions` 与 history/answer/reply-check
  套件凌晨 1 点后在绿树上假红的原因。`test-issue-regressions` 相应把 `quietHours` 覆盖移进 `socialV2`。
- **本热修验证。** `node --check` 覆盖全部 533 个随包 `.js`/`.mjs`：0 错误。`release-audit`：657 个文件，
  **high 0 / mid 320 / low 4**（与 2.2.0 相同，无新增标识）。绿色：`test-issue-regressions` **11 项 PASS**
  （新增主题目录 + preset 空窗 + 同句纠正去重）、`test-memory-topics-view` 通过（新增 listTopics
  群/私聊/fail-closed 用例）、`test-memory-card` 44/44、`test-memory-card-wiring` OK、
  `test-memory-recap-filter` 6/6、`test-audit-security-mcp` 12/12、`test-media-search` 通过、
  `test-history-index` 41/41、`test-history-index-fixes` 79/79、`test-history-wiki-bridge` 37 组。
  `test-prompt-cache-order` 在干净包里仍跳过 A/B（快照不随包）。
- **如实说明。** 2.2.0 发布说明把群主题目录写成已经按视图过滤，那句话跑在代码前面；2.2.1 让代码追上。
  参考部署桥接已在提交前于 01:07 重启生效。

## 零·二、版本 2.2.0（2026-12-15）

**SevenCoreModel 2.2 —— 同一个人，不同的房间。**

2.2 是一次「边界 + 可靠性」更新。她还是同一个人、过着同一份日子，但她**能看到什么**、**能说什么**，
开始取决于她此刻在哪个房间。同一轮也修掉了几个「系统在骗自己」的安静处：预览会吃掉一次性提醒、
群会话拿到私聊记忆卡、算了却没进提示块的初始提示词、一夜写 25 份的备份循环，以及一张图把 MCP 工具
响应顶过 DSH 10 MiB 上限。它还收进了 2.1.0 到本版之间的工作：撤回自己刚发的消息、可以搜也可以「深查」
的本地记忆 Wiki、群聊开口前的适配判断，以及「先核对再认领」的身份守卫。下面每一条都能在点名的文件和
它的测试里核对。

### 房间决定记忆

- **一个房间一张卡，绝不回退。** `qq_get_prompt`、角色提示与 `memory-card-prompt-qq*.md` 按会话 key
  取视图：群读 `memory-card-prompt-qq-group.md`、私聊读私聊卡；群版缺失时宁可空着，不回退读私聊卡。
  reserved-2 的 `qq_get_prompt` 不再重复返回顶层 `memoryCard`，记忆卡只在 `role.hint` 里按对的 key 出现
  一次（`src/bridge.js`；`test-issue-regressions`、`test-memory-card-wiring`）。
- **主题也有视图。** `GET /api/socialV2/memory-topic` 支持 `view=group|private`：群视角过滤私聊事实与
  私聊回顾；只有私聊事实的主题对群返回 404；群主题目录只列有群/公开事实的主题
  （`src/memory-topics.js`；`test-memory-topics-view`、`test-issue-regressions`）。
- **回顾笔记不进主题层。** `rebuildTopics()` 跳过带回顾标签/来源/标题/格式的笔记（`isRecapRecord` /
  `isRecapFactText`），每日回顾不再被当成主题事实。参考部署里主题页曾累积 137 条回顾笔记，其中 24 条
  私聊回顾混进了一个群的主题页；重建现在会清掉（`src/memory-topics.js`、`test-memory-card`）。
- **私聊回顾配额归她自己。** 私聊视图在切片前排除群来源回顾、丢掉 `null`/空行：参考卡从「2 条私聊回顾 /
  19 行空位」变为「8 条私聊回顾 / 8 个板块」，群视图不变（`src/memory-card.js`、`test-memory-card` 44/44、
  `test-memory-recap-filter` 6/6）。
- **回顾注入上限 8。** 渲染器（`limitsForSections`：digest 8）与桥接读入（`trimRecapForPrompt(8)`）同口径，
  插件写回的 17 条回顾再也灌不满 3,100 字的卡；注入视图剔除道歉/检讨/承诺段，同主题 7 天去重
  （`src/memory-card.js`）。
- **备份不再雪崩。** 插件只在每日衰减真的到期时才留每日备份（`isDailyBackupDue` → `needsDailyDecay`），
  不再看日历日期。旧规则在 00:00～04:00 每 10 分钟备份一次（参考机器一夜 25 份 / 约 188 MB）；现在一夜只有
  04:07 的 1 份（`src/memory-card.js`、`plugins/surfcore/lib/memory-card.js`）。

### 一份提示，只构建一次

- **dry 只读，真投递只建一次。** reserved-2 唤醒不再先 dry 构建一份再丢掉；`deliverPromptNow` 用
  `delivery: true` 构建唯一一份。被旧 dry 构建吃掉的一次性块——观察、`先看一眼`、感叹提示、收尾反思、
  教学回看、不熟话题提示——全部补了 `dry` 守卫，`/wake-prompt?dry=1` 不再推进冷却、不再消费真投递要用的
  提醒。`test-issue-regressions` 断言 dry 不消费、一次真实投递包含全部 6 个块。
- **初始提示词终于送达。** `initialPromptLine` 之前算了却从未进 `wakePromptBlocks`；现在登记为
  `{ id: 'initialPrompt' }`、L3、仅 `reason === 'bootstrap'` 非空（`src/bridge.js`；`test-v2-initial-prompt`、
  `test-issue-regressions`）。
- **重启不再丢 4 个字段。** save 白名单里有收尾反思/教学回看/等他回话/群友在说话，load 却没读
  （`src/bridge.js`）；真实 prompt 验收发现并补了回归。
- **提示更短更干净。** 两处重复的「最近自己做过的事」清单缩成一句去处提示；回顾上限 20→8；人格卡已含
  `三·七` 与 `十五` 时，约 500 字的旧底色块不再二次注入（也不再从归档角色包拉回过时的 `三·八`）。参考
  部署团队整改后 dry prompt 为群 24,588 / 私聊 25,450，仍略高于 24K 告警线——剩下的是规则、人格、群规与
  表情策略，不是重复块。`injection-audit` 按裁后的群版卡比对，静默截断数 1→0。
- **prompt 缓存 A/B 保持诚实。** `test-prompt-cache-order` 仍验证四层顺序与 kill switch；干净包不携带
  实现期 `.bak-pre-promptcache-*` 快照，A/B 部分按 2.1 口径 skip；已知的 post-baseline 文案增量
  （`outcomesPromptLine` 去处提示）显式登记，避免 A/B 悄悄漂移。

### 身份：先核对，再认领

- **先看锚点。** 看图先核对账号/UID/主页锚点，只头像或昵称像不算数；预设里旧的「若拿不准就按可能是
  自己」改成「拿不准先问一句」。`qq_get_self_image` 改为「以实际看到的头像为准」，不再写死 Q 版形象
  （`src/self-identity.js`、`src/bili-memory.js`、`dsh/agent-presets/qq-chat-v2/`、
  `plugins/surfcore/presets/qq-chat-v2.patch.yml`；`test-identity-hardcodes`）。
- **鱼词与 DeepSeek 身份词清掉。** 默认唤醒词、兴趣规则、目的自指、图片+关键词免概率捷径、`FISH_RE` /
  `fishRecent`、`selfNickname` 的 `'deepseek'` 兜底、B站召回触发词都不再把鱼话题或模型名当成「在说她」
  （`src/bridge.js`、`src/purpose-engine.js`、`src/bili-memory.js`；`test-identity-hardcodes`、
  `test-qq-model-view`）。
- **B站身份不再退化成空白。** `bili.config.json` 缺 `self.name/self.mid` 时，B站侧用当前角色名 + 登录
  凭据里的 `dedeuserid` 兜底，不再输出「B站账号 / mid 未知」（`src/bili-memory.js`；`test-self-identity`）。
- **出站守卫覆盖裸号。** 合体层 `admin` 缺失时，B站出站守卫会从仓库 `config.ownerQQ` 补受保护身份，
  裸 QQ 号/mid 也会被拦，不只认带「QQ 号」前缀的文本（`plugins/surfcore/tools/lib/outbound-guard.mjs`；
  `test-identity-guard`）。
- **预设与语音文案。** 预设不再泄漏 `ownerQQ，控制台可设置` 占位符，统一称「管理员」；语音说明按已启用
  语音的环境改写，并保留「工具可能被禁用——别重试、别假装发了」的兜底（`dsh/agent-presets/qq-chat-v2/`、
  `plugins/surfcore/presets/qq-chat-v2.patch.yml`；`test-qq-preset-contract` 10/10、`test-voice-system`
  47 项通过）。注意：随包 `config.example.json` 仍是 `socialV2.voice.enabled: false`，预设按「语音已启用」
  写，禁用时由兜底文案覆盖。
- **CUA 预先挡住。** `qq-tool-restrict` 把 `cua` 加入受限本地执行工具名单并挂在 QQ 预设上，启用可选
  `dsh-cua-bundle` 时桌面控制不会悄悄继承进 QQ 会话；`test-preset-local-tools` 认可 `cua` 是扫描器看不到
  的真实 DSH 工具，并在本地 `@deepseek-ai` 安装不完整时跳过工具名对账。
- **部署数据 vs 发布包。** 参考部署还更新了角色卡（主人别名、相似昵称消歧）并在记忆卡钉了一条 `anchor`
  纠正记录；那些是数据不是代码，不随包分发；读真实角色包的 `test-identity-anchor` / `test-identity-data`
  不发布，随包的是静态守卫 `test-identity-hardcodes`。

### 因果核心不再虚报

- **裸「机器人」不再算被叫机器人。** 参考部署 9 条 `called_out` 里 8 条是「恐怖机器人 / 机器人士兵 /
  智能体」；正则改为要求自我指认（「你是不是机器人」「你说话像机器人」「机器人味太冲」），AI 腔模式保留
  （`src/causal-core.js`；`test-causal-core` 11 组）。
- **一次行动，只认第一句。** `noteSpoke()` 只标最新未开口 pending，守住 45 分钟硬窗（旧实现可拖到
  90 分钟），不改写首次发言的 `spokeAt`/`spokeText`；`expirePending()` 在窗口结束结算。
- **认错纠正只认身份、按会话。** `isIdentityCorrection()` 只收明确的「认错人/不是你」，拒绝假设句
  （「你可别认错」）与泛泛「不是这个」；`guessMiss` 按会话 key 过滤、保留原话（可带 `mine`），旧数据里的
  泛泛误报在 `normalizeState` 清掉。参考部署 `guessMisses` 20→8。

### 工具不再提前掐断、不再顶爆响应

- **等待预算覆盖桥接上限。** `qq_wait_for_messages` 预算改为 `timeoutMs + 120s + 5s + 20s`，封顶 725 秒
  （DSH 的 `toolCallTimeoutMs`），合法的 120s/300s/600s 等待不再在 155 秒被客户端掐断
  （`src/mcp-snowluma-safe.js`；`test-audit-security-mcp` 12/12）。
- **MCP 图片预算守住 10 MiB。** MCP 工具结果里的图片单张/合计原图 ≤6.5 MiB、每次响应 base64 ≤9 MiB；
  5×1.6 MiB 只留 4 张 + 文字说明。桥接与 MCP 两侧对 `qq_get_message_images`、`qq_get_forward_msg`、
  `qq_get_sticker_image`、`qq_get_self_image` 共同生效；超限图转文字说明，不再静默丢或把工具调用打崩
  （`src/mcp-snowluma-safe.js`、`src/bridge.js`；`test-audit-security-mcp`、`test-media-search`）。
- **旧/静态表情回退 PNG。** `raw300.gif` 404 时再试 `raw300.png`；失败的 CDN 候选记 30 分钟负缓存
  （500 条上限），同一死链不会每次唤醒重试（`src/bridge.js`；`test-media-search`）。
- **撤回自己刚发的消息。** 所有发送路径登记 OneBot `message_id`（文字/图片/表情/语音；最近 500 条、正文
  截 40 字，`state/sent-message-ids.jsonl`）。`POST /api/socialV2/recall-message` 与 MCP 工具
  `qq_recall_message` 只撤自己刚发的、按 id、用所属会话令牌、默认 120 秒窗口
  （`socialV2.recall.windowMs`）；`delete_msg` 成功才记 `recalledAt`，失败原样报错
  （`src/sent-message-ids.js`、`src/bridge.js`、`src/mcp-snowluma-safe.js`；`test-recall-message` 9 组）。
- **1214 模型就绪。** `deepseek-flash` 即 DeepSeek-V4.1-Flash（1214）；四个 QQ 会话固定
  `deepseek-account/deepseek-flash` + `max` 思考强度，控制台改强度后桥接在下一条消息重新 `selectModel`
  （`src/bridge.js`、`test-qq-model-view`）。切换前参考部署记录 209 次工具调用、7 次错误（3.3%）、0 次
  unknown tool；沙盒自改进任务（回顾上限 20→8 + 回归 + 变异验证）2.5 分钟、31 次工具调用、42/42 通过。
  这是能力数据点，不等于「1214 更聪明」——48 小时 QQ 观察仍是验收标准。

### 运维、教学卫生与今天其余整改

- **体检探对视觉端点。** `scripts/feature-health.mjs` 从 `config.vision.endpoint` 读端点（参考部署 8769、
  缺省回退 8768），detail 里带 `endpointSource`，不再总探旧的 500M 回滚端口；`test-feature-health` 19/19。
- **outbox 安全补发。** `notify-owner.sh --flush-outbox`（成功发送后也会异步触发）重试失败告警：每次 ≤3 条、
  超过 24 小时过期丢弃并留日志（不算「今天已报」）、flock 防重、成功删行/失败保留；`test-notify-outbox`
  8/8（`scripts/notify-owner.sh`）。
- **备份裁剪默认不动手。** `scripts/trim-memory-card-backups.mjs` 默认 dry-run；保留最近 3 个本地日全部
  memory-card 副本 + 关键节点快照（pre-/manual/forceDecay/before/restore），其余顶层
  `memory-card-*` / `memory-card-full-stats-*` 只在 `--apply --yes` 后裁剪；非 memory-card 备份与记忆本体不碰。
- **内容审计与教学清理。** `scripts/content-audit.mjs` 是确定性、零模型调用的四类沉淀审计（规则核心、
  经验核心、教学/学习通道、记忆卡回顾）。参考部署清理 25 条超期/过短/系统侧教学与 7 条非教学 pending
  （`needs_her_input`）后，content-audit 结果 26→1，rules-audit 保持 5356 条 / 0 问题。
  `scripts/build-corrections-topic.mjs`（17/17）从负向反馈生成「我犯过的错」主题页：模型优先归类
  （每批 ≤40 条、按事件 id 缓存）+ `corrections-topic-rules.json` 词表兜底。
- **12-14 团队审查整改。** 7 个只读审查组 + 8 组整改（桥接身份/记忆隔离、记忆备份/配额/主题、身份
  文档/预设/出站守卫、运维、PM 文档、因果、MCP 等待/CUA、教学清理）产出以上修复；开始时红的
  `test-issue-regressions` 与 `test-prompt-cache-order` 已转绿（干净包 A/B 按设计 skip）。内部 PM
  runbook 与文档不随包分发。

### 2.1.0 以来的其他改动

- **发送前核对 v2.1（12-02）。** 跨窗口 revise 必须同时有 `repeat` 与具体证据候选；问候只认同话题且
  ≤4 小时；事实类不限时间但要证据；无证据不 hold；近 24 小时同话题问候进候选池
  （`src/language-prefetch.js`；`test-language-prefetch`）。
- **行动/表达适配判断。** `preActionFitCheck()`（默认开启，`language.prefetch.actionFit`，置信度 ≥0.75、
  1.8 秒超时、失败放行）在群聊发送前判 `ok / move / hold / refuse`：该私下说的自动转私聊给管理员、时机
  不对的转软 revise 提示。参考部署 9 条回放命中私事/放行接梗；首个上线日 8 条真实群发全部 `fit: ok`、
  无 false hold。
- **点评式接话结构提示。** `isCommentyText`（短、无逗号、无问号、句尾「（」、开头像评价）在最近 8 条里
  ≥4 条命中时给一条事实提示；`commentyStreamHint()` 对成串同型回复做软退回（每群 10 分钟冷却，不硬拦）
  （`src/style-core.js`、`src/bridge.js`；`test-style-commenty` 4/4）。
- **候选与教学卫生。** 候选规则池只收结构上对着她说的句子（或管理员私聊教学）；只注入已分诊的
  `needs_her_input`；教学批处理逐条存储（不再用「；」缝合）；经验记录同 id 按 last-wins 压缩
  （`src/pending-rules.js`、`src/bridge.js`、`src/experience-core.js`）。
- **记忆 Wiki（12-05 → 12-08）。** `scripts/build-history-index.mjs` 把她的 DSH 会话日志（只索引她的 agent
  cwd）、记忆卡、inbox、经验、日记、房间笔记、教学行建成本地 SQLite FTS5 索引；增量、重建有备份/回滚。
  `history-search.mjs` 支持 bigram OR、单字前缀与 1 秒预算；`memory_db_quickSearch` 每会话 30 次/分。
  `history-research.mjs` 跑后台深查（≤3 分钟、≤2 次模型调用、同会话 10 分钟冷却、每日 30 次），笔记
  ≤800 字、24h 过期、只注入所属会话一次、真投递成功才标 used；支持 `assistant` 通道。
  `wiki-usage-stats.mjs` 出周报；工具定名 `memory_db_quickSearch` / `memory_db_deepSearch`，唤醒提示加入
  静态工具地图块（`src/history-wiki.js`、`src/bridge.js`、`src/mcp-snowluma-safe.js`；
  `test-history-index` 41、`-fixes` 79、`test-history-research` 20、`test-history-wiki-bridge` 37 组、
  `test-history-assistant` 7、`test-wiki-usage-stats` 6、`test-memory-db-naming` 7）。
- **回答唤醒、发送前查记忆、文本观察（12-09）。** `closeConversation` 在她刚说话且还没人回时不再取消仍需
  要的 reply check；inbox 里「别人在回答她刚说的话」可排 `answer` 唤醒（`socialV2.wake.answerWake`，默认关）；
  发送前发现不认得的名字/实体/旧承诺可查长期记忆（`languageCore.presendLookup`，默认关）；她提问→别人回答
  写成文本观察进经验核心（`experience.perception.textObservations`，默认关；开启也先 shadow，
  `recall/promote` 仍 false）（`src/bridge.js`、`src/experience-core.js`；`test-answer-wake` 15、
  `test-text-observations` 11 组）。
- **其他。** B站日常请求改用完整 Chrome UA + 登录 cookie，避开 `-412`
  （`plugins/surfcore/tools/commands/daily.mjs`）；主题摘要/群视角测试与 `test-memory-topics-accumulate`
  覆盖主题层；`scripts/test-audit.mjs` 登记新回归。

### 验证

在干净副本（无 `config.json`、无 `state/`；`node_modules` 链接或安装）里执行：

- `node --check` 覆盖全部 `.js` / `.mjs`：**533 个文件，0 语法错误**。
- `node scripts/release-audit.mjs`：**扫描 657 个文件，high 0 / mid 320 / low 4**（2.1 基线：
  624 / 0 / 312 / 4）。新增的 8 条 `mid` 全是测试夹具：1×1 GIF/PNG 十六进制常量、32 个 `A` 的占位串、
  脱敏用例里的假 `sk-` 密钥、一个假手机号、一个 LCG/PRNG 常量、一个测试 CDN id。没有发现
  真实标识/路径/token/凭据；denylist grep 为 0。`--strict` 仍因 `mid` > 0 退出 1——本仓库发布闸是
  「high 0 + 人工 denylist = 0」（同 2.1）。
- `node scripts/privacy-scan.mjs --tracked-only`：6 处命中，全部是 2.0/2.1 已记录的占位路径误报
  （README 示例、`SNOWLUMA_TROUBLESHOOT.md` ×2、`lib/paths.js`、`lib/scheduler.js`、
  `src/snowluma-conn.js`）。
- 本包绿色功能测试：`test-issue-regressions` 9 项 PASS、`test-memory-card` 44/44、
  `test-memory-card-wiring` OK、`test-memory-recap-filter` 6/6、`test-memory-topics-view` / `-accumulate` /
  `test-memory-attribution*` 通过、`test-language-prefetch` 39/39、`test-qq-preset-contract` 10/10、
  `test-voice-system` 47 项通过、`test-audit-security-mcp` 12/12、`test-media-search` 全过、
  `test-answer-wake` 15/15、`test-recall-message` 9 组、`test-causal-core` 11 组、`test-text-observations`
  11 组、`test-history-index` 41/41、`test-history-index-fixes` 79/79、`test-history-research` 20/20、
  `test-history-wiki-bridge` 37 组、`test-history-assistant` 7/7、`test-corrections-topic` 17/17、
  `test-corrections-index-only` 通过、`test-feature-health` 19/19、`test-notify-outbox` 8/8、
  `test-style-commenty` 4/4、`test-wiki-usage-stats` 6/6、`test-memory-db-naming` 7/7、
  `test-identity-hardcodes` / `test-self-identity` / `test-identity-guard` OK。
- `test-prompt-cache-order` 跳过逐字节 A/B（快照不随包，沿用 2.1 口径）；`test-injection-audit` 在干净包里
  白名单为空，打印 `SKIP`。
- 干净包全量 `node scripts/test-audit.mjs`：**65/81 脚本通过**；16 项失败都是环境相关，且在 2.1 树上同样
  复现（那边 54/77）——缺真实 `config.json`/`state/`、未安装 `surfcore` 插件包（预设/桥接夹具需要）、缺
  `CHANGELOG.md`、仅 Windows 可用的 `chcp`、macOS `/private` 路径前缀、既有 R16 摘要长度断言。2.1 上红的
  7 个脚本现在变绿（`test-identity-guard`、`test-issue-regressions`、`test-media-search`、
  `test-purpose-engine`、`test-qq-model-view`、`test-self-identity`、`test-v2-initial-prompt`）。
- 审计套件之外、且与当前生产树一致的既有失败：`test-experience-core`（move 措辞断言）、
  `test-pattern-signal`（一条 static bridge 断言与一条生产 prompt 哈希）、`test-memory-attribution-wiring`
  （需要 `config.json`）。

### 兼容与升级

- 版本 **2.1.0 → 2.2.0**。新工具与端点在默认配置下开启：`socialV2.tools.recall`、`historySearch`、
  `historyResearch`；`socialV2.recall.enabled: true`、`windowMs: 120000`；
  `socialV2.historySearch.perMinuteLimit: 30`；`socialV2.historyResearch.perConvCooldownMs: 600000`、
  `dailyLimit: 30`、`maxQuestionChars: 500`、`maxNoteFiles: 2000`、`stallWarnMs: 600000`。
- `language.prefetch.actionFit` 对群聊发言默认开启（`minConfidence: 0.75`、`timeoutMs: 1800`、失败放行）。
  回顾注入上限为 8；群版卡不再由私聊卡合成。
- 可选增项默认关闭，明确配置才花 token：`socialV2.wake.answerWake`（默认 off；参考部署开 live）、
  `languageCore.presendLookup`（默认 off；参考部署 0.5 采样 shadow）、
  `experience.perception.textObservations`（默认 off；参考部署开启并设 120 次/日上限）。
  `config.example.json` 带新键的安全默认值与空白名单。
- 新状态（都在本地、按需创建、不随包分发）：`state/history-index.sqlite`、
  `state/history-index-build.json`、`state/history-index-build.log`、`state/history-index-backups/`、
  `state/research-jobs/`、`state/retrieval-notes/`、`state/wiki-usage.jsonl`、
  `state/sent-message-ids.jsonl`、`state/answer-wake.jsonl`、`state/presend-check.jsonl`（既有）、
  `state/corrections-topic-cache.json`、`state/corrections-topic-last.json`。
- 无需数据迁移：历史索引首次运行时构建；旧因果误报在加载时清掉；旧记忆卡按新上限继续渲染。默认 prompt
  变短（去重 + 回顾上限），升级后首次查看若长度变化属于预期，不是内容丢失。
- 随包 `config.example.json` 仍保留 `socialV2.voice.enabled: false`；预设语音文案按「语音已启用」（参考
  部署）改写，工具报「已关闭/未启用」时由提示词兜底，让她不要重试、不要假装发了语音。

### 隐私

沿用历次发布口径，2.2 重新从头跑了一遍：不含角色卡、记忆卡、日记、聊天记录、真实 QQ 号、真实群号、
token、API key、凭据、语音样本或运行态。本次新增检查：

- 新测试/脚本按 2.1 映射清洗：真实管理员/机器人 QQ 与群号 → `1000000001` / `1000000005` 与
  `1000000002–1000000004`；B站 mid → `1000000003`；本机路径 → `/Users/{{USER}}` / `C:\Users\<user>`；
  真实昵称/别名 → `管理员`、`角色`、`旧名`、`招牌词`、`群友A–D`、`主人 F`、`阿福`；内部 PM 路径与生产
  一次性脚本移出。语言模块里的聊天话题示例改回 2.1 占位（咖啡机 / 同事 / 台灯 / 杯子）。
- 旧 draw `containerHost` 的默认内网地址恢复为 `127.0.0.1`。
- 新测试里的假凭据共 9 行带行内 `release-audit: allow` 标记（`sk-`/`Bearer` 夹具）；审计新增的 8 条
  `mid` 即「验证」节列出的合成夹具。
- 本版不发布：`state/`、`backups/`、真实 `roles/` 与角色包、`config.json`、`HANDOFF.md` / `PITFALLS.md`
  （内部运维文档），以及生产一次性/活数据脚本（`memory-pin-owner-identity`、`memory-apply-summaries`、
  `memory-b3b2-check-live`、`memory-continuity-check`、`rules-impression-audit`、`style-seed-commenty`、
  语言回放脚本、`test-identity-anchor`、`test-identity-data`）。`test-prompt-cache-order` 在缺少实现期
  快照时跳过 A/B；`test-memory-db-naming` 在 `state/feature-announce.json` 缺失时跳过该项；
  `test-experience-core` / `test-pattern-signal` 在 `config.json` 缺失时跳过生产配置断言。


## 零、版本 2.1.0（2026-12-01）

**SevenCoreModel 2.1 —— 她一边说话，一边学会怎么说话。**

2.0 给了第七核「判断一次经历」的能力，但学到的东西全停在预览文件里，等人去打开。2.1 把这条闭环
接上：被教的东西、一个群反复出现的做事方式、一张图和它的名字，都能在下一次用得上的时候回来——
每一条都有独立证据门槛、环境边界和 kill switch。语言核心补上它原本缺的两个时机：
**开口前先看自己的记忆，发送前核一遍事实。** **体验上变了什么：** 以前她记得发生过什么；现在开口前
会先想一下，说完会回头核一遍。下面每一条都能在点名的文件和它的测试里核对。

### 经验核心进入日常

- **经验按独立证据转 live。** `experience.lessons.minIndependentEvidence: 3` 且后验均值 ≥0.7 才从候选
  变 `active`；只有 active 参与注入，且按环境隔离检索。反证不会删掉经验，而是推进
  `challenged`；持续反证才进 `invalidated`（`challengedNegativeWeight: 2` /
  `invalidatedMeanMax: 0.35`，见 `src/experience-core.js`）。
- **教学先路由，不硬塞。** `src/owner-rule-gate.js` 的 `routePrivateTeaching()` 用一次调用把管理员的教学句
  分成 `hard_rule / culture / hypothesis / none`；置信度低于 `route.confidenceMin: 0.7` 时换
  `deepseek-reasoner` 再判。`culture` 先通用化再落库，`hypothesis` 要有因果证据才进账本，`hard_rule`
  自己不改规则核心——只写进 `state/experience/rule-inbox.jsonl` 等人工批。
- **群风是「读」出来的，不是数词频。** `src/env-culture.js`（1,156 行）取一个群最近 7 天（≤160 条）的聊天
  窗口，用深度思考归纳这个群的风格；要 **≥2 条逐字证据**（或管理员确认）才 `active`。active 只往这个群
  注入一行 ≤80 字的「这个群的气氛：…」，每群每天 ≤1 次，只在 03:00–07:00 低峰跑，单独
  `dailyTokenCap: 60000`。A 群不进 B 群，私聊不进群。`heuristicEnabled: false`——旧的词频聚合关掉，
  旧条目只留审计。
- **模式信号事件驱动。** `deepJudge()` 在本来就要调的那次里顺手返回 `patternSignal: strong|weak`
  （零额外请求）。强信号立即学（≤20/日）；弱信号先攒（10 条一批，或同一模式第 2 次出现就学）。
  要 **≥2 个相差 ≥30 分钟的时间窗**支持才 `active`；topic 类不注入；同环境 24 小时内去重并做语义合并。
  注入只有一行 ≤80 字，且只注入最近 7 天学到的。
- **概念变成召回。** 观察归纳成概念（≤12 条/批、120k token/日、每 10 分钟自动跑）；唤醒带图时，精确命中
  媒体才注入一行 ≤100 字的「你以前见过」（`recall.minConfidence: 0.6`）；`disputed` 的概念永不注入。
  `scripts/experience-concepts-split.mjs` 用确定性规则把实体与逐图变体拆开——零模型调用。
- **她会反省自己。** `src/experience-self-reflection.js` 把日记/房间里明确写「以后 / 下次 / 学到 / 记一句」
  的句子变成 `self_reflection` 群风候选。只是候选：号码、链接、@昵称先脱敏，没有证据不会 `active`。
- **归属修好了。** 她自己的消息不再被渲染成管理员说的：记忆卡统一用
  `SELF_SPEAKER_LABEL = '你自己'`（`src/memory-attribution.js`），桥接写入时标 `isSelf`，存量记录由
  `migrateFullArchiveSelfSpeaker` 迁移。
- **睡眠保护（wakeguard）。** 有限「睡到 X 点」期间，八类自主唤醒
  （`diary / drive / selfTime / purpose / sticker-review / proactiveCheck / narrative / kfc`）一律不叫；
  管理员消息、@、提问、图片、拍一拍照常唤醒。这修掉了「睡下十分钟又被叫」的唤醒风暴。跳过日志按
  key+原因 60 秒节流一行（见 `src/bridge.js` 的「睡眠保护」段）。

### 语言核心：开口前先看，发送前先核

- **开口前预取**（`src/language-prefetch.js`，2,669 行）。每轮回复和主动开口：一次便宜的 `deepseek-flash`
  把最近消息 + 目的 + 房间/日记 + 时间变成 2~4 条具体查询 → 本地检索（热卡 → 全量卡 → 主题页；按环境隔离：
  群只看得见本群与 public 记录，私聊沿用私聊视角）→ `deepseek-v4-pro` rerank → 拼一个 L3 块：
  `maxFacts: 5`、`maxChars: 160`，每条带日期。质量闸挡掉系统行、短碎片、当天闲话、自问句和摘要——
  质量回放里 20 块有 11 块为空（**约 55%**），这是设计：宁缺毋滥。
- **预算是分开的，而且很硬。** 生产配置 `prefetchTokenCap: 250000` / `presendTokenCap: 180000` token/日
  （随包 `config.example.json` 用更保守的 120k/60k），`prefetchTotalTimeoutMs: 8000` 到点 abort
  （生产值；随包示例默认 6000），未命中走负缓存，kill switch 60 秒内生效。关闭时拼出来的唤醒 prompt 与 2.0 **逐字节相同**
  （空块，其余一个字不改）。
- **发送前核对。** 草稿对**全局记忆**比对：跨窗口重复、是不是已经问过、有没有和记忆里的事实冲突 →
  只做**软 revise**：用通用话术改写，绝不硬 block，私聊原话绝不进群消息。问候类有跨窗口专项；一次发多条
  就逐条核对。`presendMode: live`、`presendMinConfidence: 0.85`、`presendHardTimeoutMs: 2000`
  （生产值；随包示例默认 `auto` → shadow、0.8），异源裁判（v4-pro 判 flash），
  不得不自判时记 `self_judge_fallback`。失败一律放行：超时、坏 JSON、
  没有 key、超预算 → `allow`。
- **两条链分开记账、分开测。** `scripts/test-language-prefetch.mjs`、
  `test-language-prefetch-wiring.mjs`、`test-language-prefetch-bridge-hold.mjs`、
  `test-presend-check.mjs`、`test-presend-hook.mjs`、`test-prompt-cache-order.mjs`（A/B 逐字节；
  发布包缺实现期基线快照时按 skip 处理）。

### 安静的背景活

- **每天 04:05 自动分诊候选池。** `src/pending-triage-scheduler.js` 在每日换代之后
  （`hour: 4 / minute: 5`、`maxItems: 40`、失败 3 分钟后静默重试一次）驱动
  `src/pending-rules-triage.js`，把候选分成 rule-inbox / culture / lessons / 删除 / 留她认。
  `pending-rules.add` 现在会记 env key、说话人 hash、messageId，批准之后能回溯来源。
  首跑：**16 条 → 删 14、留 2，成本 ¥0.01**。`scripts/rule-inbox-review.mjs` 是人工闸：默认只列
  pending，`--approve` 才写规则核心，写前自动备份、追加审计记录，每天最多批 3 条。
- **感知链路。** `src/media-observation.js` 把每张媒体的 `albumId ↔ messageId ↔ md5` 串起来，在 caption
  回调之后登记观察，带 ±3 条消息上下文（≤300 字、群号/QQ/@ 掩码）。后台补看 ≤60 张/小时、最多重试 2 次、
  只补最近 6 小时。Qwen3-VL-2B 结构化重看 CLI（`scripts/experience-recaption-concepts.mjs`）随包用于回填，
  500M caption 链路保留可回滚。`src/bili-fullwatch-notify.js` 把一部看完的结果带进下一次唤醒
  （每次 ≤1 部、大纲 ≤6 行、标题清洗）。环境时间线加了 host 算的状态头（在场/在聊/沉默/我上次说/异常）
  和 ≤5 行事件（事件上限 8 条）。
- **prompt 缓存顺序。** 唤醒 prompt 改成按有序块表拼装（`src/bridge.js` 的
  `composeWakePromptBlocks`）；开关关闭时输出与旧拼装逐字节相同。背后的实验结论是诚实的：
  单独重排收益≈0，真正的杠杆是把稳定块前置，块表让这件事可做。

### 方向，说清楚

「从关键词反射走向深度判定」是方向，不是已完成的替换。内部审计走了四类语义判定，盘出约 90 处仍在用
关键词/字符重叠下判断（其中 P0 约 10 处）。2.1 把测量结果和功能一起交出来，并且定下规矩：新加的、
会决定行为的判定必须基于模型，或者明确注释成启发式——但旧的并没有全部搬完。请不要把这次发布读成
「启发式全换掉了」。

### 验证

在发布包的干净副本里跑（不带 `config.json` / `state/`；先 `npm install`）：

- `test-language-prefetch` **38/38**、`test-presend-check` **28/28**、`test-presend-hook` **20/20**、
  `test-env-culture` **28 条断言**、`test-pending-rules-triage` **18 项**、`test-teaching-route` **1/1**、
  `test-self-reflection` **2/2**、`test-media-observation` **14/14**、`test-experience-recaption`
  **1/1**——全部通过；`test-language-prefetch-wiring`、`test-language-prefetch-bridge-hold` 也通过。
- 需要真实 `config.json`、真实 `state/` 副本或实现期快照的测试，会打印原因后 skip 并以 0 退出：
  `test-prompt-cache-order`（A/B 基线快照不分发）、`test-experience-media-backfill`（需要 `state/`）、
  `test-wake-guard` 第 6–7 节（1–5 节照常跑且通过）。`test-env-state` 不分发（1.5 MB 夹具按隐私口径
  排除）。需要 npm 依赖的测试要先 `npm install`。
- 发布包含 **191 个测试脚本**（2.1 新增 43 个）。`node --check` 跑完 **505** 个 `.js`/`.mjs`：0 语法错误。
- `node scripts/release-audit.mjs` 现在从**仓库根**开始扫（不再只扫 `surfcore/`），并在匹配前做
  **全角数字归一**：**624 文件，high 0 / mid 312 / low 4**。`mid` 是历史基线——插件里随包的 B站 API
  文档中的公开 ID、测试夹具 ID、示例号码，不是真人标识。同一脚本扫 2.0 树是 562 文件 /
  high 2 / mid 253 / low 4；2.0 那 2 条 high 是安装文档里的中文占位用户名（`C:\Users\<名字>`），
  现在写作 `C:\Users\you`。`mid` 多出的 59 条来自新增测试夹具（test 脚本净 +101；B站 API 文档反而
  少了 41 条），不是 2.1 代码。`--strict` 仍因 `mid` > 0 退出 1——本仓库的发布闸是「high 0 + 人工
  denylist 为 0」。

### 兼容与升级

- 版本 **2.0.0 → 2.1.0**。默认有两处变化：（1）`language.prefetch.enabled` 为 **true**——预取与发送前
  核对默认开，只软 revise、失败放行、60 秒可关；设成 `false` 就完全回到 2.0 行为（prompt 逐字节相同）。
  （2）`pendingTriage.autoEnabled` 为 **true**——04:05 之后每天自动分诊候选池：删 junk 候选、把可教的分到
  rule-inbox / culture / lessons，花少量 token（生产首跑：16 条 → 删 14、留 2，¥0.01）；设成 `false` 或
  `killSwitch: true` 可回到 2.0 行为。
- 经验核心仍**默认关闭**（`experience.enabled: false`）。开启时新的子段
  （`lessons` / `route` / `patterns` / `envCulture` / `perception.concepts.recall` / `deepJudge`）都有安全默认；
  缺哪个段就按默认走。
- 新配置段：`language.prefetch`、`pendingTriage`、`vision.autoCaption`、`presendCheck`。
  `config.example.json` 里白名单与体验环境列表为空，不含任何密钥。
- 新 state（全部本地、按需创建、一律不进包）：`state/language-prefetch-{log.jsonl,ledger.json,
  stats.json}`、`state/experience/{env-culture,concepts,patterns,rule-inbox}.jsonl`、
  `state/pending-triage*.json`、`state/self-reflection-digest.json`。
- 不需要数据迁移。旧 `state/` 照旧读；归属迁移对存量记录惰性执行。
- 新 npm 脚本：`test:concepts-live`、`test:env-culture`、`verify:env-culture`、`test:env-timeline`、
  `test:pending-triage`、`test:patterns`、`review:rule-inbox`。`test:env-state` 有意不分发：它的 A/B 夹具是
  1.5 MB 生产桥接快照，按和 2.0 经验 A/B 快照同样的隐私口径排除。

### 隐私

沿用历次发布的口径，2.1 又重新从头跑了一遍：不含角色卡、记忆卡、日记、聊天记录、群号、QQ 号、token、
API key、凭据、语音样本或运行时状态。这次额外检查了：`state/experience/**`、
`state/language-prefetch-*`、`state/pending-triage*.json`、`scripts/fixtures/{experience-ab,env-state,
deep-judge}/` 整个目录（生产快照）、实现期 `.bak-pre-*` 快照（一个 A/B 测试因此改成缺快照就 skip），
以及任何 env hash / 说话人 hash：示例统一用占位（`group:GROUP_ID`、`private:OWNER_QQ`、
`env:EXAMPLE_ENV_HASH`），随包模块只在运行时计算这类哈希。带真实事件叙述的注释做了通用化
（技术脉络留下，人名、号码、聊天原话删掉）。

### 2.0.0 以来的其他改动

- 10 个新源码模块（`env-culture`、`language-prefetch`、`presend-check` / `presend-hook` /
  `presend-budget`、`media-observation`、`pending-rules-triage`、`pending-triage-scheduler`、
  `experience-self-reflection`、`bili-fullwatch-notify`），以及 `experience-core.js` 的大幅扩展
  （2,674 → 9,950 行：经验账本、模式信号、owner 文化、概念、路由、2B caption 字段）。
- 43 个新测试脚本、9 个新功能 CLI（`rule-inbox-review`、`pending-rules-triage`、`env-culture-once`、
  `experience-concepts-once` / `-split` / `-audit`、`experience-recaption-concepts`、
  `experience-media-backfill`）。
- 同一提交内更新文档：`README.md` / `README.zh.md`（本节）、本文件及中文版、
  `docs/guides/VERSIONS.md`、插件 README 与 B站工具文档。

## 一、版本 2.0.0（2026-11-25）

**SevenCoreModel 2.0 —— 第七核：经验核心。**

> **改名说明。** 2.0 起框架叫 **SevenCoreModel**：人格、规则、记忆、情绪、因果、语言、经验。
> 下面 1.1–1.4 的段落保持发布时的原文——它们写「六核 / six coupled cores」，那是当时名字。
> 旧 tag（`v1.1.0`–`v1.4.0`）与历史链接同样原样保留。

### 第七核补上了什么

到 1.4.0，她已经有了身份、会遗忘的记忆、一份作息，和两只手（QQ / B站）。六个核心合起来只解决一件事：
**让行为随状态变化**。它们回答不了经验层面的三个问题：*我上一次那样做，到底做对了没有？这个环境里，
大家通常是怎么做事的？下次遇到类似情况，哪种做法更可能有效？*「有人回话」不等于「被接住」；
没人理，也可能只是这个群本来就安静。

2.0 补的是「经历」与「判断」之间那一层。每一条都可在 `src/experience-core.js` 及其测试里核对：

- **上下文综合判定**：每次开口或行动都会记下**前 6 条、后 8 条**消息（含发送者、时间、引用关系），
  判定层产出 `{direct, valence, type, evidence ≤2, confidence}`，7 类结果：
  `engaged / answered / corrected / mocked / dismissed / called_out / ambient`。负向优先于正向（被纠正
  一次，比被接三次更有信息量）；「？」「嗯」「哈哈」等歧义信号一律算中性；空窗口只有在环境近一小时
  真的活跃时（活跃度基线，默认 ≥5）才算「被无视」——冷群、深夜、刚重启都不算。窗口 45 分钟封口。
- **观察学习**：群里的互动会被抽成结构化观察样本，**每天上限 30 条**（跨会话共享、跨天重置），每条
  压成 **≤120 字**摘要——不存全文、不存媒体、不存别人的反应原话（只存反应次数）。私聊环境只采主人
  给出的偏好表达；外部（视频/搜索/文档）观察低权重且标 `untrusted`。
- **环境文化**：同一环境出现同一种模式要 **≥3 个不同的人、≥5 次、跨 ≥2 天** 才归纳成「环境文化」
  （语言 / 话题 / 态度 / 仪式 / 称呼五个维度）。只存环境级聚合与模板描述，不引任何个人原话；每周刷新，
  掉出阈值按置信度衰减（×0.7，不删除，留审计）；反向文化也记。
- **程序技能**：一次成功或失败的动作链可记成可复用参考：名称、目标、前置 ≤10、步骤 ≤20、成功率、
  证据引用 ≤50。**技能只作参考，绝不直接执行**；将来接上身体，物理动作仍由身份层按能力分级门控。
- **身体化就绪的数据契约**：不写死聊天概念——环境 =
  `{key, platform, visibility, place, people[], objects[], bodyState, selfNames[], topicTags[]}`，
  动作 = `speak / act / move / interact / acquire / pay`，结果 = 目标是否达成 + 反馈 + 代价。测试里用
  同一套记录结构同时表达「在群里接一句话」和「去菜市场买菜」。
- **独立、可拔插、可审计**：独立模块（2,674 行，只 import `node:fs` / `node:path`，不 import 任何业务
  核心），桥接只在三个点接线：开口时采集、入站时结算、唤醒时注入。**默认关闭**
  （`experience.enabled: false`）：关闭时零读盘、零写盘、零注入，唤醒 prompt **逐字节不变**
  （A/B 实测 10 条 prompt = 2 会话 × 5 种唤醒原因）；初始化失败按关闭处理。开启默认 `shadow`——
  只写 `preview.jsonl`（「如果上线会注入什么、每条判定依据哪句话」），切 `live` 由人决定。支持环境白名单、
  按环境与全局 kill switch。
- **注入卫生**：≤300 字、每环境每 6 小时最多 1 次，三路拼装（情境结果 / 相关 skill / 环境 culture）；
  块内绝不回显任何人的原话；出现祈使句（应该/必须/不要/记住…）直接丢弃；不写事实、不改人格、不动规则。
- **诚实边界（P0）**：判定是**确定性启发式——不调模型、不发网络请求、零 token 成本**，所以可审计、
  可复现；拿不准的标 `pending_deep`。更深的模型归纳层（`tier1`）接口已预留、默认关闭；`lessons.jsonl`
  在 P0 是空占位。

验证：`node scripts/test-experience-core.mjs`（24 项）、`node scripts/test-experience-ab.mjs`（5 项 A/B；
**发布包里缺少实现期基线快照时会 skip**——那份 1.6 MB 旧桥快照按隐私口径不分发）、
`node scripts/verify-experience-prod.mjs`（在临时目录里用真实数据副本跑生产态自验，不碰生产 state）。

### 1.4.0 以来的其他更新

- **底层感知层（不是工具调用）**：图片到达即由本地 SmolVLM2-500M 描述；入站语音由本地 whisper.cpp
  转写。唤醒 prompt 里自带【你看到的画面】【你听到的语音】，再加一行时间流逝感和一次性的「刚才没发出去」
  提醒。看、听、时间、痛觉成了底层输入，而不是她需要主动调用的工具。
- **记忆带图**：记忆记录可携带媒体指针（kind / 相册 id / messageId / mediaIndex），检索时返回指针与
  相册里的真实文件；纯图记录有独立的有界配额、不再被当「信息量低」淘汰；文本相同但图不同的记录不再
  合并成一条。
- **因果核 v2**：修三个计分 bug——一条入站消息给多个 pending 同时记功、预测对账计时起点错、没开口也进
  回应率分母；`CAUSAL_VERSION` 1 → 2，v1 计数归档，附迁移脚本。
- **语言层**：惊叹反应系统（密度上限 15%、成簇才压、24 小时降频、每个反应词带「发了有没有人接」账本）、
  句尾半括号统计，以及「一次性注入被 dry 预览消费掉」的根因修复。
- **现实情报**：天气、空气质量、日出日落、ISS、地震、历史上的今天、NASA APOD 七类免费数据源，每 4 小时
  最多注入一次，可整体关闭。（新增依赖 `lunar-javascript`，用于农历行。）
- **五个自查工具**：看图、看视频画面（先 `bili_watch` 抽帧）、翻自己的相册、自己安静 5–180 分钟、
  查自己的规矩与久未使用的条目。
- **B站工具链与审计**：凭据缺失不再甩 ENOENT 堆栈，改成可行动提示；每日静默失效体检、注入总量审计、
  桥接 VM 夹具自动 import 绑定。
- **插件记忆媒体接线**：合并 / 多选「初次相遇」透传真实记忆卡配置，满卡时不再一次误裁几千条无关记录。

### 兼容性与升级

- 版本 **1.4.0 → 2.0.0**。主版本跳跃的理由是框架改名与新增核心；**默认行为不变**——经验核心默认关闭，
  开启默认 shadow。
- 旧配置直接可用：缺 `experience` 段即视为关闭；旧版 `experience.groups` 会自动映射成新的环境 key
  （`group:<id>`）。
- 仓库更名为 `dsh-sevenCoreModel`；旧链接自动跳转，安装路径示例同步更新。旧安装无需迁移数据。

### 隐私

口径与历次一致，本包重新做了一轮：不含任何真实人格、记忆卡、日记、群聊记录、群号、QQ 号、token、
API key、凭据、语音样本或运行态数据。本次新增检查：`state/experience/**`（经验核心 state，含上下文窗口
与观察样本）与 `scripts/fixtures/experience-ab/bridge-before.js`（1.6 MB 实现期快照）**明确不随包分发**，
A/B 脚本在缺快照时 skip；`config.example.json` 里 `experience.enabled: false`、`mode: "shadow"`、
`envs: []`。复核方法：在 `surfcore/` 下跑 `node scripts/release-audit.mjs`（high 0；历史 mid 基线来自测试
夹具与 B站 oid 等公开 ID），再加 `docs/PRIVACY.md` 里的人工 denylist。

## 零、版本 1.4.0（2026-11-18）

**yourDaughter 1.4.0：说话之前，她先检查一遍。**

### 说话之前先过一遍

`sendMessagesV2` 现在把每条群聊消息在出桥之前交给本地 `fishtalk` 检查。工具是外部的、**不打包**：
一个只读、零依赖的 Node CLI（`npm i -g github:Nozzi2455/fishtalk`），只回答四个问题——是不是鱼八股
原句（「这条我认」「我记下了」）、有没有 AI 腔（「不是 A 而是 B」「本质上」）、跟她以前说过的话重合
是不是 ≥60%、有没有照抄语料（连续 6–10 个字）。硬拦直接抛错让她重写，软提示只进日志。

三个细节让它能挂在每一次发送上：

- **只查 `group:` 会话。** 私聊是两个人说话，不拦——和旧的压句/复读闸门口径一致。
- **同一句 60 秒豁免。** 被拦过的「会话 + 文本」记一笔，一分钟内第二次尝试直接放行。改两遍还不过就
  发出去——误判最多拖一句，不会让她说不出话。
- **可执行文件启动时解析一次。** 配置覆盖（`socialV2.fishtalk.command`）→ 运行中 `node` 所在目录 →
  `/opt/homebrew/bin` → `/usr/local/bin` → `~/.npm-global/bin` → `/usr/bin` → `which`/`where`；
  全都找不到就返回 `skip`，行为不变。检查是 await 的，但发送链先同步占位，所以异步检查绝不会让后面的
  表情/语音插到前面的文字之前。

### 被拦统计变成一句语言提示

`state/fishtalk-stats.json` 记总数、被拦数、按毛病分类的计数，以及最近 200 条被拦原句。
`fishtalkStatsLine()` 每天最多把其中一句交给语言模块：7 天内累计 ≥3 次，就告诉她最近 Top 3 毛病
**和具体怎么改**（「说人话」「用自己的话说」）——是风格提示，不写进记忆卡。

### 语音回合不串到 QQ

语音台开口前打一个 `voice-active` 标记（60 秒）。标记生效期间：

- 所有 QQ 发送入口直接拒绝并给可读错误（文字、语音、以及操作端接口）；
- 带标记开始的那一轮会被标记，结束时不会落进 QQ 的「无行动」兜底，回复也不会被回放到 QQ；
- `GET /api/socialV2/voice-context` 把和 QQ prompt 同一份语言模块、因果句、情绪快照交给语音链路，
  另有 `GET /api/socialV2/session-id` 供复用会话。

语音还加了对话级情绪锁：同一会话 15 分钟内不切情绪；≤12 字的短句不挂「开心」（短句被情绪标签放大
后显得夸张，前后两句会跳语气）。语音消息也补上了 `time` 字段，不再显示成 08:00:00。

### 记忆检索分两级

原来要先命中「记得/以前/上次/你说过」这类关键词才会检索。现在每轮都查：先查热卡，命中不足 4 条时
再翻全量档案并合并。全量档案只读一次、按 mtime 缓存。关键词门槛从「≥3 字」降到「≥2 字」——中文关键词
大多是两个字，旧规则等于永远匹配不上。没有命中就注入空，所以常见情况下零成本。

### 其他小修

- 念想 TTL 统一：能动手的 7 天、其余 3 天（原 14 / 7）；房间目标 30 天 → 7 天（两周前的目标反复冒出来）。
- `speakerLine()`（「音箱连着，你可以直接说」这个选择）只在私聊出现。
- 图片描述可以用图片前后最近 10 条消息当标签（发图前后的评论往往就是最好的说明），图后评论不再被截掉。
- 规则衰减不再按字符重合自动降级，候选写进 `state/rules-decay-candidates.json` 等人判断。
- 「你推荐过的 B 站」不再每轮常驻注入（改成印象）；「今天改过名字」的过时模板删掉；「你们已经说过、
  办过的事」从 8 条收到 4 条。
- 批量教学的 `isOwner: true` 补回一句回滚注释，免得下一个人把故意为 true 的标志「修」掉。

### 底层

109 个文件，**+1,259 / −526**。1.4.0 本体是 `bridge.js` 一刀，加上配套改动（`memory-card.js` 的分区预算、`nightly-audit.mjs` 的
文档路径过滤、`config.example.json` 新增 `fishtalk` 段）；diff 里其余部分都是下面这轮重新剥离。
fishtalk 那部分经过四轮 review（硬编码路径、顺序、回归）的 P0 修复，都在这刀里。

### 下一步

让检查器多学一点她自己的说法，而不是更多通用 AI 腔规则；把还在影子里的机制（静息重放、交接块、
口径冲突台账）接进主路径。

### 1.4.0 的隐私剥离

这一版再次剥离了全部个人标识：角色名与昵称、QQ 号、群号、内网主机，以及上游新增的私人助手通道，
都不在这刀里。这一轮的剥离比 1.3.0 更严——审计脚本 `release-audit.mjs` 只看路径、凭据和数字 id，
中文标识另用一次全仓 grep 兜底，要求零命中。`scripts/release-audit.mjs` 报告 **0 条高危命中**。
核验方法见下文。

---

## 零·零、版本 1.3.0（2026-11-13）

**yourDaughter 1.3.0：她记得那句话是谁说的，也知道什么时候不该开口。**

### 记忆开始分得清「谁的记忆」

新的来源标注层会在群来源记录进入私聊上下文之前，给它打上群号与说话人；说话人查不到的记录直接不注入。`/api/memory/recall` 的返回带上 speaker，prompt 头部也写明这条规矩：群里的话是群友说的，不等于管理员说的。1.2.0 里那句话递到她面前时，没有主人。

### 连续性，不是噪音

每个会话的第一轮带一条 48 小时内的真实事件：一行、不超过 120 字、每天一次、30 分钟过期。旁边还有静息重放（7 天以上的旧记忆，安静 20 分钟后才出现，每天最多两次），以及只收结论、决定、坑、偏好、约定的写回质量门。日记整理不再把昨天的事记成今天。

### 情绪有了软上限

`patience` 曾连续 408 个采样钉在 0.85：每小时 +0.60 的恢复，对上每次被要求只 −0.015，外面还扣着硬上限。现在她被要求之后往 0.72 漂，安静两小时后往 0.80 漂，0.85 只是会按 0.4/小时漏掉的盖子。实测第一个下午从 0.822 走到 0.806。模型作为纯函数模块发布，附离线重放。

### 声音知道什么时候不该响

本地 TTS 客户端：内容寻址缓存、缓存版本号、风格也进缓存键（以前一次「normal」会重播缓存里的「happy」）；失败返回可读错误，她改回打字。上层是语音机会模型：深夜、低电量、短回复压低概率；一天最多两条；群聊里还得房间真的轻松（mood 0.65、social 0.6、上一句不超过 12 字）。

### 规则和语言得先挣到位置

owner 教学要先过闸：进核心、进候选池，还是丢弃。规则核心在四批 dry-run 里从 7,062 压到 6,694 字，预算 7,200。黑话从静态 top-18 改成「最近消息里出现过才带」（在用 6 条、理解 3 条、总长 1,200 字）；半括号自检在句尾「（」超过 60% 时提醒一句，一个字都不改。

### 边界守得住

私聊念想不再进群 prompt（抽样 44 条群 prompt，32 条带着）；反思按来源过滤；私聊令牌往群里发会得到 403 和一条审计，除非显式带 crossKey；群级静音只拦群出站，私聊照常；表情包和照片在唤醒前分开；8.79 MB 的图先压到 598 KB 再见模型。可选、不打包：房间「让她看看」——把 3D 场景的 2 MB PNG 作为私聊图像上下文递给她。

底层：**134 个文件、29 个新模块、40 个新测试**；一套读真实投递 prompt 的注入审计；一份传输能力盘点，配一条不依赖 QQ 的告警通道。

### 下一步

把还在影子里的几块接上生产——静息重放、交接块、口径冲突台账——并把传输退路收尾，让引擎在失去 QQ 桥接之后还能活着。

### 1.3.0 的隐私剥离

这一版再次剥离了人格卡、个人记忆与全部个人标识；`scripts/release-audit.mjs` 报告 **0 条高危命中**。核验方法见下文。

---

## 零·一、版本 1.2.0（2026-11-08）

在 1.1.0 之后四天，从同一套部署上再切一刀。这一版的主角是**记忆核心**：一张卡、两个视图，
以及「写事件、不写统计」的每日整理。64 个文件，**+5,571 / −534**，`src/` 下新增七个模块。
下面一至六节的清理原则一条没变。

### 0.1 记忆：一张卡，两个视图

- **按会话分视图**：卡片经 `injectView`（`group` / `private`）渲染，记录带 `originKind`，
  `canEnterGroupView()` 把私聊来源的行挡在群视图外；私聊视图仍然全都看得到，群视图另外滤掉统计句。
- **主题目录也分视图**：私聊读 `memory/topics/_index.md`，群聊读 `_index-group.md`，
  群索引只列「群里有样本」的主题。
- **为什么**：她以前会在群里复述私聊摘要（比如「还在等 11/16」），而群里根本没人提过。

### 0.2 记忆：两处摄入漏洞

- **`inboxSeen` 比读取窗口小**：维护器每轮读最后 4,000 行 inbox，但只留 3,000 个已见键，
  窗口边缘约 950 行每轮都被当成新消息重摄。改为 `INBOX_SEEN_KEEP = 5000`。
- **2,000 条硬帽和 `config.maxRecords` 打架**：现在它只当「防超大文件」的最后一道闸
  （`NORMALIZE_RECORDS_SAFETY_CAP = 20000`），真正的上限交给 config。
- **归档去重**：`scripts/memory-dedupe-archive.mjs`，流式两遍扫描，同 id 只留字段最全的一条。
  实测把 139,936 行压成 5,497 个唯一 id（116 MB → 约 4.5 MB）。

### 0.3 记忆：digest v2，写事件不写统计

- 新模块 `src/memory-digest.js`（`DIGEST_VERSION = 2`，纯函数）。
- 旧整理写的是「聊到…；一共 58 句，你自己说了 76 句」——没信息量却占注入预算，还被永久 pin 住。
  现在每条笔记只记一件具体的事（谁说了什么，原话 ≤30 字 / 一个约定 / 情绪浓度高的瞬间 / 她做过的动作），
  带 `originKind` + `conversationKey`，**不 pin**，importance 60，每会话最多 2–3 条、每天最多 5 条；
  当天没事件就不写。
- 单测：`scripts/test-memory-digest.mjs`。

### 0.4 记忆：主题地图

- 新模块 `src/memory-topics.js`：`memory/topics/<主题>.md` + 索引，重建时把**现有主题页**的事实
  也合并进来，热卡被淘汰不会连带丢历史；新事实与旧行冲突时把旧行标 `superseded`，
  状态型主题（如头像）只留最新一条。
- 预置主题表是**示例**，换自己角色的话题请改 `CORE_TOPICS`。
- 单测：`scripts/test-memory-topics-view.mjs`。

### 0.5 学习与规则

- 新模块 `src/pending-rules.js`：私聊 / @她 / 带「你」的教学直接进规则核心；群里旁听来的进
  **候选池**，由她在日记里自己决定认不认。文本判别实测约 9/17，继续加正则只会更歪；
  而未经筛选的规则一天就能把规则文件顶过 6,000 字符预算。

### 0.6 说话

- 新模块 `src/voice-trim.js`：消息被压长度、或「事实 + 评论」被缝成一句时，提示要求压完还能独立看懂，
  不许留「这价」「这个」这类悬空指代；给两种安全改法 + 自检。`scripts/test-voice-trim.mjs` 锁住文案。

### 0.7 网页与媒体

- 新模块：`src/html-text.js`（HTML → 可读正文和表格，给 `web_fetch` 用）、
  `src/image-extract.js`（从搜索结果和页面里取图片直链，只读、不下载）、
  `src/screenshot.js`（headless Chrome + DevTools，先 navigate、等加载、再截图；
  `--screenshot` 会等广告和统计脚本，能卡一分钟）。
- `plugins/surfcore` 补上对应工具接线；`scripts/test-memory-notify-endpoint.mjs` 锁住记忆容量通知契约。

### 0.8 升级注意

- 没有破坏性配置变更：新键都可选，不填就是 1.1.0 的行为。
- 首次启动会做一次记忆卡维护迁移（留迁移标记 + 旧卡备份）。
- 如果卡是这版之前的、归档又很大，建议手动跑一次 `node scripts/memory-dedupe-archive.mjs`（默认 dry-run）。

### 0.9 这一轮的剥离

方法与之前一致：从线上部署复制，在副本上剥离，运行中的实例一个字节没动。这轮新抓到的泄漏：
三个群号和主人 QQ 写死在 prompt 代码里、测试夹具里的真实 Windows 用户名、两个脚本里的
SnowLuma token 与搜索 key、两个模块里 `/Users/<name>` 的默认值、注释与夹具里的角色名和兴趣词。
prompt 里的角色名现在读当前角色，兴趣词表读 `socialV2.interests`。

**当前审计结果：high 0 / mid 255 / low 3**，mid 仍然全是测试夹具和示例编号。

这轮没打包（只对某台机器有意义的运维脚本）：`assistant-screen.mjs`、`injection-audit.mjs`、
`memory-audit.mjs`、`memory-cleanup-dryrun.mjs`、`memory-crossview-*.mjs`、`memory-status-proto.mjs`、
`memory-topics-proto.mjs`、`night-selfcheck.sh`、`rollback-billion-context.sh`、`rules-audit.mjs`、
`rules-impression.mjs`（及计划 JSON）、`token-baseline.mjs`、`public/console-v2-draft.html`。

---

## 一、内容来源

来自一台真实运行了五天的人格智能体部署（macOS，单机）。原始目录包括：

- 引擎（`SurfCore`）：桥接、六个核心、DSH 插件、控制台、脚本、文档；
- 角色（`roles/`）：两份人格卡（性格核心 + 规则核心）；
- 角色包（`~/.dsh/surfcore/characters/`）：记忆卡、日记、B 站账本、快照；
- 运行状态（`state/`）：情绪、因果、会话、日志；
- 外围：语音实验室、3D 房间、监控台 App、桌宠。

**处理方式：先整包复制到一个新目录，再在副本上剥离；原目录一个字节都没动。**

---

## 二、删掉了什么，为什么

| 类别 | 具体 | 原因 |
| --- | --- | --- |
| 全部真实数据 | `state/`、`characters/`、日记、记忆卡、会话快照、聊天记录 | 他人隐私 + 你的隐私 |
| 全部标识 | QQ 号、群号、群名、群友昵称、B站 mid、本机用户名、内网 IP、主机名 | 直接指向具体的人 |
| 全部凭据 | SnowLuma token、控制台 token、搜索 API key、cookie | 拿到就能冒用 |
| 人格卡 | `roles/*.md`（除通用示例） | 属于某一个具体角色，不是你的 |
| 规则卡里的经历 | 「主人教过的」整段历史条目 | 记录的是某个人的相处细节 |
| 开发史文档 | HANDOFF / PITFALLS / ROADMAP / RISK_REGISTER / cases / CHANGELOG | 记录某台机器的具体事故，对新部署无价值且可能带出信息 |
| UI 截图 | 24 张控制台截图 | 截图里有真实 QQ 号、群名、头像 |
| 备份文件 | `*.bak`、`config.json.bak*`（80+ 个） | 历史配置里全是真实值 |
| 不可分发资产 | 语音包、克隆音色、3D 模型（`.pmx`）、ComfyUI/SDXL 模型 | 版权/许可，见 `docs/THIRD-PARTY.md` |
| 依赖与构建产物 | `node_modules/`、`dist/` | 用户自己 `npm install` |

---

## 三、改写了什么

| 文件 | 改了什么 |
| --- | --- |
| `roles/_TEMPLATE.md`、`_TEMPLATE.规则.md` | 全新写的空白模板（原来那两份是某个具体角色的） |
| `scripts/init-character.mjs` | 新增：从模板生成角色、写 `current-role.json` |
| `scripts/release-audit.mjs` | 新增：发布前隐私自检 |
| `scripts/bridge-supervisor.sh` 等 4 个 shell 脚本 | 去掉硬编码的 `/Users/<name>` 与 Homebrew 绝对路径，改成从脚本位置推导 |
| `src/bridge.js` | 写死的角色名 → 读 `roles/` 当前角色；身份守卫的可疑名单 → 读 `config.json`；兴趣词表 → 读 `config.json`；写死的机器人 QQ → 读配置 |
| `src/learn-ledger.js` | 去掉写死的称呼前缀 |
| `config.example.json` | 增加 `socialV2.interests` / `identityGuard`，清空全部真实号码 |
| `public/*.html` | 控制台标题去掉角色名 |
| 文档 | 重写根 README / INSTALL / AGENTS / CHARACTER / PRIVACY / SECURITY / TROUBLESHOOTING / OPTIONAL / THIRD-PARTY |

---

## 四、怎么复核

```bash
cd surfcore
node scripts/release-audit.mjs
```

它会扫：本机路径、QQ 号形态、API key、Bearer、长十六进制、内网 IP、MAC、邮箱。
**当前结果：扫描 657 个文件，high 0 / mid 320 / low 4**，其中 mid 全部是测试夹具与 B站 API 文档里的示例数字
（`192.168.x`、`1000000xx`、`13800138000` 之类），不是真人标识；2.1 之后新增的 8 条见 2.2 验证节。

mid 里剩下这些是**故意保留**的：

- `scripts/test-*.mjs` 里的假 QQ / 假路径 / 假 key（有 `release-audit: allow` 标注）；
- `plugins/surfcore/tools/docs/*.md` 里 B站 开放平台的示例 `oid`；
- `docs/` 里的 `123456789`、`1000000001` 这类占位符。

---

## 五、这个包仍然**不能**保证的事

- 正则抓不到「用自然语言写进去的隐私」。删文档时是按「这段是不是只对某台机器有意义」人工判断的，
  判断可能漏。**再分发前请自己通读一遍 `docs/` 与 `roles/`。**
- 插件内部还有大量注释提到具体日期的调参记录（例如「2026-10-29 主人定」）。这些是设计理由，
  不指向具体的人，保留是为了让后来改代码的人知道「为什么这么写」。
- 代码里有若干 `console.log` 会打印会话 key（`private:<QQ>`）。这是运行日志，属于**你的**机器，
  不要把它贴到公开 issue 里。

---

## 六、给再分发者的三条建议

1. 改完先跑 `node scripts/release-audit.mjs --strict`，`high` 不为 0 别发；
2. 不要把自己的 `roles/*.md`、`config.json`、`state/` 提交进仓库（`.gitignore` 已经写好）；
3. 如果加了语音/模型/3D 资产，先确认许可，再确认体积——这两个是最容易让仓库变成「别人克隆不动」的原因。
