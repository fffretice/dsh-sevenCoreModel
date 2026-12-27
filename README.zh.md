> English version: [README.md](./README.md)

# yourDaughter · SevenCoreModel

> 一个可以直接跑的「住在 QQ 群里的人格智能体」底座。
> 人格、规则、记忆、情绪、因果、语言、经验七个核心，加上一整套自主性机制——
> （叙事是从记忆与因果里长出来的子系统，不单独占核心位）
> 把它接上你自己的 DSH，填上你自己写的性格卡，你就有自己的女儿了。

这不是一个聊天机器人框架。它给模型的是**身份、会遗忘的记忆、一份作息、两个平台的手**，
以及一套让行为随状态变化的耦合机制；不是「把大模型接进 QQ」。

当前版本：**2.3.0**。

## 2.3.0 — 记住那句「除非」

如果一个角色只记住前半句，记性越好，越容易在最糟的时候说错话。2.3 把注意力放在一句话的后半截：条件还在吗？当时是谁说的？那条经验，今天还算数吗？

- **记住那个「除非」。** 新教给角色的长用法，在容量内整条保存；私聊里放不下完整说明时，提示回看。旧记录缺了后半句，也会标出不确定性。
- **先听懂梗，再决定要不要接。** 在同一个群里又遇到新词时，查过正文、有依据的候选解释可以帮角色理解眼前这句话。还没确认用法，先别抢着说。
- **给旧经验一次改口的机会。** 群里紧跟着有人说话，可能只是在聊另一件事；判断谁在接话时会核对引用。经验唯一的依据被撤回后，过去的通过记录也不能单独让它继续生效。

自己试试：在私聊里教角色一条带例外的用法，过几轮，分别给出普通场景和例外场景。实际回答由你选择的模型和角色设定决定。


> 升级提示：当前配置下群聊思考可参考更广来源的记忆，不保证私聊和群聊在模型输入层隔离；启用前请核查自己的记忆权限。

## 2.2.2 维护版 — inbox 会话键、04:00 换代清理、全量归档去重、配置漂移

一次维护版：收掉跑几天之后才会冒出来的边角问题，没有新功能；2.2.0 / 2.2.1 的说明保持原样。

- **inbox 去重键带上会话。** 记忆 inbox 的去重 hash 原来是 `date|senderId|text|mediaKey`，同一个人同一天
  在两个群（或私聊+群）说同一句话会被当重复吞掉。现在 key 含会话/群 id，`findDuplicate` 也按会话比较；
  旧 key 仍可回退匹配（旧 inbox 既不会被重复吞、也不会重复写），同会话内仍去重。
  （`src/memory-card.js`；`test-memory-card` 46/46。）
- **04:00 换代把旧会话清干净。** `rotateSessionContext` 现在对齐 `retireSession`：退订旧会话事件
  （`api.events.forget`）、解除挂起唤醒租约、清掉按 key 记的缓存/发送失败/活跃等待/限流时间戳与旧模型/
  工具账本，并取消该 key 的待投递队列——同时保留唤醒配置、记忆与 agentToken（换代不是退役）。04:00 时
  正忙的会话不再「当天永久跳过」：先换空闲会话，忙的记进 `state/session-rotate.json` 的 `pending`，
  之后每 5 分钟心跳重试直到清空；真正换模式/owner 仍照常退役。（`src/bridge.js`。）
- **全量归档重复行不再复发。** `memory-full-dedupe.mjs` 是默认 dry-run 的全量归档去重工具（精确分类同 id
  多行、`evictedAt` 双胞胎、两次 `archivedAt`、完全同行与内容冲突；`--apply --yes` 先备份、写 manifest、
  可 `--rollback`；文件在备份后被追加/改写会拒绝覆盖）。参考归档一次去重 19,129 行 → 18,271 行、0 重复；
  桥接侧对带 `fullArchivedAt` 的 victim 不再重复追加 `evictedAt`（日志 60 秒节流，未归档的仍照常追加）。
  （`scripts/memory-full-dedupe.mjs`、`src/bridge.js`；`test-memory-full-dedupe` 3/3、`test-issue-regressions`。）
- **配置漂移与日志轮转。** `config.example.json` 补齐为键完整模板（参考树 1,019 行；本包保留公开默认后
  1,016 行）；`scripts/config-drift.mjs` 只读对比 live `config.json` 与模板，报告缺失/多余/变更键与敏感值
  泄漏，凭据只显示掩码、退出码恒 0（可 `--json`）。**以 `config.json` 为准，example 只是模板**，不要把模板
  覆盖回 live。`shadow-runner.sh` 与 `recent-events.mjs` 的追加日志超过 5 MB 自动轮转（保留 1 份备份），
  长期运行不再堆出 10 MB+ 日志。（`scripts/config-drift.mjs`、`scripts/test-config-drift.mjs` 7/7、
  `scripts/test-log-rotation.mjs` 5/5。）
- **内容审计同时看群版卡。** `content-audit.mjs` 现在同时读群版与私聊版 prompt：section 数、回顾条数/
  占比、空行、群版是否混入私聊回顾；阈值只报真问题（正常的 8 条回顾 / 8 板块不误报），`summaryLine` 保持
  兼容。参考部署实跑仍是 1 条既有经验短印象、无新增误报。`injection-audit.mjs` 不再把已知的 8 条回顾裁剪
  误报成静默截断（按裁后卡比对），人格卡候选与桥接同一份列表。
