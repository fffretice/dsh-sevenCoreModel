> English version: [PRIVACY.md](./PRIVACY.md)

# 隐私：她能看到什么，数据去了哪里

这类项目的隐私风险不在「模型偷数据」，而在**你以为只在家里说的话，其实进了群、进了日志、进了上下文**。
这份文档把边界讲清楚。

---

## 一、数据存在哪

全部在**你自己的机器上**，没有云端账号、没有远程数据库：

| 数据 | 位置 | 内容 |
| --- | --- | --- |
| 配置 | `surfcore/config.json` | QQ 号、群号、token |
| 角色 | `surfcore/roles/*.md` | 你写的性格与规则 |
| 记忆卡 | `~/.dsh/surfcore/characters/<id>/` | 她记住的事、日记、B站账本 |
| 运行状态 | `surfcore/state/` | 情绪、驱力、因果、日志、会话快照 |
| 经验核心状态 | `surfcore/state/experience/` | 经验记录（含上下文窗口）、shadow 预览、场景画像、素材登记——默认关闭 |
| 感知缓存 | `surfcore/state/voice-transcripts.json`、`surfcore/state/album/` | 本地语音转写与图片相册（只在本机，不随包分发） |
| 记忆 Wiki | `surfcore/state/history-index.sqlite`、`research-jobs/`、`retrieval-notes/`、`wiki-usage.jsonl` | 本地全文索引（会话日志+笔记）、深查作业/笔记（24h 过期）、使用计数；不随包分发 |
| 撤回账本 | `surfcore/state/sent-message-ids.jsonl` | 她发出的消息 id、会话 key、时间、正文前 40 字；最多 500 条；不随包分发 |
| 发送前检查 | `surfcore/state/answer-wake.jsonl`、`presend-check.jsonl`、`language-prefetch-log.jsonl` | shadow/live 判断行，草稿/证据截断、限量轮转；不随包分发 |
| 控制台令牌 | `surfcore/state/console-token` | 本机控制台鉴权 |

`state/` 里会有**原始聊天内容**（`social-v2.json` 的最近消息、`bridge.log` 的日志）。
这是她「记得刚才在聊什么」所必需的，但也意味着：**备份 `state/` 等于备份了你们的聊天记录**。

---

## 二、什么会离开这台机器

只有两类：

1. **发给模型 API 的提示词**。每轮唤醒，程序会把「人格卡 + 规则卡 + 记忆片段 + 最近若干条消息 +
   当前情绪」拼成提示词，发给 DSH 配置的模型服务商。**群友说的话会随上下文一起发出去。**
   这是所有云端模型的共同前提，没有例外。
2. **你让她主动发出去的消息**（QQ 群/私聊、B站 评论/动态，如果你开了）。

不会离开的：`state/` 里的原始文件、`roles/` 里的卡、日志、控制台令牌、`config.json`。

> 想完全不外发，只能把模型也换成本地推理（如 Ollama + 本地模型），质量会明显下降。
> 本项目默认用云端 API。

---

## 三、她在群里能看到什么

- 只看**白名单**里的群和私聊；其他会话的消息在进入模型之前就被丢弃（不是「看了不说」）。
- 图片会进视觉上下文（`qq_get_message_images`），但只保留最近若干张。
- **合并转发**里的内容她也能读（`qq_get_forward_msg`）——注意：别人转发的聊天记录里可能有
  你不想外传的内容，而它会被送进模型。这是最容易忽略的一条。

## 四、她能做什么、不能做什么

硬边界写在 `SECURITY.md`，这里只列和隐私有关的：

- **不能读本机文件**（QQ 侧 preset 不挂文件工具），不能执行命令；
- **不能把本机路径发出去**：出站文本会剥离路径、拦截凭据；
- **不能发到白名单以外**的群或人；
- 语音只能发「语音库」里已有的文件，不能把任意本地文件当语音外发。

---

## 五、你怎么清理

```bash
# 只清运行状态，保留角色和记忆卡
rm -rf surfcore/state/*

# 清掉某个角色的全部记忆（不可恢复）
rm -rf ~/.dsh/surfcore/characters/<角色id>/

# 全部重来
rm -rf surfcore/state ~/.dsh/surfcore/characters surfcore/config.json
```

清理前先 `cp -r` 备份，`state/` 删了就是真的没了。

---

## 六、发布这个包时我们做了什么

这个仓库在开源前做过一次**逐文件剥离**，规则见 `surfcore/scripts/privacy-rules.example.json`：

- 删除全部真实数据：记忆卡、日记、聊天记录、会话快照、备份文件、UI 截图；
- 删除全部身份标识：QQ 号、群号、昵称、本机用户名、内网 IP、令牌与 API key；
- 人格卡换成模板，规则卡换成模板，代码里写死的角色名改成读配置；
- 用 `node scripts/privacy-scan.mjs` 扫过一遍（规则文件不入库，避免把「要找什么」也泄漏出去）。

**你如果要把自己的版本再分发**，务必先跑一遍那个扫描器，并把 `state/`、`roles/`、`config.json`
加进 `.gitignore`（本仓库已经加好）。
