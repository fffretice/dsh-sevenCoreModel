# 功能体检（feature-health）

> 2026-11-25 新增；同日复审后修复 P1/P2（只读承诺、QQ 小样本假 FAIL、hung/日记/draw/heavy 时间戳/persist）。
> 每小时自检时在原有「服务/指令」体检后追加一行；FAIL 时退出码 1，方便自检脚本判。

## 它是什么 / 不是什么

**是**：一个默认无副作用的只读探针，把 13 个功能面的「能用证据」收成一份结构化清单 + 一行汇总。
证据来源优先用现成的状态文件/日志（别人已经在写的）；只有 heavy 档才会真的调一次视觉，
TTS/bili 的 heavy 也改成了「只探可用性、不产生副作用」的深度校验。

**不是**：修复器。它不重启服务、不改配置、不发消息、不替功能兜底——只报告「这个功能现在能不能用」。

**不重复跑的项**：规则核心（`rules-audit.mjs`）和注入完整性（`injection-audit.mjs`）由
PM 小时 runbook 第 4/5 步每轮执行，体检不再重复跑（2026-11-25 复审 P2：每小时两遍子进程、
报告两处口径）。要看这两项结论去 PM 的 runbook 输出。

**硬边界**（改代码前先读）：

- 默认不写任何文件（除 `state/feature-health.*`），不执行会写状态的外部命令；
- 网络探测只打 `127.0.0.1` 本机端口，不请求外网；
- 不 import `bridge.js` / `experience-core.js` / `src/` 下任何模块（另一个开发在改它们）；
- 不调用经验核心内部；只读 `config.experience` 和 `state/experience/` 的目录状态。

## 只读承诺与副作用（复审 P1-1）

**默认（副作用开关关）各 heavy 项真正做什么：**

| heavy 项 | 默认做法 | 是否写文件 |
|---|---|---|
| vision | 拿相册最新一张图 POST `/describe` 真跑一次描述 | 否（服务只回 HTTP response） |
| tts | GET `/v1/voices` 验引擎音色表 + 解析 `~/voice-lab/gsv-ft-server.py` 里的 GPT/SoVITS 权重、参考音频、ffmpeg 路径并核对存在性 | 否（**不合成**） |
| bili | `node --check` 语法校验 CLI + 插件 `package.json`/`deps` 布局检查 | 否（**不运行 look.mjs**） |

> 为什么 bili 连 `--help` 都不跑：`look.mjs` 在模块顶层就 `const CACHE = pickCacheDir()` +
> `migrateLegacyCache()`，只要被 Node 执行就会在 `~/.dsh/bili-watch/cache` mkdir/写 marker，
> 进程退出 hook 还会 append `_logs/runs.jsonl`。所以默认只用 `node --check` 静态校验。

**副作用开关（默认关，显式打开才真实调用）：**

```jsonc
// config.json
{ "featureHealth": { "allowRealCalls": true } }
```

或环境变量 `FEATURE_HEALTH_ALLOW_SIDE_EFFECTS=1`（测试用）。**打开后的副作用清单**：

- **TTS**：POST `:8766/tts` 真实合成一次；服务每次合成都会写 `state/voice-prosody.json`
  （情绪韵律平滑状态，服务自身行为），并占合成锁约 1 秒；音频不落盘。
- **bili**：真正运行 `look.mjs`（无参数，只打印用法）；模块加载会在 `~/.dsh/bili-watch/cache`
  建目录/写 marker，退出 hook 追加 `_logs/runs.jsonl`，冷启动还可能迁移旧缓存。

`--no-write` 只挡 `state/feature-health*`，**不改变**副作用开关；真实调用只看上面的开关。
本轮是否允许真实调用记在结果 JSON 的 `policy.allowRealCalls`；真正执行过的 heavy 项在
`tiers.heavy.executed`。

## 运行