- **文档对账。** `DATA-AND-CONFIG.md`（模板行/键数、`role.maxInjectChars` 7200、工具开关数、config-drift
  用法）、`MEMORY_CARD.md`（`autoCompact` 仅 `maxChars > 0` 生效；`maxChars = 0` 只告警）、
  `MODULE-BRIDGE.md`、`MODULE-CORE-A.md`、`UI-AND-CONSOLE.md`、`ARCHITECTURE.md`、`BOUNDARIES.md`、
  `AGENT-TOOLS-AND-PRESETS.md`（68 个 `qq_*` 工具、5 个 web-search 工具）、`SECURITY_BASELINE.md`、
  `docs/README.md` 与旧 guides 补上带日期的历史/快照说明与最新数字；死链删除或改代码路径。`surfcore/docs`
  内部断链从 45（2.1 树）降到 25，无新增断链。

升级：**2.2.1 → 2.2.2**（直接替换，无需配置或数据迁移）。`config.example.json` 新增了键；想对照自己的
live 配置可跑 `node scripts/config-drift.mjs`。完整说明：[docs/RELEASE-NOTES.zh.md](docs/RELEASE-NOTES.zh.md)。

## 2.2.1 热修 — 群主题目录按视图、preset 空窗不误退役

给 2.2.0 的一个短补丁：把 2.2.0 说明里已经承诺、或发布后才暴露的三处边界做实。

- **群主题目录也有视图了。** `GET /api/socialV2/memory-topics` 与 `listTopics()` 按会话取视图：群会话
  只列有 `group`/`public` 事实的主题，`facts`/`latest` 也只统计群事实——仅私聊主题的名称、条数、日期
  都不暴露（规则档案页按 `_index-group.md` 同口径保留）。私聊视图保持原样；热卡读不到时群视角
  fail-closed 返回 `[]`。参考部署群目录 14 个主题、私聊 18 个。（`src/memory-topics.js`、`src/bridge.js`；
  `test-memory-topics-view`、`test-issue-regressions`。）
- **preset 清单空窗不再误退役会话。** DSH 的 preset 清单瞬时为空（启动瞬间、`agentPresets.list` 失败）时，
  `sessionPolicy()` 的 preset 列不可靠；现在会复用已有会话、不轮换 agentToken，并打 `[preset空窗]` 日志。
  真正换模式或换 owner 仍照常退役；清单恢复后重新按真实 preset 校验。（`src/bridge.js`；
  `test-issue-regressions`。）
- **同一句纠正只注入一次。** 同一条身份纠正同时命中 evidence 块与「先看一眼」块时，`buildWakePromptV2`
  只算一次并透传：同 key、同一句（约 60 字）只出现一次，不再重复。（`src/bridge.js`。）
- **测试时钟夹具修复。** 桥接测试夹具默认关掉 wall-clock 夜间静默（01:00–07:00），与 token guard 同处理；
  真要测夜间静默的用例显式覆盖，`test-issue-regressions` 与 history/answer/reply-check 套件在凌晨 1 点
  之后跑不再假红。（`scripts/audit-bridge-harness.mjs`。）

无需配置或数据迁移。升级：**2.2.0 → 2.2.1**（直接替换即可）。完整说明：
[docs/RELEASE-NOTES.zh.md](docs/RELEASE-NOTES.zh.md)。

[安装](INSTALL.zh.md) · [角色卡怎么写](docs/CHARACTER.zh.md) · [自动化与子智能体](docs/AUTOMATION.zh.md) · [Windows 指南](docs/INSTALL-Windows.zh.md) · [macOS 指南](docs/INSTALL-macOS.zh.md)

## 2.2 新增 — 同一个人，不同的房间

**2.2 是一次「边界」更新。** 她还是同一个人、过着同一份日子，但她**能看到什么**、**能说什么**，开始
取决于她此刻在哪个房间。同一轮也修掉了几个「系统在骗自己」的安静处：预览会吃掉一次性提醒、群会话
拿到私聊记忆卡、算了却没进提示块的初始提示词，以及一张图把 MCP 工具响应顶过 DSH 10 MiB 上限。
下面每一条都能在点名的文件和它的测试里核对。

- **房间决定记忆。** `qq_get_prompt`、角色提示与 `memory-card-prompt-qq*.md` 都按会话 key 取视图：群读
  群版卡、私聊读私聊卡；群版文件缺失时宁可空着，**绝不回退读私聊卡**。`GET /api/socialV2/memory-topic`
  支持 `view=group|private`：群视角过滤私聊事实与私聊回顾，只有私聊事实的主题对群返回 404。
  `rebuildTopics()` 跳过回顾笔记——每日回顾不再变成主题页里的「事实」（参考部署里曾累积 137 条回顾笔记，
  其中 24 条私聊回顾混进了群主题页）。见 `src/memory-topics.js`、`src/bridge.js`、`test-issue-regressions`、
  `test-memory-topics-view`。
