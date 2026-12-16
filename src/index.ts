/**
 * dsh-agent-memory-forge：被动记忆熔炉。
 *
 * 主人 2026-12-16 定调：从记忆入手，削减技能数量；很多时候需要的只是「地图」和「状态」。
 * - 后台零模型成本采集轨迹、送达候选信号；是否沉淀、写什么仍由爱丽丝判断。
 * - 唯一写入口 memory_forge_commit 经主记忆的 remember 工具落库，获得别名、情境、时效、来源与证据坐标。
 * - 默认不再生成 SKILL.md。技能只留给可执行、需要每轮被目录发现的稳定方法。
 * - 旧 dsh-agent-skill-forge 原样保留为回滚件，不由此包加载或调用。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import {
  auditSkills, parseFrontmatter, hasTriggerSection, renderAudit, DEFAULT_BODY_HEAD,
  pairFingerprints, pairKey,
  type PairVerdict, type SkillRecord,
} from './audit.js'
import {
  advanceNotifyState,
  decideCompactHint,
  decideNotify,
  defaultNotifyState,
  migrateNotifyState,
  resolveSkillKind,
  validateSkillCommit,
} from './policy.js'
import type { SkillKind } from './policy.js'
import { commitSkillPath, dirtyNotice, skillsRepoStatus } from './skills-repo.js'
import {
  buildExtractView,
  buildSignalsView,
  countCandidateTurns,
  createTurnIndex,
  isTurnNumber,
  maxTurn,
  selectCompactionCandidates,
  userMessageText,
} from './aggregate.js'
import type { CompactionMark, ExtractEvent, ExtractEventData, TurnIndex } from './aggregate.js'
import {
  buildCommitNote,
  buildCompactHintText,
  buildNotifyText,
  buildToolCandidateNote,
  countConcreteSnippets,
  countNumberedSteps,
  extractToolRefs,
} from './text.js'
import { readJsonFile, skillIndexPath, skillLedgerPath, ledgerDirKey, skillMarksPath, skillToolsPath, writeJsonFile } from './trace-store.js'
import type { SkillLedgerFile } from './trace-store.js'
import { buildDriftNote, probeMirrorDrift, warmUpMirrorDrift } from './mirror-drift.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-agent-memory-forge': { kind: 'dsh-agent-memory-forge' }
  }
}

export const name = 'agent-memory-forge'
export const inject = ['tools', 'agents'] as const

export interface Config {
  persistIndex: boolean
  /** 炼化通知开关：轨迹采集达到阈值时通知爱丽丝（信号送达，炼化决策归爱丽丝） */
  notifyEnabled: boolean
  /** 炼化通知步数阈值：累计 step（step/end 关闭步，harness 官方计数点）≥ 此值即检查（复合触发之一）。2026-09-01 主人定调：从轮次改为 200 步——step 是真实工作单元，一轮可含多步。 */
  notifyAfterSteps: number
  /** 炼化通知工具调用阈值：累计工具调用 ≥ 此值即检查（复合触发之二）。缺省 200——长跑会话「工具调用密集但步数慢」，纯步数阈值不敏感（2026-08-27 方案 B） */
  notifyAfterTools: number
  /** 上下文候选阈值：某轮用户输入超过此字符数即标记为「上下文密集型」候选（联动蒸馏素材，Ctx2Skill 被动化）。 */
  ctxSignalChars: number
  /** 压缩前炼化提醒阈值：累计估算 token 超过此值即通知「先炼化再压缩」（单次压缩收益最大化，主人 08-17 定调；2026-09-01 定调调至 300k）。 */
  compactHintTokens: number
  /**
   * 是否发送「压缩前炼化提醒」（压缩提醒）。
   *
   * 主人 2026-09-14 定调**关闭**：压缩已能**轮内自办**（`dsh-compact-provider` 直触：授权命中即
   * 在轮内起压缩事务），不再需要一条提醒来催我「先炼化再压缩」——提醒与压缩撞在同一拍，只添噪音。
   * 注意区分：**压缩提醒（本项）≠ 上下文提醒**（`dsh-agent-context` 的越阈值提示），后者保留。
   */
  compactHintEnabled: boolean
}

export const Config = z.object({
  persistIndex: z.boolean().default(true),
  ctxSignalChars: z.number().step(1).min(100).default(800),
  compactHintTokens: z.number().step(1).min(10000).default(300000),
  compactHintEnabled: z.boolean().default(true),
  notifyEnabled: z.boolean().default(true),
  notifyAfterSteps: z.number().step(1).min(1).default(200),
  notifyAfterTools: z.number().step(1).min(1).default(200),
})

/**
 * 工具候选（`kind=tool` 的产物）。
 * 跨会话累积在 `<cwd>/.dsh/skill-forge-tools.json`——「这个反复手写的脚本该固化成工具」是
 * 一个**跨会话的意图**，不能随会话结束蒸发（索引/标记是会话旁路产物，故按 sessionId 隔离；
 * 台账是熔炉的产出，故不隔离——两者的隔离维度按语义决定）。
 */
interface ToolCandidate {
  /** 拟固化的工具名（台账主键） */
  tool: string
  /** 拟归属的插件包名 */
  plugin: string
  /** 登记它的技能名（人读线索） */
  skill: string
  /** 为什么值得固化（来自 skill_commit 的 body） */
  why: string
  status: 'candidate' | 'forged' | 'abandoned'
  /** 支撑它的轨迹轮次 */
  turns: number[]
  createdAt: string
  updatedAt: string
}