```bash
# 正常自检（light，秒级；heavy 每 6h 自动轮转一次）
node ~/SurfCore/scripts/feature-health.mjs

# 强制跑 heavy（视觉真调；TTS 引擎资源校验、bili CLI 静态校验，均无副作用）
node ~/SurfCore/scripts/feature-health.mjs --force-heavy

# 只跑 light，不跑也不更新 heavy 时间戳
node ~/SurfCore/scripts/feature-health.mjs --light-only

# 看每项明细（明细走 stderr，stdout 仍只有一行汇总，不破坏自检解析）
node ~/SurfCore/scripts/feature-health.mjs --verbose
```

stdout 固定一行：

```
功能体检：PASS 9 / WARN 4 / FAIL 0（FAIL: -）
```

退出码：`0` 无 FAIL；`1` 有 FAIL；`2` 脚本自身错误。
（自身状态落盘失败按 **一项 WARN** 计入汇总，stdout 的 WARN 数会 +1，stderr 打 `WRITE-ERROR`。）

可选参数（测试/排查用）：`--root`、`--state-dir`、`--home`、`--ports '<json>'`、`--now <ISO|epoch>`、`--no-write`、`--help`。

### 输出文件

| 文件 | 内容 |
|---|---|
| `state/feature-health.json` | 最后一次结构化结果：`policy`（副作用开关）、summary、分档状态、13 项清单 manifest + 每项 status/detail/data/heavy |
| `state/feature-health.jsonl` | 每次一行摘要（pass/warn/fail、failIds、各项状态）；>512KB 自动留最后 500 行 |
| `state/feature-health-last.json` | `light` / `heavy` 时间戳。**heavy 是逐项戳**：`heavy.items.{vision,bili,tts}` 各自记录上一次真正执行的时间；跳过的项不推进自己的戳 |
| `state/feature-health.log` | 人读日志，一行 `[时间] 汇总 耗时 heavy=ran/skip` |

自检接入：`scripts/selfcheck.py` 在原有体检后调用（25s 超时，失败/超时都不阻塞其它项），
把汇总行打到 stdout；**有 FAIL 时会多打一行** `⚠ 功能体检有 FAIL：<ids>（明细看 state/feature-health.json）`，
`selfcheck-last.json` 的 `featureHealth` 里带 `status/pass/warn/fail/failIds`（不再只有 `ok:false`）。
selfcheck 自身退出码保持 0（不改变原有自检行为），FAIL 由这行 stdout 与 JSON 字段显式反映。

## 功能清单（13 项）