- **私聊回顾配额归她自己。** 私聊视图在切片前先排除群来源回顾、丢掉 `null`/空行：参考卡从「2 条私聊回顾
  / 19 行空位」变成「8 条私聊回顾 / 8 个板块」。回顾注入上限从 20 降到 8（渲染器与桥接读入
  `trimRecapForPrompt(8)` 同口径），插件写回的 17 条回顾再也不会把 3,100 字的卡灌满。
- **备份不再雪崩。** 插件只在每日衰减真的到期时才留每日备份（`isDailyBackupDue` → `needsDailyDecay`），
  不再看日历日期。旧规则在 00:00～04:00 每 10 分钟备份一次（参考机器一夜 25 份、约 188 MB）；现在一夜
  只在 04:07 留 1 份。
- **一份提示，只构建一次。** reserved-2 唤醒不再先 dry 构建一份再丢掉；`deliverPromptNow` 只构建唯一
  一份交付 prompt，而被旧 dry 构建吃掉的一次性块——观察、`先看一眼`、感叹提示、收尾反思、教学回看、
  不熟话题提示——全部补了 `dry` 守卫，`/wake-prompt?dry=1` 预览不再推进冷却、不再消费真投递要用的提醒。
  `initialPromptLine` 现在真的进了 `wakePromptBlocks`（L3，仅 bootstrap）；重启 save/load 补回曾丢的
  4 个字段（收尾反思、教学回看、等他回话、focus 人物）。`test-issue-regressions`（9 项 PASS）断言
  dry 不消费、且一次真实投递包含全部 6 个块。
- **提示更短，也更诚实。** 两处重复的「最近自己做过的事」清单缩成一句去处提示；回顾上限 20→8；人格卡
  已含 `三·七` 与 `十五` 时，约 500 字的旧底色块不再重复注入（也不再从归档角色包拉回过时的 `三·八`）。
  参考部署团队整改后 dry prompt 为群 24,588 / 私聊 25,450，仍略高于 24K 告警线——剩下的是规则、人格、
  群规和表情策略，不是重复块。
- **她说过的话，可以撤回。** 所有发送路径登记 OneBot 返回的 `message_id`（文字/图片/表情/语音；最近
  500 条、正文截 40 字）。`POST /api/socialV2/recall-message` 与 MCP 工具 `qq_recall_message` 只撤她自己
  刚发的、按 id、用所属会话的令牌、默认 120 秒窗口（`socialV2.recall.windowMs`）；`delete_msg` 成功才
  记 `recalledAt`，失败原样返回。`test-recall-message` 覆盖登记、跨会话拒绝、时间窗、OneBot 失败与 MCP 注册。
- **记忆变成可搜、可研究。** 本地 SQLite 历史索引把 DSH 会话日志、记忆卡、inbox、经验、日记、房间笔记与
  教学行收进 FTS5（bigram 查询；增量构建；只索引她的 agent cwd；重建有备份/回滚）。新 MCP 工具
  `memory_db_quickSearch`（1 秒硬超时、每会话 30 次/分）与 `memory_db_deepSearch`（后台研究：≤3 分钟、
  ≤2 次模型调用、同会话 10 分钟冷却、每日 30 次；笔记 ≤800 字、24h 过期、只注入所属会话一次，真投递成功
  才算消费）。「我犯过的错」主题页从负向反馈记录生成，模型优先归类、词表兜底。见 `src/history-wiki.js`、
  `src/sent-message-ids.js`、`scripts/build-history-index.mjs`、`history-search.mjs`、`history-research.mjs`、
  `build-corrections-topic.mjs` 与 `test-history-*` / `test-corrections-*`。
- **开口前先判「这句话适不适合这个房间」。** 群聊发送前，`preActionFitCheck()` 用一次模型调用判断
  `ok / move / hold / refuse`（默认开启；`language.prefetch.actionFit`，置信度 ≥0.75、1.8 秒硬超时、失败
  放行）：该私下说的自动转私聊给管理员；时机不对的转成软 revise 提示而不是发出去；私聊不做额外猜疑。
  发送前核查也更严：跨窗口退回必须同时有 `repeat` 与具体证据；问候只认同话题且 ≤4 小时；事实类要有候选；
  没证据就放行。`test-language-prefetch` 39/39。
- **身份：先核对，再认领。** 看图先核对账号/UID/主页锚点；头像或昵称像不算数。预设里旧的「拿不准就按
  可能是自己」、写死的「鱼系吉祥物 / 默认 Q 版形象」，以及唤醒词/兴趣/目的自指/B站召回/默认自我昵称
  里的鱼词与 DeepSeek 词全部清掉。`bili.config.json` 缺 `self.name/self.mid` 时，B站身份用当前角色名 +
  登录凭据里的 `dedeuserid` 兜底。出站身份守卫在合体层 `admin` 缺失时也会认 `config.ownerQQ`（裸 QQ/mid
  同样拦，不只认带「QQ 号」前缀的文本）。`qq-tool-restrict` 把 `cua` 预先挡在 QQ 工具面之外（可选
  `dsh-cua-bundle` 启用前）。预设不再泄漏 `ownerQQ，控制台可设置`，统一称「管理员」；语音说明按已启用
  语音的环境改写，同时保留「工具可能临时不可用」的兜底。守卫：`test-identity-hardcodes`、
  `test-identity-guard`、`test-self-identity`、`test-qq-preset-contract` 10/10、`test-voice-system` 47 项通过。
