# dsh-agent-memory-forge · 被动记忆熔炉

> 2026-12-16 由 `dsh-agent-skill-forge` 改铸。主人定调：从记忆入手，削减技能数量；很多时候需要的只是「地图」和「状态」。

后台以零模型成本采集会话轨迹并送达沉淀信号；爱丽丝决定哪些轮次值得留、留成什么。写入口只有主记忆：不再生成或修改 `SKILL.md`。

## 注册的五个工具

| 工具 | 用途 |
|---|---|
| `memory_forge_signals` | 本会话逐轮轨迹索引（工具调用、报错、估算 token、是否已处理） |
| `memory_forge_marks` | 压缩触发时标记的高价值候选轮 |
| `memory_forge_extract` | 按轮次提取轨迹与上下文特征，供提炼 |
| `memory_forge_commit` | 把结论交给主记忆的 `remember` 工具落库；成功后才销账 |
| `memory_forge_waste` | 对已消化或不值得保留的轮次只销账，不写资产 |

`memory_forge_commit` 支持记忆的检索与语义字段：`kind/key/tags/aliases/cue/watchFor/grounding/provenance/subject/memType/space/scope/reviewAfter/validAfter/expiry/occurredAt/project/taskId`。它委托 `remember` 做校验、落库与审计，因此不会形成第二套存储，也不会绕开主记忆的权限与凭据检查。

## 先记什么

1. **地图**：东西在哪、归谁、从哪读、找谁；稳定坐标与路由。
2. **状态**：当前读数、已定决策、复查日期、什么会让它失效。会演进的状态用 `kind=fact` 加稳定 `key` 覆盖旧值，不追加重复条目。
3. **可复用经验**：能迁移到另一件事的情境与教训，不摘抄整段轨迹。
4. **技能只在必要时**：可执行、需要每步进入技能目录的方法才另行审核并直接维护技能目录；本插件不代办。

## 配置

由 profile 的 `cordis.patch.yml` 提供：`persistIndex`、`notifyEnabled`、`notifyAfterSteps`、`notifyAfterTools`、`ctxSignalChars`、`compactHintTokens`、`compactHintEnabled`。旁路索引与标记写在工作目录 `.dsh/memory-forge-{index,marks}-<sessionId>.json`；不是项目权威状态。

## 验证

```powershell
npm run build
node --test tests/*.test.mjs
```

测试覆盖：只注册五个新工具；`memory_forge_commit` 委托主记忆并透传结构化字段，不写技能文件；主记忆抛错或无有效回执时报告未写入且不销账；仅在写入成功后销账。旧 `dsh-agent-skill-forge` 目录保持原样作回滚件；本包不加载或调用其写入路径。

### 事件采集口径（v0.4.1）

- 宿主 `user/message` 的 `data` 是消息本身（顶层 `content`），不带 `turn`。采集与提取按日志流归属：轮内消息归当前轮；`turn/end` 之后、下一轮真正开始之前写入的 user-role 消息（如压缩检查点）先暂存，随后归给下一轮，既不倒记也不污染上一轮提取。插件重载后尚未见过轮次事件时也先暂存，等首个数值轮次到达再归属；没有可归属轮次时不伪造。`contextChars` 统计该轮全部 user-role 表面消息的文本字符，包括运行时注入的上下文，不只人类直接输入。
- `tests/real-event-contract.test.mjs` 按真实事件形状锁住单轮、多轮、尚无上下文的首条消息、轮间检查点、尾随暂存、跨实例重载六种情形；`memory_forge_extract` 与 `session/event` 采集使用同一归属规则。