| id | 名称 | 探测方式（light / heavy） | 频率档 | 最近活动来源 | 判定规则 |
|---|---|---|---|---|---|
| vision | 视觉服务 | GET `config.vision.endpoint`（缺省 `:8768`）`/health` + 相册最近 caption / heavy：拿相册最新图 POST 同一端点 `/describe` 真跑一次 | light+heavy | `state/album/index.json` 的 `captionAt` | 不可达=FAIL（配置关闭=WARN）；48h 无成功看图=WARN；heavy 失败=FAIL、超时=WARN；无样本图/预算不足跳过=WARN 且不计入 6h 轮转 |
| hearing | 听觉 | `whisper-cli --version`、模型文件存在、`state/voice-transcripts.json` 最近活动 | light | 语音转写缓存 | CLI/模型缺失=FAIL；**无样本=WARN（不算 FAIL）**；样本 >7 天=WARN |
| bili | B站链路 | 解析 dsh-bili-watch 的 `bili-watch` CLI、凭据 `sessdata` 非空、tool-calls 最近 `bili_watch` / heavy：`node --check` + 插件布局静态校验（不执行） | light+heavy | `state/tool-calls.jsonl(.1)` 的 `bili_watch` result 行 | CLI/凭据缺失=FAIL；24h 内调用=PASS，24h~7d/>7d=WARN；heavy 语法失败=FAIL、布局缺件=WARN、超时=WARN；跳过不计入 6h 轮转 |
| draw | 生图 | 探测配置的 ComfyUI 端口（`config.socialV2.draw.comfyUrl`）+ 规格端口 5190，**必须看到 ComfyUI 特征**（`/system_stats` 的 system/devices，或首页 HTML 含 ComfyUI）；`state/draws` 最近出图、配额 | light | `state/draws/`、`state/draw-quota.json` | `draw.enabled=false`=WARN「已关闭」；确认是 ComfyUI=PASS；**端口被非 ComfyUI 服务占用=WARN「不能证明可用」**；未启动=WARN |
| memory | 记忆 | GET `:8080/health`；digest 最近运行；记忆卡 prompt mtime；`memory-card.json` 完整性；`~/.dsh/surfcore/backups` 最新备份 | light | `state/memory-digest-runs.jsonl`、角色 `memory/`、备份目录 | 8080 不可用=FAIL；digest >54h=FAIL/>30h=WARN；prompt >72h=FAIL/>26h=WARN；卡解析失败=FAIL、维护 >48h=WARN；备份 >72h=FAIL/>30h=WARN |
| diary | 日记/叙事 | 今天日记文件是否有内容；`state/narrative.jsonl` 最近一条的 date/at | light | `state/diary/<今天>.md`、`state/narrative.jsonl` | 今天有日记=PASS；**09:30 第一段前「今天没日记」算正常（不升级）**；过 09:30 后今天缺=WARN；今天+昨天都缺且已过 09:30=FAIL；叙事 36h/72h=PASS/WARN/FAIL |
| qq | QQ | `:3100/api/status` 的 snowluma 快照（兜底 `:3000/get_login_info`）；扫 `bridge.log(.1)` 24h 发送成功/失败/积压补发 | light | 桥接发送日志 + snowluma 快照 | 桥接/SnowLuma 不可达或不在线=FAIL；失败 >=3 次，或（样本 >=10 且失败率 >20%）=FAIL；**1~2 次小样本=WARN（样本 <10 不按失败率判）**；积压补发 >=3 次=WARN；24h 无发送样本=WARN |
| schedule | 定时任务 | 读 `~/.dsh/storages/schedule.json`，统计 active 任务 | light | DSH schedule 存储（只读） | 解析失败=FAIL；0 个 active=WARN；>=1=PASS |
| room | 3D 房间 | GET `:5180/`，200 且返回 HTML | light | 端口 HTTP 响应 | 200=PASS；连不上/非 200/**端口能连但不回（挂起）=FAIL** |
| pet | 桌宠 | `pgrep -f "pet/app/data/profile"`（和 selfcheck.py 同口径） | light | 进程表 | 有 pid=PASS；没在跑=WARN「按未启用处理」；pgrep 不可用=WARN |
| tts | TTS | GET `:8766/health` / heavy：GET `/v1/voices` 验音色表 + 解析服务脚本核对 GPT/SoVITS/参考音频/ffmpeg 资源（**默认不合成**） | light+heavy | 健康端点 + `/v1/voices` + 服务脚本资源路径 | 健康端点不可用/挂起=FAIL；heavy 引擎资源缺失=FAIL、音色表异常=WARN（旧版 404 不算坏）；跳过不计入 6h 轮转 |
| stickers | 表情库 | `state/stickers.json` 的数量与「有描述且带情绪」的比例 | light | `state/stickers.json` | 文件缺失=WARN；0 张=FAIL；标注率 >=90%=PASS、50~90%=WARN、<50%=FAIL |
| experience | 经验核心 | 只读 `config.experience` + `state/experience/` 文件数/最近写入/preview 行数 | light | `config.experience`、`state/experience/` | 未配置或 enabled=false=WARN；enabled 但目录缺失=FAIL；48h 无写入=WARN；shadow/live 都算 PASS |

## 分档与轮转

- **light**：端口/文件/心跳/最近活动，约 0.3~2s，每个小时都跑。
- **heavy**：视觉真调一次 `/describe`；TTS/bili 做上面的无副作用深度校验；**每 6 小时**轮转一次。
  - **heavy 逐项轮转**：`state/feature-health-last.json` 的 `heavy.items.{vision,bili,tts}` 各记各的
    上次执行时间，`now - 该戳 >= 6h` 才重跑该项；`heavy.atEpoch` 只是最近一次（人读/兼容）。
  - 没有 last 文件（首次）三项都会跑；旧版 v1 的 last 文件（只有全局 heavy 戳）在升级后
    会把这个戳套给三项，避免多跑一遍。
  - heavy 只在该功能 light 没 FAIL 时跑；light 已 FAIL 时跳过实调（服务都不可用了，没必要再打）。
  - **跳过的 heavy 项不推进自己的戳**（复审判定）：无样本图、预算不足、light FAIL 都不计入
    `tiers.heavy.executed`，该项下次仍到期——既不会被跳过推迟 6h，也不会因为「别的项跑了」
    而连带推迟（例：视觉没样本图被跳过、bili/tts 跑了；1 小时后只补验视觉，bili/tts 不重跑）。
  - 单次总耗时上限 **20s**；超出预算或单项超时的项记 **WARN**（不 FAIL）。
  - `--light-only` 不跑 heavy，也不更新 heavy 时间戳；`--force-heavy` 忽略轮转。
- 阈值/端口/超时/路径全在 `feature-health.mjs` 顶部 `CONFIG` 常量表；改判定只改那里。

## FAIL / WARN 处理约定

- **FAIL = 功能不可用，需要人工处理**。自检看到 FAIL 时：
  1. 先看 `state/feature-health.json` 里该项的 `detail` 和 `data`（根因线索都在）；
  2. 服务类（vision/memory/tts/room/bridge）先确认进程和端口；不要自动重启（本脚本永远不重启任何服务）；
  3. 数据类（memory 卡损坏、日记连续缺失）按对应模块的文档处理，先备份再动；
  4. 有 FAIL 时 `feature-health` 退出码是 1，selfcheck 也会多打一行 `⚠ 功能体检有 FAIL：...`；
     看门狗/巡检按「有 FAIL」处理，不要吞掉。
- **WARN = 降级/未启用/无样本，先记录不告警**。典型：听觉无样本、ComfyUI 未启、桌宠没开、
  队列积压补发、heavy 跳过。每小时都在 = 长期状态，不值得天天惊动管理员；连续 24h 同一项 WARN 再考虑处理。
- **自身落盘失败**（state 目录不可写/磁盘满）会按一项 WARN 进 summary，并在 stderr 打 `WRITE-ERROR`；
  此时历史状态可能没更新，要顺手查一下磁盘/权限。
- FAIL 不因「今天是周末/她没说话」而忽略：功能可用性问题和「没被使用」是两回事；
  没被使用只看 WARN（如 bili 最近无调用、视觉 48h 无新图）。

## 如何加新功能

1. **常量先归位**：端口 → `CONFIG.ports`，路径 → `CONFIG.paths`，新鲜度阈值 → `CONFIG.fresh`，
   子进程超时 → `CONFIG.timeouts`。代码中间不要散落魔法数，注释写清「为什么是这个值」。
2. **在 `CHECKS` 里加一条**：

   ```js
   {
     id: 'my-feature',                       // 唯一短 id，会出现在 FAIL 列表
     name: '我的功能',                        // 人读名称
     tier: 'light',                          // 'light' 或 'light+heavy'
     probe: { light: '怎么探', heavy: 'heavy 怎么探（没有就写无）' },
     activitySource: '最近活动从哪读',         // 日志/state 文件
     rule: '什么算 PASS/WARN/FAIL',           // 一句话判定规则（自解释）
     async run(ctx) {
       // 只读探测；返回 { status, detail, data, heavy? }
       // status 用 STATUS.PASS / STATUS.WARN / STATUS.FAIL
       // heavy 档用：真正发起实调前才 ctx.heavyExecuted.add('my-feature')；
       // 跳过时置 heavy.skipped=true，不要 add（否则会推进 6h 时间戳）。
     },
   }
   ```

3. **禁止**在 `run()` 里写文件/发消息/改配置/重启服务；需要外部命令时用 `runCmd`（带超时）。
   会写状态的外部命令（比如会落缓存/日志的 CLI）默认不能跑；要跑必须挂 `sideEffectsAllowed(ctx)` 开关并写进 README 副作用清单。
4. **加测试**：`scripts/test-feature-health.mjs` 的 PASS/WARN/FAIL 三个夹具各补一份状态文件 +
   mock 端口；断言该项在对应夹具里是 PASS/WARN/FAIL。**同时要改**：`CHECKS.length`（当前 13）、
   测试里的 `expectedWarn`/`expectedFail` 数组、PASS 数断言、以及 CLI 用例的 FAIL 数量下限。
   heavy 项再补轮转断言（含「跳过不推进时间戳」）。
5. **更新本文档**的功能清单表与「只读/副作用」表；`state/feature-health.json` 里的 manifest 是代码自动生成的，不用手写。
6. 跑一遍：`node scripts/test-feature-health.mjs`，再真实跑 `node scripts/feature-health.mjs --force-heavy --verbose`。

## 已知限制 / 注意

- **bili heavy 是静态校验**：`node --check` 只能证明入口文件语法没坏、插件布局在，
  不能证明运行时真的能访问 B 站（那需要网络请求/实际调用）。运行期证据仍看 light 档的
  `tool-calls` 最近成功调用。选择静态校验是为了兑现「零副作用」。
- **TTS heavy 是资源核对**：解析的是服务脚本里的常量路径；服务脚本移位/改名后会 WARN
  「找不到服务脚本，跳过引擎资源核对」，不会误 FAIL。合成链路本身只有开关打开时才真验。
- ComfyUI 识别特征：`/system_stats` 返回 `system`/`devices`，或首页 HTML 含 `ComfyUI`。
  如果哪天 ComfyUI 改版把这两个特征都去掉，会降级为 WARN（宁可说「不能证明」也不假 PASS）。
- `bridge.log` 行首只有 `HH:MM:SS` 没有日期。QQ 24h 统计按「文件 mtime 推断日期」：行时间晚于文件
  mtime 视为前一天。日志轮转跨多天时计数会有偏差——它是趋势指标，不是精确账本。
- bridge.log 只保留当前 + `.1` 两个文件（桥接重启/轮转时切），最坏情况覆盖不足 24h，此时按已有数据算并照常判定。
- 「bili CLI」指 dsh-bili-watch 插件自带的 `bili-watch`（`tools/look.mjs`，工具 `bili_watch` 的本地入口）。
  PATH 里的 `bili` 是 billion-context 的无关命令，不要拿来判定 B 站。CLI 没装在 PATH 时会扫
  `~/.dsh/profiles/*/node_modules/`，两者都没有才算 FAIL。
- ComfyUI 当前 `config.socialV2.draw.comfyUrl` 指向 `8188`，交付规格写的是 `5190`；脚本两个都探，
  配置优先。没启动按「未启用」WARN，不 FAIL。
- 记忆卡 `memory-card.json` 约 7.5MB，每次只读+解析一次（几十 ms）；不写回。
- 经验核心 `enabled=true` 的判定只看「配置 + 有没有落盘」，不 import 也不调用 `experience-core.js`。
- 视觉 heavy 会真跑一次本地 SmolVLM 描述（约 1~2s），会占用 GPU/内存；6h 一次可接受。
- 所有 heavy 都是本机调用：不请求 B 站、不发 QQ、不合成到文件（除非开了副作用开关）。
- 规则/注入两项已移出体检（由 PM runbook 负责），见上文「不重复跑的项」。

## 回滚

只新增了文件 + `selfcheck.py` 里十几行接入，回滚很轻：

```bash
# 1) 恢复 selfcheck.py（保留了接入前备份）
cp ~/SurfCore/scripts/selfcheck.py.bak-pre-feature-health ~/SurfCore/scripts/selfcheck.py

# 2) 删掉新增文件
rm ~/SurfCore/scripts/feature-health.mjs \
   ~/SurfCore/scripts/test-feature-health.mjs \
   ~/SurfCore/scripts/README-feature-health.md
# 3) 清掉体检自己的状态（可选）
rm ~/SurfCore/state/feature-health.json ~/SurfCore/state/feature-health.jsonl \
   ~/SurfCore/state/feature-health-last.json ~/SurfCore/state/feature-health.log
```

不需要重启任何服务，也不影响 `bridge.js` / `experience-core.js`。