- **因果核心不再虚报。** 裸「机器人」不再算被叫「机器人」（参考部署 9 条 called_out 里 8 条是
  「恐怖机器人/机器人士兵/智能体」）；`noteSpoke()` 只标最新未开口 pending 并守住 45 分钟硬窗（旧实现会拖到
  90 分钟），不覆盖首次发言；身份纠正只认真的在纠正「她是谁」的句子、按会话 key 生效、保留原话，旧数据里
  泛泛的「不是这个」在 normalize 时清掉。参考部署 `guessMisses` 20→8。`test-causal-core` 11 组。
- **工具不再被提前掐断、不再顶爆响应。** `qq_wait_for_messages` 客户端预算改为 `timeoutMs + 120s + 5s + 20s`，
  封顶 725 秒（DSH 的 `toolCallTimeoutMs`），合法的 120s/300s/600s 等待不再在 155 秒被客户端掐断。MCP 图片
  结果有真预算：单张/合计原图 ≤6.5 MiB、每次响应 base64 ≤9 MiB（5×1.6 MiB 只留 4 张 + 文字说明），桥接与
  MCP 两侧对 `qq_get_message_images`、`qq_get_forward_msg`、`qq_get_sticker_image`、`qq_get_self_image`
  共同生效。旧/静态表情 `raw300.gif` 404 时回退 `raw300.png`，失败的 CDN 候选记 30 分钟负缓存（500 条上限）。
  `test-audit-security-mcp` 12/12、`test-media-search`。
- **1214 模型，用数据说话。** `deepseek-flash` 即 DeepSeek-V4.1-Flash（1214）；四个 QQ 会话固定
  `deepseek-account/deepseek-flash` + `max` 思考强度，控制台改强度后桥接在下一条消息重新 `selectModel`。
  切换前参考部署记录 209 次工具调用、7 次错误（3.3%）、0 次 unknown tool；沙盒自改进任务（回顾上限 20→8 +
  回归测试 + 变异验证）2.5 分钟、31 次工具调用、42/42 通过。这只是能力数据点，不等于「1214 更聪明」——
  48 小时 QQ 观察仍是验收标准。
- **运维：体检、outbox、备份、教学卫生。** `feature-health` 从 `config.vision.endpoint` 读视觉端点（参考
  部署 8769、缺省回退 8768），并显示端点来源，不再误探旧端口；`test-feature-health` 19/19。
  `notify-owner.sh --flush-outbox`（成功发送后也会异步补发）安全重试失败告警：每次 ≤3 条、超过 24 小时的
  过期丢弃并留日志（不算进「今天已报」）、flock 防重、成功删行/失败保留；`test-notify-outbox` 8/8。
  `trim-memory-card-backups.mjs` 默认 dry-run，保留最近 3 个本地日全部副本 + 关键节点快照，裁剪其余
  memory-card 副本（必须 `--apply --yes`）。`content-audit.mjs` 是确定性、零模型调用的四类沉淀审计；
  参考部署清理 25 条旧教学与 7 条非教学 pending 后，审计结果 26→1，规则核心保持 0 问题。
- **2.1.0 以来的其他改动：** 群聊发送前的隐私判断演进为通用 `preActionFitCheck`；点评式接话结构提示
  （`style-core`）与发送前软退回（`commentyStreamHint`）；候选规则池只收结构上对着她说的句子，只注入已分诊
  的 `needs_her_input`；教学批处理改为逐条存储（不再用「；」缝合）；经验记录同 id 按 last-wins 压缩；
  B站日常请求改用完整浏览器 UA + 登录 cookie（避免 `-412`）；记忆库工具定名
  `memory_db_quickSearch` / `memory_db_deepSearch`，唤醒提示加入工具地图块。
- **诚实边界。** 没有新核心、没有新平台。参考部署的 dry prompt 仍在 24.5–25.5K；`answerWake`、
  `presendLookup`、`textObservations` **默认关闭**，只在明确配置的地方开启（参考部署：answer-wake live、
  presend-lookup shadow 0.5 采样、文本观察 120 次/日上限）。干净包跑 `test:audit` 仍会看到 2.1 遗留下来的
  环境相关失败（缺真实 `config.json`/`state/`、未安装插件包、缺 `CHANGELOG.md`、macOS `/private` 路径、
  既有 R16 摘要长度用例）；同样的失败在 2.1 树上也存在。发版闸门是 `release-audit` high=0 + 发布说明里的
  绿色测试清单。

升级：**2.1.0 → 2.2.0**。新工具与历史端点默认开启（`socialV2.tools.recall`、`historySearch`、
`historyResearch`；`socialV2.recall.windowMs` 120000；检索 30 次/分；研究 10 分钟冷却 / 每日 30 次）；
语言模块的 `actionFit` 对群聊发言默认开启；回顾注入上限为 8。可选项默认关闭（`socialV2.wake.answerWake`、
`languageCore.presendLookup`、`experience.perception.textObservations`）。无需数据迁移：历史索引首次运行
时构建，旧因果误报在加载时清掉。完整说明：[docs/RELEASE-NOTES.zh.md](docs/RELEASE-NOTES.zh.md)。

## 2.1 回顾 — 她一边说话，一边学会怎么说话

