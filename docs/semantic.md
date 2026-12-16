# 语义文档：被动记忆熔炉（Passive Memory Forge）

> 2026-12-16 由被动技能熔炉改铸；实现：`src/index.ts`、`src/policy.ts`、`src/aggregate.ts`、`src/text.ts`、`src/trace-store.ts`。

## 定位

- **是**：零模型成本的后台轨迹索引、候选信号与记忆沉淀入口。默认产物是主记忆条目，优先级为「地图」→「状态」→「可复用经验」。
- **不是**：技能生成器、自动决策器、项目状态权威库或第二套记忆存储。
- **为什么改**：每一条技能都要进入每轮可见目录，而地图和状态本可按需从记忆召回；只有可执行、值得自动加载的稳定方法才配占技能位。

## 契约

| 工具 | 读/写 | 行为 |
|---|---|---|
| `memory_forge_signals` | 读 | 列出本会话轮次指标；`wasted=true` 表示已处理 |
| `memory_forge_marks` | 读 | 返回压缩时捕获的高价值候选轮 |
| `memory_forge_extract` | 读 | 按 turn 范围返回上下文特征与应对轨迹 |
| `memory_forge_commit` | 写主记忆 | 调用 `ctx.tools.get('remember').execute(input, exec)`；只透传给定字段，不补默认的 `provenance/grounding/space/memType` |
| `memory_forge_waste` | 写旁路索引 | 只把轮次标为已处理，不写记忆或技能 |

不变量：

1. 后台采集与通知只算数，零模型调用；是否沉淀、取什么、写什么均由爱丽丝决定。
2. 默认不创建、覆盖或删除 `SKILL.md`；旧技能写入工具不在注册表。
3. `memory_forge_commit` 的成功判据是主记忆返回非空 `id`；抛错、无工具、无有效回执均返回 `written=false`，不标记轨迹已处理。
4. 仅成功写入后销账；旁路文件写失败不反噬会话。
5. 会变的「地图/状态」用稳定键覆盖，不把相同事实不断追加成新条目；临时过程与凭据不写入。
6. 通知/候选状态只在投递成功后推进；turn/end 投递用 setImmediate 防重入。

## 接线

- profile 行：`agent-agent-memory-forge` → `dsh-agent-memory-forge@0.4.0`。
- 旧 `dsh-agent-skill-forge` 是回滚件，保持原样、不加载；旧旁路索引不迁移，重启后从新命名重新采集。
- 下游：情感插件的写入白名单、自改写探针的只读名单、询问证据门的取证名单、进化核心的下一步提示都改用 `memory_forge_*`。

## 验收

- 单元与集成测试：`node --test tests/*.test.mjs`，当前 172 项全过；新增用例断言注册集合只有五个新工具、字段透传、失败不销账、成功后标记。
- 实机验收：重启后工具面出现五个 `memory_forge_*` 且无旧 `skill_*` 写入工具；新会话轨迹达到阈值时收到 `[memory-forge]` 信号；一次真实提交落库后可从主记忆读回，且不产生新的技能文件。