export function apply(ctx: Context, config: Config): void {
  console.log('[dsh-agent-memory-forge] apply', new Date().toISOString())

  const indexBySession = new Map<string, Map<number, TurnIndex>>()
  // user/message 不带 turn；跟踪同一日志流最近观测到的有限数值轮次，供其归属。
  // turn/end 之后到下一轮开始前的 user-role 消息先暂存，归给即将开始的下一轮。
  const turnTrackingBySession = new Map<string, { turn: number | undefined; ended: boolean; pendingUsers: ExtractEventData[] }>()
  // 当前上下文压力：sessionId → 最近一次请求的完整输入 token（usage.inputTokens）。
  // 主人 2026-08-24 指出「把两个会话的上下文加在一起算」：旧实现把每次请求的完整
  // inputTokens 累加进 estTokens（一轮内多次请求把同一份上下文重复计入 → 虚高）。
  // 本字段是「当前上下文占用」的诚实快照——上下文压力判断用这个，不跨轮累加。
  const contextPressureBySession = new Map<string, number>()
  // 炼化通知状态：sessionId → 下次通知阈值（步数/工具调用双轨独立推进——复合触发；2026-09-01 主人定调轮次轨改步数轨）
  const notifyState = new Map<string, { nextStepThreshold: number; nextToolThreshold: number; notifiedCount: number }>()
  // 压缩轨迹标记：sessionId → 最近一次压缩的炼化候选标记
  const marksBySession = new Map<string, CompactionMark>()
  // 已知工具面（技能只提供指导、不提供工具——工具引用校验用）：
  // 内置核心工具基线 + 会话事件 tool/call 动态采集（插件运行期间见过的工具）
  const knownTools = new Set<string>([
    'run_code', 'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'web_search',
    'remember', 'recall', 'life_sleep', 'life_status', 'taskboard_post', 'taskboard_list',
  ])
  // 压缩前炼化提醒状态：sessionId → 已提醒的 token 阈值段
  const hintState = new Map<string, number>()
  // 压缩段起点（2026-08-23 修复）：compaction/start 时记录该会话压缩前的最大 turn——
  // maybeCompactHint 只统计本段（压缩后）的轨迹累计；压缩后上下文重置，段累计从 0 重新积累，
  // 否则历史累计永久超阈值、提醒节流失效（压缩后永远不再提醒）
  const segmentBySession = new Map<string, number>()

  function turnIndexFor(session: { id: string; header?: { cwd?: string } }, turn: number): TurnIndex {
    let byTurn = indexBySession.get(session.id)
    if (byTurn === undefined) {
      // 重启恢复：采集起点也先读磁盘（否则新 map 只含新 turn，turnsOf 的懒加载
      // 因 get 非 undefined 而不触发——重启后历史索引丢失，2026-08-21 修复）
      byTurn = loadIndexFromDisk(session) ?? new Map()
      indexBySession.set(session.id, byTurn)
    }
    let idx = byTurn.get(turn)
    if (idx === undefined) {
      idx = createTurnIndex(turn, new Date().toISOString())
      byTurn.set(turn, idx)
    }
    return idx
  }

  function recordUserMessage(session: { id: string; header?: { cwd?: string } }, turn: number, data: ExtractEventData): void {
    const idx = turnIndexFor(session, turn)
    idx.eventCount += 1
    idx.contextChars += userMessageText(data).length
  }

  // 会话事件采集（零 LLM 成本：纯计数 + 估算）
  ctx.on('session/event', (session, event) => {
    const ev = event as unknown as {
      type: string
      data: ExtractEventData & {
        usage?: { inputTokens?: number; outputTokens?: number }
      }
    }
    // 2026-09-30 修：原守卫只挡 `undefined`，**不挡 `null`** —— 而某些事件的 `data.turn` 就是 `null`
    // （实测：**每个会话索引文件里恰好一条**，形态固定 = `turn: null` + `endAt: null` + 事件数极小 +
    // 其余计数全 0）。它会被 `createTurnIndex(null)` 建成条目并落盘；web 重启后 `loadIndexFromDisk`
    // 把它载回内存，`skill_signals` 的输出校验随即整体失败
    // （`value.turns[N].turn must be a number` ⇒ 工具不可用，而**不重启时复现不了**）。
    // 判据：turn 必须是 number 才采集 —— `null` / `undefined` / 字符串一律丢弃。
    // 判据：turn 必须是**有限 number** 才采集（`null`/`undefined`/字符串/`NaN` 一律丢弃）。
    // 收敛到单一真源 `isTurnNumber`（t-d87c2d54）——同一判据曾散落三处，
    // 2026-09-30 修 null 漏洞时改了这里与载入过滤，**范围过滤那处漏网**。
    const explicitTurn = ev.data.turn
    const tracked = turnTrackingBySession.get(session.id)
    let turn: number | undefined
    if (isTurnNumber(explicitTurn)) {
      const nextTurn = tracked === undefined || tracked.turn === undefined
        || explicitTurn !== tracked.turn || ev.type === 'turn/start'
      let pendingUsers = tracked?.pendingUsers ?? []
      if (nextTurn && pendingUsers.length > 0) {
        for (const pending of pendingUsers) recordUserMessage(session, explicitTurn, pending)
        pendingUsers = []
      }
      let ended = tracked?.ended ?? false
      if (nextTurn) ended = false
      if (ev.type === 'turn/end') ended = true
      else if (ev.type === 'turn/start') ended = false
      turnTrackingBySession.set(session.id, { turn: explicitTurn, ended, pendingUsers })
      turn = explicitTurn
    } else if (ev.type === 'user/message') {
      if (tracked === undefined || tracked.turn === undefined) {
        // 新进程可能在轮间压缩后才收到首条事件：尚无 tracked 时先缓存用户消息，
        // 等首个数值轮次到达再归属；伪造轮次或直接丢弃都会与全量提取分叉。
        const pendingUsers = tracked?.pendingUsers ?? []
        pendingUsers.push(ev.data)
        turnTrackingBySession.set(session.id, { turn: undefined, ended: true, pendingUsers })
        return
      }
      if (tracked.ended) {
        tracked.pendingUsers.push(ev.data)
        return
      }
      turn = tracked.turn
    } else {
      return
    }
    if (!isTurnNumber(turn)) return
    const idx = turnIndexFor(session, turn)
    const byTurn = indexBySession.get(session.id) ?? new Map<number, TurnIndex>()
    idx.eventCount += 1
    if (ev.type === 'step/end') {
      // 步计数（2026-09-01 主人定调 200 步触发）：step/end 是 harness 官方关闭步事件（session-stats 同口径）
      idx.steps = (idx.steps ?? 0) + 1
    } else if (ev.type === 'user/message') {
      idx.contextChars += userMessageText(ev.data).length
    } else if (ev.type === 'turn/end') {
      const nowIso = new Date().toISOString()
      idx.endAt = nowIso
      if (config.persistIndex) persistIndex(session, nowIso)
      maybeNotify(session, byTurn)
      // 压缩提醒（2026-09-14 主人定调默认关闭）：压缩已能轮内自办，不再需要催「先炼化再压缩」
      if (config.compactHintEnabled) maybeCompactHint(session, byTurn)
    } else if (ev.type === 'tool/call') {
      idx.toolCalls += 1
      const toolName = (ev.data as { name?: string }).name
      if (typeof toolName === 'string' && toolName.length > 0) knownTools.add(toolName)
    } else if (ev.type === 'tool/result') {
      if (ev.data.error !== undefined) idx.errors += 1
    } else if (ev.type === 'assistant/message') {
      const usage = ev.data.usage
      if (usage !== undefined) {
        const input = usage.inputTokens ?? 0
        const output = usage.outputTokens ?? 0
        // 主人 2026-08-24：不要「把上下文加在一起算」。旧实现 `idx.estTokens += input+output`
        // 把每次请求的完整上下文（usage.inputTokens 是整段上下文的 token 数，非增量）重复累加——
        // 一轮内多次请求会把同一份上下文重复计入，多轮下来严重虚高（实测 ~1163k）。
        // 修正：estTokens 记录该轮「最近一次请求的完整上下文大小」（上下文压力快照），赋值而非累加。
        idx.estTokens = input + output
        // 当前上下文占用 = 最新请求的完整输入 token（上下文压力判断用，不跨轮累加）
        contextPressureBySession.set(session.id, input)
      }
    } else if (ev.type === 'compaction/start') {
      // 压缩触发（此刻上下文最全）：计算炼化候选 → 打标记落盘（供压缩后炼化，单次压缩收益最大化）
      const byTurn2 = indexBySession.get(session.id)
      if (byTurn2 !== undefined && byTurn2.size > 0) {
        const candidates = selectCompactionCandidates(byTurn2.entries(), config.ctxSignalChars)
        const mark: CompactionMark = { at: new Date().toISOString(), compactionId: String((ev.data as { compactionId?: string }).compactionId ?? ''), candidates }
        marksBySession.set(session.id, mark)
        persistMarks(session, mark)
        console.log('[dsh-agent-memory-forge] 压缩标记', candidates.length + ' 候选 turn', session.id, new Date().toISOString())
      }
      // 压缩段重置（2026-08-23 修复）：压缩后上下文重置，本段起点 = 当前最大 turn，
      // hintState 清零让本段从 0 重新累计——不再被压缩前历史累计永久顶满（否则提醒永不再触发）
      const segmentStart = byTurn2 === undefined ? 0 : maxTurn(byTurn2.keys())
      segmentBySession.set(session.id, segmentStart)
      hintState.set(session.id, 0)
      // 压缩后上下文重置：当前上下文压力清零（否则旧压力继续顶满提醒——主人 2026-08-24 修正）
      contextPressureBySession.delete(session.id)
    }
  })

  /** 索引/标记落盘（IO 薄壳吞错——失败不影响采集主流程） */
  function persistIndex(session: { id: string; header?: { cwd?: string } }, nowIso: string): void {
    const cwd = session.header?.cwd
    if (cwd === undefined) return
    const byTurn = indexBySession.get(session.id)
    if (byTurn === undefined) return
    const payload = {
      sessionId: session.id,
      updatedAt: nowIso,
      turns: [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t),
      // 通知/提示状态一并落盘（重启不丢提醒节流——否则重启后可能重复提醒，主人 2026-08-21 强调）
      notify: notifyState.get(session.id) ?? null,
      hint: hintState.get(session.id) ?? null,
      // 压缩段起点落盘（重启不丢段边界——否则重启后段起点丢失、提醒统计错乱）
      segment: segmentBySession.get(session.id) ?? null,
    }
    writeJsonFile(skillIndexPath(cwd, session.id), payload)
  }

  function persistMarks(session: { id: string; header?: { cwd?: string } }, mark: CompactionMark): void {
    const cwd = session.header?.cwd
    if (cwd === undefined) return
    writeJsonFile(skillMarksPath(cwd, session.id), { sessionId: session.id, ...mark })
  }

  // 重启恢复：进程内索引/标记是内存态，web 重启即失——工具首次使用时从磁盘懒加载
  // （persistIndex 已落盘 <cwd>/.dsh/skill-forge-index-<sessionId>.json 与 skill-forge-marks-<sessionId>.json）
  function loadIndexFromDisk(session: { id: string; header?: { cwd?: string } }): Map<number, TurnIndex> | undefined {
    try {
      const cwd = session.header?.cwd
      if (cwd === undefined) return undefined
      const data = readJsonFile(skillIndexPath(cwd, session.id)) as {
        sessionId?: string
        turns?: TurnIndex[]
        notify?: unknown
        hint?: number
        segment?: number | null
      } | undefined
      if (data === undefined) return undefined
      if (data.sessionId !== session.id) return undefined
      // 恢复通知/提示节流状态（重启不丢提醒时机——否则阈值回退、可能重复提醒）
      // 2026-09-01 步数轨迁移 + 2026-09-05 膨胀修复：判据抽为 policy.migrateNotifyState（旧文件重算、已有记录沿用）
      notifyState.set(session.id, migrateNotifyState(data.turns, data.notify, config))
      if (data.hint !== undefined && data.hint !== null) hintState.set(session.id, data.hint)
      // 恢复压缩段起点（旧文件无 segment 时保持 0 = 全量统计，兼容历史语义）
      if (data.segment !== undefined && data.segment !== null) segmentBySession.set(session.id, data.segment)
      const map = new Map<number, TurnIndex>()
      for (const t of data.turns ?? []) {
        // 2026-09-30 防御：磁盘上已积累了大量带 `turn: null` 脏条目的历史文件（旧守卫放过 `null`）。
        // 只修采集侧清不走它们 ⇒ 读取侧必须同样过滤，否则重启后依旧炸 `skill_signals` 的输出校验。
        // 判据与采集侧一致：turn 必须是 number。
        if (!isTurnNumber(t?.turn)) continue
        map.set(t.turn, t)
      }
      return map
    } catch { return undefined }
  }

  function loadMarksFromDisk(session: { id: string; header?: { cwd?: string } }): CompactionMark | undefined {
    try {
      const cwd = session.header?.cwd
      if (cwd === undefined) return undefined
      const data = readJsonFile(skillMarksPath(cwd, session.id)) as ({ sessionId?: string } & CompactionMark) | undefined
      if (data === undefined) return undefined
      if (data.sessionId !== session.id) return undefined
      return { at: data.at, compactionId: data.compactionId, candidates: data.candidates }
    } catch { return undefined }
  }

  // 压缩前炼化提醒（主人 2026-08-17：单次压缩收益最大化——压缩前上下文最全，先炼化再压缩）
  // 感知：本压缩段轨迹累计估算 token 接近压缩阈值 → 提醒「先炼化再压缩」；节流（每个阈值段一次）
  // 2026-08-23 修复：
  // 1) 只统计本压缩段（segmentStart 之后）的累计——压缩后上下文重置，段累计从 0 重新积累，
  //    不再被压缩前历史累计（>1.5M）永久顶满导致节流吞掉后续提醒
  // 2) hintState 仅在 send 成功后推进——agent 未找到 / send 抛错都留日志且不推进状态，
  //    避免「状态显示已提醒但消息从未投递」的自我欺骗（旧版状态在 if 外无条件推进）
  // 3) reenter 根因（2026-08-23 实测日志）：turn/end 事件由 session.append('turn/end', ...) 同步发布，
  //    其回调内直接 agent.send → inbox.splice → session.append('agent/inbox/spliced', ...) 触发
  //    「session append cannot reenter while another append is being published」——所以每次 send 都抛错。
  //    memory 插件在 compaction/end 投递成功是因为该事件发布路径无此冲突。
  //    修复：setImmediate 延迟到当前 append 事务完成后投递（send 成功才推进状态）。
  function maybeCompactHint(session: { id: string }, byTurn: Map<number, TurnIndex>): void {
    // 主人 2026-08-24：上下文压力 = 当前上下文占用（最新请求完整输入 token），
    // 不是「把所有轮次的上下文加在一起」。旧实现 `total += t.estTokens` 跨轮累加虚高。
    const total = contextPressureBySession.get(session.id) ?? 0
    // 阈值 + 节流判据抽为纯函数（policy.decideCompactHint，回归测试覆盖边界）
    const decision = decideCompactHint({ total, lastHinted: hintState.get(session.id) ?? 0, threshold: config.compactHintTokens })
    if (decision.action === 'skip') return
    const agent = ctx.agents?.get(session.id as never)
    if (agent === undefined) {
      // 诊断：agent 未找到（不推进状态，下次 turn/end 重试）
      console.log('[dsh-agent-memory-forge] 压缩前提醒跳过：agent 未找到', session.id, 'segmentTotal', total, new Date().toISOString())
      return
    }
    // 计算当前候选数（供提示）
    const candidates = countCandidateTurns(byTurn.values(), config.ctxSignalChars)
    const text = buildCompactHintText({ total, candidates })
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'dsh-agent-memory-forge' } })
    // reenter 修复：延迟到当前 session.append 事务完成后投递
    setImmediate(() => {
      try {
        // next-step（主人 2026-08-25）：插话插到下一帧之前，而非等到下一回合结束才注入
        agent.send(message, 'next-step', true)
      } catch (err) {
        // 发送失败：不推进状态（下次 turn/end 重试），留日志定位
        console.log('[dsh-agent-memory-forge] 压缩前提醒发送失败', session.id, String(err), new Date().toISOString())
        return
      }
      hintState.set(session.id, decision.hintValue)
    })
  }

  // 炼化通知：轨迹达到阈值 → 信号送达（wakeup=true 到达即送达；炼化决策归爱丽丝）
  // 价值驱动（主人 2026-08-21：通知太频繁/时机不对）：本批必须含高价值轮
  // （报错/复杂工具链/大上下文）才通知——纯闲聊轮不打扰；无价值也推进阈值防反复检查
  // 2026-08-23 修复：notifiedCount 仅在 send 成功后推进——agent 未找到 / send 抛错
  // 留日志且不推进状态（旧版状态在 if 外无条件推进，造成「已通知但从未投递」的假象）
  // 2026-08-27 方案 B（主人定调）：复合触发——任一先达即检查，双轨独立推进。
  // 2026-09-01 主人定调：轮次轨改为**步数轨**（notifyAfterSteps=200）——step（一次完整思考+工具调用链）
  // 才是真实工作单元，一轮可含多步；计数点用 step/end（harness session-stats 官方口径）。
  function maybeNotify(session: { id: string }, byTurn: Map<number, TurnIndex>): void {
    const state = notifyState.get(session.id) ?? defaultNotifyState(config)
    // 阈值/价值/推进判据抽为纯函数（policy.decideNotify + advanceNotifyState，回归测试覆盖边界）
    const decision = decideNotify({ enabled: config.notifyEnabled, turns: [...byTurn.values()], state, cfg: config })
    if (decision.action === 'skip') return
    if (decision.action === 'silent') {
      // 无价值轮：双轨都推进（防止低价值会话反复检查空转）
      notifyState.set(session.id, decision.silentState)
      return
    }
    const agent = ctx.agents?.get(session.id as never) // SessionId branded type 断言
    if (agent === undefined) {
      // 诊断：agent 未找到（不推进状态，下次 turn/end 重试）
      console.log('[dsh-agent-memory-forge] 炼化通知跳过：agent 未找到', session.id, 'steps', decision.totalSteps, 'tools', decision.totalTools, new Date().toISOString())
      return
    }
    const text = buildNotifyText({
      turnCount: decision.turnCount,
      totalSteps: decision.totalSteps,
      totalTools: decision.totalTools,
      errorTurns: decision.errorTurns,
    })
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'dsh-agent-memory-forge' } })
    // reenter 修复（同 maybeCompactHint）：turn/end 回调内同步 agent.send 会触发 session.append reenter，
    // 延迟到当前 append 事务完成后投递；send 成功才推进状态
    setImmediate(() => {
      try {
        // next-step（主人 2026-08-25）：插话插到下一帧之前，而非等到下一回合结束才注入
        agent.send(message, 'next-step', true) // wakeup=true：到达即送达（不打断当前思维；忙则排队）
      } catch (err) {
        // 发送失败：不推进状态（下次 turn/end 重试），留日志定位
        console.log('[dsh-agent-memory-forge] 炼化通知发送失败', session.id, String(err), new Date().toISOString())
        return
      }
      notifyState.set(session.id, advanceNotifyState(state, decision.totalSteps, decision.totalTools, config, true))
    })
  }

  // DSH 0.1.6 适配：旧返回类型里手写的 `surface` / `events` 字段是 alpha.4 之前
  // Session 的遗留形状（本文件 535 行起已改经 seq + eventAt 读日志），字段已无人使用，
  // 且 0.1.6 的 Session 不再具备它们 → 收窄为实际所需的最小结构。
  function turnsOf(exec: ToolRunContext): {
    session: { id: string; header?: { cwd?: string } } | undefined
    byTurn: Map<number, TurnIndex>
  } {
    const session = exec.agent?.session
    let byTurn: Map<number, TurnIndex>
    if (session === undefined) {
      byTurn = new Map<number, TurnIndex>()
    } else {
      // 重启恢复：进程内索引丢失时从磁盘懒加载（web 重启不丢轨迹）
      byTurn = indexBySession.get(session.id) ?? loadIndexFromDisk(session) ?? new Map<number, TurnIndex>()
      indexBySession.set(session.id, byTurn)
    }
    return { session, byTurn }
  }

  /**
   * 把轮次标记为**废渣**（信号 / 候选 / 通知不再提示它们）。
   *
   * `skill_commit`（炼化后标记）与 `skill_waste`（只标记不炼化）共用——抽出来是因为
   * 原先它埋在 `skill_commit` 的闭包里，导致「想标记但不想产出」时无路可走（t-71fe865b）。
   * @param session - 目标会话（用于落盘索引）。
   * @param byTurn - 该会话的轮次索引（就地修改）。
   * @param turns - 要标记的 turn 列表。
   * @returns 本次**新**标记的轮数（已标记的不重复计）。
   */
  function markWastedTurns(
    session: { id: string; header?: { cwd?: string } },
    byTurn: Map<number, TurnIndex>,
    turns: readonly number[],
  ): number {
    let marked = 0
    for (const t of turns) {
      const idx = byTurn.get(t)
      if (idx !== undefined && !idx.wasted) {
        idx.wasted = true
        marked += 1
      }
    }
    if (marked > 0) persistIndex(session, new Date().toISOString())
    return marked
  }

  // ---------- 轨迹信号：memory_forge_signals ----------
  const signalsTool: ToolDefinition = defineTool({
    name: 'memory_forge_signals',
    deferLoading: true,
    description: '记忆熔炉信号（只读）：本会话轨迹轮次索引——每轮的事件数/工具调用数/报错数/估算 token。先看哪些轮值得沉淀，再用 memory_forge_extract 提取。优先把地图、状态、可复用经验写成记忆；只有稳定可执行的方法才另立技能。决策归爱丽丝。',
    parameters: {
      limit: { type: 'number', description: '返回最近 N 轮（缺省 20）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          turns: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                turn: { type: 'number', required: true },
                startAt: { type: 'string', required: true },
                endAt: { type: 'string' },
                eventCount: { type: 'number', required: true },
                toolCalls: { type: 'number', required: true },
                errors: { type: 'number', required: true },
                estTokens: { type: 'number', required: true },
                wasted: { type: 'boolean', description: '已沉淀或判定无需沉淀（不再提示）' },
              },
            },
            required: true,
          },
          stats: {
            type: 'object',
            additionalProperties: false,
            properties: {
              totalTurns: { type: 'number', required: true },
              totalTokens: { type: 'number', required: true },
              turnsWithErrors: { type: 'number', required: true },
            },
            required: true,
          },
          note: { type: 'string', required: true },
        },
      },
      render: (args, value) => {
        const list = value.turns.map((t: any) => `• turn ${t.turn} · ev ${t.eventCount} · tool ${t.toolCalls} · err ${t.errors} · ${Math.round((t.estTokens ?? 0) / 1000)}k${t.wasted ? ' [废]' : ''}`).join('\n')
        return [{ type: 'text', text: `记忆熔炉 · 轨迹信号 ${value.turns.length} 轮（共 ${value.stats.totalTurns}）——沉淀决策归爱丽丝\n${list}` }]
      },
    },
    async execute(args, exec) {
      const { byTurn } = turnsOf(exec)
      const limit = (args.limit as number | undefined) ?? 20
      const view = buildSignalsView(byTurn.entries(), limit)
      return {
        turns: view.turns,
        stats: view.stats,
        note: '按 turn 索引（完整事件在会话日志）。先问「这点以后是需要一张地图、一个当前状态，还是一套真会执行的方法？」——前两类写记忆，最后才考虑技能。',
      }
    },
  })



  // ---------- 压缩候选：memory_forge_marks ----------
  // 主人 2026-08-17：压缩触发时标记炼化候选（上下文最全时刻），压缩后按标记炼化——单次压缩收益最大化
  const marksTool: ToolDefinition = defineTool({
    name: 'memory_forge_marks',
    deferLoading: true,
    description: '记忆熔炉的压缩候选（只读）：最近一次压缩触发时标记的高价值 turn（含工具调用/报错/上下文规模特征）。压缩前上下文最全，适合先留下仍值得复用的地图、状态与教训。只读信号，决策归爱丽丝。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          at: { type: 'string', required: true },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                turn: { type: 'number', required: true },
                toolCalls: { type: 'number', required: true },
                errors: { type: 'number', required: true },
                contextChars: { type: 'number', required: true },
                estTokens: { type: 'number', required: true },
                wasted: { type: 'boolean', description: '已沉淀或判定无需沉淀（不再提示）' },
              },
            },
            required: true,
          },
          note: { type: 'string', required: true },
        },
      },
      render: (args, value) => {
        if (value.candidates.length === 0) return [{ type: 'text', text: value.note ?? '无候选' }]
        const list = value.candidates.map((c: any) => `• turn ${c.turn} · tool ${c.toolCalls} · err ${c.errors} · ${Math.round((c.estTokens ?? 0) / 1000)}k${c.wasted ? ' [已炼化]' : ''}`).join('\n')
        return [{ type: 'text', text: `压缩标记 @${value.at}：${value.candidates.length} 个炼化候选\n${list}` }]
      },
    },
    async execute(_args, exec) {
      const session = exec.agent?.session
      let mark = session === undefined ? undefined : marksBySession.get(session.id)
      if (mark === undefined && session !== undefined) {
        // 重启恢复：压缩标记进程内丢失时从磁盘懒加载
        mark = loadMarksFromDisk(session)
        if (mark !== undefined) marksBySession.set(session.id, mark)
      }
      if (mark === undefined) return { at: '', candidates: [], note: '无压缩标记（压缩后才有；压缩触发时会自动标记）' }
      return { at: mark.at, candidates: mark.candidates, note: '候选 = 压缩前高价值轨迹；memory_forge_extract 提取后按「地图 / 状态 / 可执行方法」分流。' }
    },
  })

  // ---------- 轨迹提取：memory_forge_extract ----------
  const extractTool: ToolDefinition = defineTool({
    name: 'memory_forge_extract',
    deferLoading: true,
    description: '记忆熔炉的轨迹提取（只读）：按 turn 范围从会话事件流提取事件序列（用户消息/模型动作/工具调用/结果与错误），供爱丽丝提炼。零模型调用。linkContext=true（缺省）时先呈现上下文特征，再呈现应对轨迹，帮助判断该沉淀的是地图、状态还是教训。',
    parameters: {
      startTurn: { type: 'number', required: true, description: '起始 turn' },
      endTurn: { type: 'number', description: '结束 turn（缺省=startTurn）' },
      maxChars: { type: 'number', description: '输出上限字符（缺省 20000，超长分段返回）' },
      linkContext: { type: 'boolean', description: '联动视图：开头输出上下文特征段（缺省 true）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          segments: { type: 'array', items: { type: 'string' }, required: true },
          turnCount: { type: 'number', required: true },
          eventCount: { type: 'number', required: true },
          contextChars: { type: 'number', description: '该范围用户输入总字符数（上下文规模）' },
          note: { type: 'string', required: true },
        },
      },
      render: (args, value) => {
        if (value.segments.length === 0) return [{ type: 'text', text: value.note ?? '无内容' }]
        return [{ type: 'text', text: value.segments.join('\n\n--- 分段 ---\n\n') }]
      },
    },
    async execute(args, exec) {
      // turnsOf 调用保持原样（副作用：懒加载磁盘索引进内存）
      const { session } = turnsOf(exec)
      if (session === undefined) return { segments: [], turnCount: 0, eventCount: 0, note: '无可用会话' }
      const start = args.startTurn as number
      const end = (args.endTurn as number | undefined) ?? start
      const maxChars = (args.maxChars as number | undefined) ?? 20000
      const linkContext = (args.linkContext as boolean | undefined) ?? true
      // 全量事件流提取（append-only 日志保留原始事件）：压缩只替换 surface 表层，
      // 原始事件仍在日志里——压缩标记的候选 turn 压缩后仍可提取
      // （原实现只遍历 surface.nodes，压缩后旧 turn 被替换出表层 → 提取失效，2026-08-21 修复）
      // alpha.4 适配（2026-09-06）：Session.events 已移除，改经 seq + eventAt 按需读日志。
      const sessionView = session as unknown as {
        seq: number
        eventAt(seq: number): ExtractEvent | undefined
      }
      const events: (ExtractEvent | undefined)[] = []
      for (let i = 0; i < sessionView.seq; i += 1) events.push(sessionView.eventAt(i))
      // 联动视图构建抽为纯函数（aggregate.buildExtractView，回归测试覆盖分段边界与脏事件）
      const view = buildExtractView({ events, start, end, maxChars, linkContext })
      return {
        segments: view.segments,
        turnCount: view.turnCount,
        eventCount: view.eventCount,
        contextChars: view.contextChars,
        note: '联动视图：上下文特征在前，应对轨迹在后。提炼地图与状态，不摘抄大段轨迹；成败与取舍归爱丽丝。',
      }
    },
  })

  /** memory_forge_waste：把已消化或不值得留的轨迹销账，不写任何资产。 */
  const wasteTool: ToolDefinition = defineTool({
    name: 'memory_forge_waste',
    deferLoading: true,
    description: '记忆熔炉销账（可写）：把指定轮次标为已处理，信号 / 候选 / 通知不再提示它们，不写任何记忆或技能。用于轨迹已由别处消化、或判断不值得长期保留。这是声明不是暂缓；标记后 memory_forge_signals 里该轮 wasted=true。',
    parameters: {
      turns: { type: 'array', items: { type: 'number' }, required: true, description: '要标记的 turn 列表' },
      reason: { type: 'string', description: '为什么标记（回显便于回溯）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          marked: { type: 'number', required: true, description: '本次**新**标记的轮数（已标记的不重复计）' },
          notFound: { type: 'array', items: { type: 'number' }, required: true, description: '索引里不存在的 turn（未标记）' },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: '已标记废渣 ' + String(value.marked) + ' 轮'
          + (value.notFound.length > 0 ? '（' + String(value.notFound.length) + ' 轮不在索引里，未标记）' : '')
          + '｜' + value.note,
      }],
    },
    async execute(args, exec) {
      const { session, byTurn } = turnsOf(exec)
      if (session === undefined) return { marked: 0, notFound: [], note: '无可用会话' }
      const turns = (args.turns as number[] | undefined) ?? []
      if (turns.length === 0) return { marked: 0, notFound: [], note: 'turns 为空——没有要标记的轮次' }
      const notFound = turns.filter((t) => !byTurn.has(t))
      const marked = markWastedTurns(session, byTurn, turns)
      return {
        marked,
        notFound,
        note: '只销账，不产出记忆、技能或台账；信号面不再提示这些轮'
          + (args.reason !== undefined ? '｜理由：' + String(args.reason) : ''),
      }
    },
  })

  // ---------- 记忆熔炉唯一写入口：memory_forge_commit ----------
  // 只把提炼后的记忆交给主记忆的 remember 工具：沿用它的校验、别名、情境、来源、
  // 敏感性与审计，不在这里维护第二套存储。绝不创建、覆盖或删除 SKILL.md。
  const commitTool: ToolDefinition = defineTool({
    name: 'memory_forge_commit',
    deferLoading: true,
    description: '记忆熔炉（可写）：把轨迹提炼成一条主记忆，经 remember 落库。优先记「地图」（东西在哪、归谁、从哪读、找谁）与「状态」（当前读数、已定决策、何时复查、什么会让它失效），其次是一句话教训；不摘抄整段轨迹，不把临时过程当长期知识。只写记忆，绝不写 SKILL.md。可执行的稳定方法若确实需要每轮自动进入技能目录，另行审核立技能，不由本工具代办。',
    parameters: {
      text: { type: 'string', required: true, description: '记忆正文（Markdown，首行自动作标题）。写可复用结论与去处，不贴大段原文或凭据。' },
      kind: { type: 'string', enum: ['fact', 'knowledge', 'episodic'], description: 'fact=当前地图/状态等事实（配稳定 key 可覆盖旧值）；knowledge=可复用知识；episodic=一次性经历。' },
      key: { type: 'string', description: '稳定键。会演进的同一张地图/同一项状态用同一 key（配 kind=fact）覆盖旧值，不另起重复条目；一次性经历不填。' },
      tags: { type: 'array', items: { type: 'string' }, description: '主题标签，便于回忆与归类（勿堆通用词）。' },
      aliases: { type: 'array', items: { type: 'string' }, description: '以后可能怎么问它的 4–8 个口语/同义说法。' },
      cue: { type: 'array', items: { type: 'string' }, description: '什么形状的处境该取出这条（写情境形状，不写本次专有事实）。' },
      watchFor: { type: 'array', items: { type: 'string' }, description: '什么新信息会让这条失效；没有则留空，不猜。' },
      grounding: { type: 'string', enum: ['established', 'proposed', 'scoped', 'rejected'], description: '与主人是否已共同建立；自己提出未获回应必须是 proposed，不确定则留空。' },
      provenance: { type: 'string', enum: ['master', 'web', 'self', 'measured'], description: '信息来源：主人说的 / 外部资料 / 我推的 / 我实测的；不确定则留空，禁默认值。' },
      subject: { type: 'string', enum: ['self', 'master'], description: '关于我或关于主人；通用技术知识不填。' },
      memType: { type: 'string', enum: ['episodic', 'semantic', 'procedural', 'profile', 'project', 'relational', 'operational'], description: '馆藏分类：地图多为 semantic，当前运行/环境状态多为 operational，项目进度为 project；不明确则留空。' },
      space: { type: 'string', enum: ['personal', 'project', 'domain', 'system'], description: '归属疆域：个人 / 项目 / 领域 / 系统运行环境；不明确则留空。' },
      scope: { type: 'string', description: '存储作用域；缺省沿用主记忆路由，不随意指定 global。' },
      reviewAfter: { type: 'string', description: '该重看这份地图/状态的日期（YYYY-MM-DD 或 +Nd）；到期不等于作废。' },
      validAfter: { type: 'string', description: '这条结论从何时成立（不是何时记下）；不确定留空。' },
      expiry: { type: 'string', description: '有明确失效时刻才填，过期不代表已归档。' },
      occurredAt: { type: 'string', description: '所记事件/状态实际发生的时刻；不确定留空，不等于写入时刻。' },
      project: { type: 'string', description: '项目标记；通用知识留空，不给自动判定机会乱盖。' },
      taskId: { type: 'string', description: '来自具体项目任务时才填，必须同时有 project。' },
      turns: { type: 'array', items: { type: 'number' }, description: '本次已消化的 turn；只在该条成功写入后标为已处理，后续信号不再重复提醒。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          written: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          action: { type: 'string', required: true },
          note: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.written ? ('记忆已' + (value.action === 'created' ? '创建' : value.action === 'updated' ? '更新' : '合并') + '：' + value.id + '\n' + value.note) : value.note,
      }],
    },
    async execute(args, exec) {
      const text = String(args.text ?? '').trim()
      if (text.length === 0) return { written: false, id: '', action: '', note: '未写入：text 不能为空。' }
      const rememberTool = ctx.tools.get('remember') as { execute?: (input: Record<string, unknown>, exec: ToolRunContext) => Promise<unknown> } | undefined
      if (rememberTool === undefined || typeof rememberTool.execute !== 'function') {
        return { written: false, id: '', action: '', note: '未写入：主记忆的 remember 工具当前不可用；不能把未落库说成成功。' }
      }
      const input: Record<string, unknown> = { text }
      const fields = ['kind', 'key', 'tags', 'aliases', 'cue', 'watchFor', 'grounding', 'provenance', 'subject', 'memType', 'space', 'scope', 'reviewAfter', 'validAfter', 'expiry', 'occurredAt', 'project', 'taskId']
      for (const field of fields) {
        const value = (args as Record<string, unknown>)[field]
        if (value !== undefined && value !== '') input[field] = value
      }
      let result: unknown
      try {
        result = await rememberTool.execute(input, exec)
      } catch (err) {
        return { written: false, id: '', action: '', note: '未写入主记忆：' + (err instanceof Error ? err.message : String(err)) }
      }
      const r = result as { id?: unknown; action?: unknown; sourceNotice?: unknown; sensitivityNotice?: unknown } | undefined
      if (r === undefined || typeof r.id !== 'string' || r.id === '' || typeof r.action !== 'string') {
        return { written: false, id: '', action: '', note: '未确认落库：主记忆没有返回有效 id/action，轨迹不销账。' }
      }
      const turns = (args.turns as number[] | undefined) ?? []
      const marked = turns.length > 0 ? markWastedTurns(exec.agent?.session as { id: string; header?: { cwd?: string } }, indexBySession.get(exec.agent?.session?.id ?? '') ?? new Map(), turns) : 0
      const warnings = [...(Array.isArray(r.sourceNotice) ? r.sourceNotice.map(String) : []), ...(Array.isArray(r.sensitivityNotice) ? r.sensitivityNotice.map(String) : [])]
      return {
        written: true,
        id: r.id,
        action: r.action,
        note: '来源是主记忆 ' + r.id + '；只写记忆，未写技能。'
          + (turns.length > 0 ? '已声明 ' + turns.length + ' 轮，本次新标记 ' + marked + ' 轮为已处理。' : '')
          + (warnings.length > 0 ? '\n⚠ ' + warnings.join('\n⚠ ') : ''),
      }
    },
  })

  ctx.tools.register(signalsTool)
  ctx.tools.register(marksTool)
  ctx.tools.register(extractTool)
  ctx.tools.register(commitTool)
  ctx.tools.register(wasteTool)
  ctx.logger('dsh-agent-memory-forge').info('ready（memory_forge_signals / memory_forge_marks / memory_forge_extract / memory_forge_commit / memory_forge_waste 已注册——轨迹默认沉淀为记忆，技能需单独判断）')
}