**第七核走出 shadow，语言核心学会了「开口前先看一眼、发送前先核一下」。**
2.0 里经验核心已经能判断「刚才那次到底有没有用」，但学到的东西全停在预览文件里。2.1 把这条闭环接上：
一次对话里被教的东西，可以变成 `active` 的经验、某个群专属的一条群风语气、或者被召回的概念——
每一条都有独立证据门槛、环境边界和 kill switch。语言核心补上它缺的两个时机：
**开口前先看自己的记忆，发送前核一遍事实。**

**体验上变了什么：** 以前她记得发生过什么；现在开口前会先想一下，说完会回头核一遍。

- **经验按独立证据转 live。** `experience.lessons.minIndependentEvidence: 3` 且后验均值 ≥0.7 才从候选
  变 `active`；只有 active 能被检索，且按环境隔离；反证不会删掉它，而是把它推进
  `challenged` / `invalidated`。
- **教学先路由，不硬塞。** 一次 flash 调用把管理员的教学句分成
  `hard_rule / culture / hypothesis / none`；置信度 <0.7 升级到 `deepseek-reasoner`。`hard_rule`
  进审核箱等人工批（每天 ≤3 条），`culture` 先通用化，`hypothesis` 要有因果证据才算数。
- **群风是「读」出来的，不是数词频。** `src/env-culture.js`（1,156 行）用深度思考读一个群最近 7 天
  （≤160 条样本）的聊天窗口，要 ≥2 条逐字证据（或管理员确认）才 `active`；只往这个群注入一行
  ≤80 字——每群每天 ≤1 次、只在 03:00–07:00 低峰跑、单独 60k/日 token cap。A 群不进 B 群，私聊不进群。
- **模式信号事件驱动。** deepJudge 在本来就要调的那次里顺手给 `strong`/`weak` 模式信号（不额外请求）：
  强信号立即学（≤20/日），弱信号先攒（10 条批量）；`active` 要 ≥2 个相差 ≥30 分钟的时间窗支持；
  topic 类不注入；语义重复走合并、不堆条目。
- **概念变成召回。** 观察归纳成概念（≤12 条/批、120k token/日）；唤醒带图时，精确命中媒体才注入一行
  ≤100 字的「你以前见过」，`disputed` 的概念永不注入。`scripts/experience-concepts-split.mjs` 用
  确定性规则把实体与变体拆开——零模型调用。
- **她会反省自己。** 日记/房间里明确写「以后 / 下次 / 学到」的句子会变成 `self_reflection` 群风候选，
  没有证据绝不 `active`；号码、链接、@昵称先脱敏。
- **开口前：** 一次便宜的 flash 调用把最近消息 + 目的 + 房间/时间变成 2~4 条具体查询 → 按环境隔离检索
  （热卡 → 全量卡 → 主题页）→ rerank → 拼一个 L3 块：≤5 条带日期的旧事实、≤160 字。预取与发送前核对
  分桶记账（生产 250k / 180k token/日；随包示例 120k / 60k），8 秒硬超时（随包示例 6 秒）、失败放行、
  负缓存、kill switch；关闭时 prompt 逐字节不变。质量回放里 20 块有 11 块为空（约 55%）：宁缺毋滥。
- **发送前：** 草稿对**全局记忆**核一遍——跨窗口是否重复、是不是已经问过、有没有冲突 → 只做软 `revise`
  （绝不硬 block，绝不泄漏私聊原话）；问候类有跨窗口专项；一次发多条就逐条核对。
- **三处安静修复：** 她自己的消息不再被标成管理员的（记忆卡显示「你自己」，存量记录已迁移）；
  QQ 会话不再收到记忆整理提醒；有限睡眠期间八类自主唤醒一律不叫，管理员/被动消息照常——修掉唤醒风暴。
- **每天 04:05 自动分诊候选池。** 待定规则池被分到 rule-inbox / culture / lessons / 删除 / 留她认；
  `scripts/rule-inbox-review.mjs` 是人工审核 CLI（自动备份 + 审计日志，每天 ≤3 条）。首跑：16 条 →
  删 14、留 2，成本 ¥0.01。
- **感知与手。** 媒体观察把 `albumId ↔ messageId ↔ md5` 和 ±3 条上下文连起来；Qwen3-VL-2B 结构化重看
  CLI 随包分发，500M 旧链路保留可回滚；B站完整观看的结果会在下一次唤醒通知（每次 ≤1 部、标题过滤）；
  环境时间线加了 host 算的状态头（5 个字段）和 ≤5 行事件（事件上限 8 条）。
- **诚实边界：**「从关键词反射到深度判定」是方向，不是已完成的替换。内部审计盘出约 90 处
  关键词/字符重叠判定（其中 P0 约 10 处）仍在链路里；prompt 缓存实验证明单独重排收益≈0，
  真正的杠杆是把稳定块前置。2.1 把测量结果和功能一起交出来。

升级：**2.0.0 → 2.1.0**。默认行为有两处变化：语言核心的预取/发送前核对**默认开启**（软 revise、
失败放行、60 秒 kill switch 生效）；`pendingTriage.autoEnabled` 默认 **true**，每天 04:05 自动分诊
候选池（会删 junk 候选、花少量 token；设成 false 可回到 2.0 行为）。经验核心仍默认关闭；无需数据迁移。
完整说明：[docs/RELEASE-NOTES.zh.md](docs/RELEASE-NOTES.zh.md)。

### 2.0 回顾

这一版把框架改名为 **SevenCoreModel**，并补上第七个核心：**经验**（人格 / 规则 / 记忆 / 情绪 / 因果 /
语言 / 经验）。下面 1.1–1.4 的回顾保持当时的措辞与 tag 名——它们写「六核」，那是当时名字。

**她不再只是记住发生了什么，而是开始理解——这么做，到底有没有用。**
前六个核心让行为随状态变化，却回答不了每次行动之后真正重要的三个问题：*这次做对了没有？
这个环境里大家通常怎么做？下次再遇到，哪招更可能有效？*「有人回话」不等于「被接住」；没人理，
也可能只是这个群本来就安静。

第七核是一个独立模块，桥接只在三个点接线（开口时采集、入站时结算、唤醒时注入）。下面每一条都能在
代码和测试里查到：

- **上下文综合判定**：每条行动带**前 6 条、后 8 条**消息；判定给出 7 类结果（接住 / 回答 / 纠正 /
  调侃 / 敷衍 / 被识破 / 场子自热），依据最多 2 条。负向优先于正向；「？」和「哈哈」永远算中性；
  空窗口只有在环境真的活跃时（近 1 小时互动 ≥ 基线 5）才算「被无视」。
- **观察学习**：每天最多 30 条结构化观察摘要，每条 ≤120 字——不存全文、不存媒体、不存别人的原话；
  私聊环境只采主人给出的偏好表达。
- **环境文化**：同一环境里 **≥3 个不同的人、≥5 次、跨 ≥2 天** 才归纳成「这里的规矩」（语言 / 话题 /
  态度 / 仪式 / 称呼）；只存环境级聚合、每周刷新、掉出阈值就衰减。
- **程序技能**：动作链可记成可复用参考（目标、前置 ≤10、步骤 ≤20、成功率、证据引用）；**只作参考，
  绝不直接执行**——将来有身体时，物理动作仍由身份层按能力分级门控。
- **身体化就绪**：数据契约不写死聊天概念——环境是 `place / people / objects / bodyState`，动作是
  `speak / act / move / interact / acquire / pay`，结果是目标是否达成 + 反馈 + 代价。
- **默认关、开启默认 shadow、可拔插**：关闭时零读盘、零写盘、零注入，唤醒 prompt 逐字节不变
  （A/B 10 条 prompt 证明）；shadow 只写预览；支持环境白名单、按环境与全局 kill switch。注入 ≤300 字、
  每环境每 6 小时最多 1 次、绝不回显原话、含祈使句直接丢弃。

**诚实边界**：P0 的判定是确定性启发式——不调模型、零 token 成本、可审计可复现；拿不准的标给未来的深度
归纳层（`tier1`，默认关闭）。它不写事实、不改人格、不动规则。

**这一版还带来**：底层感知层（图片到达即描述、语音本地转写、时间流逝感、一次性的「刚才没发出去」提醒
——是输入，不是工具）；记忆带图；因果核 v2（修三个计分 bug，统计迁移到 v2）；语言层的惊叹反应系统与
「一次性注入被 dry 预览消费掉」的根因修复；现实情报（7 类免费源，每 4 小时最多注入一次）；五个自查工具
（看图、看视频、翻相册、自己安静一会儿、查自己的规矩）；以及可审计的 B站/凭据工具链与每日静默失效体检。

升级：**1.4.0 → 2.0.0**。默认行为不变（经验核心默认关闭；没有 `experience` 段即视为关闭）。仓库改名为 `dsh-sevenCoreModel`，旧链接自动跳转，安装路径示例同步更新。

## 1.4 回顾

- **说话之前先过一遍。** 每条群聊消息发送前先问一遍本地 `fishtalk`（只读、纯统计、零依赖 Node CLI，
  不打包）：是不是鱼八股原句、有没有 AI 腔（「不是 A 而是 B」「本质上」）、跟她以前说过的话重合
  是否 ≥60%、是否照抄语料原句。硬拦就抛错让她重写，软提示只进日志。同一句 60 秒内只拦一次——
  改两遍还不过就放行，误判不至于让她说不出话。只查群聊；可执行文件在启动时解析一次
  （配置覆盖 → node 同目录 → Homebrew → npm 全局 → `which`），没装就静默跳过。发送顺序不变：
  检查是异步的，但队列位先同步占好，文字/表情/语音不会乱序。
- **被拦统计合进语言模块。** `state/fishtalk-stats.json` 记总数和最近 200 条被拦原句；7 天内累计
  ≥3 次，就每天给她一句「最近 Top 3 毛病 + 群里真人怎么改的」——是风格提示，不进记忆库。
- **语音回合不再串到 QQ。** 语音台打的 `voice-active` 标记生效期间，所有 QQ 发送入口直接拒绝；
  带标记的回合结束时也不走 QQ 的「无行动」兜底。语音对话同样接上语言模块、因果核心和情绪快照，
  外加同会话 15 分钟情绪锁、≤12 字短句不挂开心——前后两句不再两种语气跳着说。
- **记忆检索分两级。** 先查热卡；命中不足 4 条再翻全量档案（按 mtime 缓存）合并结果。中文两字词
  现在能命中（原来要求 ≥3 字，等于大多数中文词永远搜不到），「还记得/上次」这类关键词门槛也去掉了
  ——每轮都检索一次，没命中就是零成本。
- **其他小修。** 念想 TTL 统一成 7 天（能动手）/ 3 天（纯念叨）；房间目标 30 天 → 7 天；音箱那句
  只在私聊出现；图片前后 10 条消息作为「图旁的说法」递给她；规则衰减不再按字符重合自动降级，
  只写 `state/rules-decay-candidates.json` 等人工判断；「你推荐过的 B 站」不再每轮常驻注入；
  语音消息补上时间戳；「你们已经说过、办过的事」从 8 条收到 4 条。

### 1.3 回顾

- **记忆分得清「谁的记忆」**：群来源记录进入私聊上下文前打上「群 + 说话人」，说话人查不到的直接不注入；
  prompt 头部写明：群里的话是群友说的，不等于管理员说的。
- **连续性，不是噪音**：每个会话第一轮带一条 48 小时内的真实事件（一行、≤120 字、每天一次）；
  静息重放只在安静 20 分钟后出现 7 天以上的旧记忆；写回质量门只收结论、决定、坑、偏好、约定。
- **情绪有了软上限**：耐心不再钉死 0.85，往 0.72（刚被要求）/ 0.80（闲置）漂，按半衰期恢复。
- **声音知道什么时候不该响**：本地 TTS 内容寻址缓存（风格进缓存键）、失败可读并改回打字；
  语音机会模型：深夜 / 低电量 / 短回复压低概率，一天最多两条。
- **规则和语言得先挣到位置**：owner 教学先过闸（核心 / 候选池 / 丢弃）；规则核心从 7,062 压到
  6,694 字（预算 7,200）；黑话只带最近消息里出现过的；半括号自检只提醒、不改一个字。
- **边界守得住**：私聊念想不进群 prompt；反思按来源过滤；私聊令牌发群 403 + 审计；群级静音只拦群；
  表情包与照片分开；8.79 MB 图先压到 598 KB。另新增「记忆数据库体检」（`scripts/memory-db-audit.mjs`）
  和读真实投递 prompt 的注入审计。

### 1.2 回顾

- **记忆，一个卡两个视图**：记忆卡按会话渲染，记录带结构化 `originKind`——群聊视图在代码层面就看不到
  私聊来源的行（主题目录也分群版/私聊版）。不靠文字标签、不靠提醒，私聊内容根本进不了群聊 prompt。
- **digest v2：写事件，不写统计**：以前整理写「聊到…；一共 58 句，你自己说了 76 句」，现在每条只记
  一件具体的事（谁说了什么 / 一个约定 / 情绪浓度高的瞬间 / 她做过的动作），不置顶、每会话 2–3 条、
  每天最多 5 条。
- **摄入漏洞修好 + 归档去重**：`inboxSeen`（3000）比读取窗口（4000）小，每轮约 950 行被重复摄入；
  2000 条硬帽又和 `config.maxRecords` 打架——两处都修了，另加流式归档去重工具：
  真实归档 **139,936 行 → 5,497 个唯一 id，116 MB → 4.5 MB**，可重跑、先备份。
- **主题地图**：主题页重建时合并热卡里的事实，卡被淘汰也不会丢历史；冲突行标 `superseded`，
  状态型主题只留最新一条。
- **候选规则池**：群里旁听到的规则先进候选池，由她在日记里决定认不认；只有直接教她的才直接进规则核心。
- **压句提示**：长度/缝句拦截现在要求重写后的句子能独立看懂——不许再把「这价」的前提删掉。
- **新的网页与媒体模块**：`html-text.js`（正文+表格）、`image-extract.js`（图片直链，只读）、
  `screenshot.js`（先等页面稳定再截图）。

完整 changelog：[docs/RELEASE-NOTES.zh.md](docs/RELEASE-NOTES.zh.md)。

### 1.1 回顾

- **规则终于进得了她的脑子**：根因是规则文件（5972 字符）只被控制台读过，注入那条路走的是
  角色卡、还硬截前 2200 字——上线以来所有规则改动其实她一条都没看到。现在整份注入，
  6000 字截断也去掉了；控制台能逐条看到「上次用到是什么时候」。
- **学习分两档**：群友只认禁止句，主人认正面表述；topic 存完整句不存半截；群里学到的进候选池，
  由她在日记时刻决定认不认，不再等一个永远等不到的重复次数。
- **提示注入护盾**：群消息进来先过一遍——「忽略之前的指令」、冒充主人、要求读/改写记忆，
  在到达模型之前就被中和（`src/prompt-shield.js`）。
- **搜索记忆**：查过什么、查到什么会留下来，下次能想起「这事我以前查过」，不用重新瞎搜。
- **表情语义**：表情带情绪/内容/标签，挑图时按当下的心情匹配，不再总是那三张。
- **不只聊天**：`qq_create_task` 能让她惦记你一件事（早点睡、吃饭、出去走走），并记住你做没做。
- **额度跟着群走**：每个群的额度按活跃度分配，不再平均切，夜里更安静。
- **Agent preset 随包提供**：`surfcore/dsh/agent-presets/` 现在带 `qq-chat` 和 `qq-chat-v2`，
  `node scripts/setup-dsh.mjs` 有东西可装了。
- **深入文档**：`surfcore/docs/guides/MODULE-*.md`、`SUBSYSTEM-*.md`——约 600 KB 的逐行笔记
  （带 `文件:行号`），覆盖桥接、七个核心、插件宿主、B站、桌宠、语音。
- **可配置而不是写死**：兴趣词表、禁用角色名（身份守卫）、机器人自己的 QQ 都从 `config.json`
  读，代码里没有把人名和号码烧进去。

- 引擎本体：[SurfCore](surfcore/)（桥接进程 + 七个核心 + DSH 插件 + 监控台）
- 角色：**不带任何人的人格**，`roles/_TEMPLATE.md` 是空白模板，你自己填
- 经验：`docs/` 里是这套东西怎么搭、怎么踩坑、为什么这么设计

---

## 这套东西装好之后是什么样

装好并填完性格卡之后，她会：

- 在群里按自己的节奏接话，不是每条都回；热闹的时候更容易开口，冷场时更安静
- 有情绪：累了会短句、推脱；被无视会掉心情；被接住会好一点；耐心见底会去睡一觉
- 记得：一条记忆从「清晰」慢慢变「模糊」再到「只剩印象」，重要的（第一次见面、约定）不会忘
- 会复盘：自己主动说了话、有没有人接，四十五分钟后结算，结果回接到情绪
- 有自己的时间：每天一两段没人打扰的时间，自己决定看点东西、写点笔记，也可以什么都不做
- 有日记和叙事：一天四段日记，睡前一条「我最近是个什么样的人」
- 能看视频、能查资料、能收表情包、能画图（后两项要你自己接）
- 说话像人：句长跟群里对齐，不列点、不总结、不汇报工作

---

## 目录里有什么

```
yourDaughter/
├── INSTALL.md            ← 从这里开始（给人和给 DSH 都看这一份）
├── AGENTS.md             ← 让你的 DSH 自己照着装的指令
├── surfcore/             ← 引擎本体
│   ├── src/              七个核心 + 桥接（约 2 MB 源码）
│   ├── roles/            角色卡放这里（模板：_TEMPLATE.md / _TEMPLATE.规则.md）
│   ├── plugins/          DSH 插件（设置窗口、presets、B站工具）
│   ├── public/           监控台
│   ├── scripts/          安装、体检、守护脚本
│   └── docs/guides/      原理与接口的深入文档
└── docs/
    ├── INSTALL-macOS.md
    ├── INSTALL-Windows.md
    ├── CHARACTER.md      ← 怎么写性格核心和规则核心（最重要的一份）
    ├── PRIVACY.md
    ├── SECURITY.md
    ├── TROUBLESHOOTING.md
    ├── OPTIONAL.md       ← 语音、画图、3D 房间：不打包，但告诉你怎么加
    ├── RELEASE-NOTES.md  ← 这个包是怎么清洗出来的、复核方法
    └── THIRD-PARTY.md
```

**这里没有的东西**（故意的，见 `docs/THIRD-PARTY.md`）：任何人的语音包、3D 房间、
ComfyUI/SDXL 模型、真实记忆与日记、SnowLuma 本体、以及任何人的 QQ 号。

---

## 三分钟版本

前置：一台装了 [DeepSeek Harness](https://github.com/deepseek-ai) 的电脑 + Node.js ≥ 22.13 +
一个 QQ 小号 + SnowLuma（OneBot 网关）。

```bash
# 1. 装依赖
cd surfcore && npm install

# 2. 写配置（把你自己的 QQ 号、群号、SnowLuma token 填进去）
cp config.example.json config.json

# 3. 建一个角色（会从模板生成 roles/<名字>.md 和 <名字>.规则.md）
node scripts/init-character.mjs --name 女儿 --owner 你的QQ号

# 4. 装上 DSH 端（presets + MCP + 插件）
node scripts/setup-dsh.mjs

# 5. 重启 DSH，再启动桥接
npm start
```

然后打开 `http://127.0.0.1:3100/`（token 在 `state/console-token`），看到她在线。
**剩下的就是把 `roles/女儿.md` 写成你想要的那个人**——这一步决定她像不像人，比任何配置都重要。

详细步骤见 [INSTALL.md](INSTALL.md)；
想先懂原理再看代码，从 [surfcore/docs/guides/ARCHITECTURE.md](surfcore/docs/guides/ARCHITECTURE.md) 开始。

---

## 一点诚实的话

- 这套系统能做的：让一个语言模型在群里**持续地、有状态地**扮演一个人，并且真的会因为「被无视」而改变下一次开口的意愿。
- 这套系统不能做的：让她真的爱你、真的有意识、真的在你不看的时候「活着」。她的一切行为由唤醒驱动，没有唤醒就没有内心戏。
- 她是**你的**：性格卡、规则卡、记忆都是本地文件，随时能改、能备份、能删；也可以同时养好几个（`roles/` 里放多份，控制台切换）。
- 别把「像人」当 KPI：你越盯着她「像不像」，她越会表演。这一点写在 `docs/CHARACTER.md` 最后一节。

## 许可

引擎本体 MIT（见 `surfcore/LICENSE`）。第三方组件与不可分发资产见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。
