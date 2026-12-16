/**
 * 真实事件契约回归（2026-12-16）。
 *
 * 宿主 `user/message` 的 data 是 UserMessage 本身：顶层 content/source/role/id，没有 turn，
 * 也没有嵌套 message。轮次来自同一日志流中带有限数值 turn 的事件（turn/start、step/start、
 * assistant/message、turn/end 等）。下面夹具按原始日志实测形状构造，不再附加宿主不存在的包装。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const CONFIG = {
  persistIndex: true, notifyEnabled: false, notifyAfterSteps: 200, notifyAfterTools: 200,
  ctxSignalChars: 800, compactHintTokens: 300000, compactHintEnabled: false,
}

function harness() {
  const tools = new Map()
  const listeners = new Map()
  const ctx = {
    on(name, fn) { listeners.set(name, fn); return () => {} },
    tools: {
      register(tool) { tools.set(tool.name, tool) },
      get(name) { return name === 'remember' ? { execute: async () => ({ id: 'm1', action: 'created' }) } : tools.get(name) },
    },
    agents: { get() { return undefined } },
    logger() { return { info() {}, warn() {}, error() {} } },
  }
  apply(ctx, CONFIG)
  return { tools, listeners }
}

let nextId = 0
const user = (text, sourceKind = 'user') => ({
  type: 'user/message',
  data: { id: 'msg-' + String(++nextId), role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] },
})
const emit = (listeners, session, event) => listeners.get('session/event')(session, event)
const readDisk = (dir, id) => JSON.parse(readFileSync(join(dir, '.dsh', 'memory-forge-index-' + id + '.json'), 'utf8'))
const chars = text => text.length

test('真实契约：无 turn 的 user/message 归当前轮，顶层 content 计入统计并可提取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-real-'))
  try {
    const { tools, listeners } = harness()
    const session = { id: 's-real-single', header: { cwd: dir } }
    const log = []
    const send = event => { log.push(event); emit(listeners, session, event) }
    const human = '真实用户输入：检查熔炉'
    const injected = 'runtime context only'
    send({ type: 'turn/start', data: { turn: 7 } })
    send(user(human))
    send(user(injected, 'runtime-context'))
    send({ type: 'tool/call', data: { turn: 7, name: 'read', arguments: '{}' } })
    send({ type: 'turn/end', data: { turn: 7, reason: 'completed' } })

    const idx = readDisk(dir, session.id).turns.find(t => t.turn === 7)
    assert.equal(idx.contextChars, chars(human) + chars(injected), '两条真实 user/message 的顶层文本都应计入第 7 轮')
    assert.equal(idx.eventCount, 5, '两条 user/message 必须进入索引，而不是在缺 turn 时先被丢弃')
    assert.equal(idx.toolCalls, 1)

    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const view = await tools.get('memory_forge_extract').execute({ startTurn: 7, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    assert.equal(view.contextChars, chars(human) + chars(injected))
    assert.equal(view.eventCount, 5)
    const rendered = view.segments.join('\n')
    assert.ok(rendered.includes('[上下文特征] ' + human), '真实用户文本必须进入上下文特征段')
    assert.ok(rendered.includes('[上下文特征] ' + injected), '同一 user-role 表面上的注入上下文也按既有口径计入')
    assert.ok(rendered.includes('[tool-call] read({})'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('真实契约：连续多轮按最近观测到的数值轮次归属，提取范围不串轮', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-turns-'))
  try {
    const { tools, listeners } = harness()
    const session = { id: 's-real-turns', header: { cwd: dir } }
    const log = []
    const send = event => { log.push(event); emit(listeners, session, event) }
    const first = '第一轮正文'
    const second = '第二轮正文'
    send({ type: 'turn/start', data: { turn: 1 } })
    send(user(first))
    send({ type: 'tool/call', data: { turn: 1, name: 'first_tool', arguments: '{}' } })
    send({ type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    send({ type: 'turn/start', data: { turn: 2 } })
    send(user(second))
    send({ type: 'step/start', data: { turn: 2, step: 0 } })
    send({ type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '好的' }] }, usage: { inputTokens: 12, outputTokens: 3 } } })
    send({ type: 'turn/end', data: { turn: 2, reason: 'completed' } })

    const turns = readDisk(dir, session.id).turns
    assert.equal(turns.find(t => t.turn === 1).contextChars, chars(first))
    assert.equal(turns.find(t => t.turn === 2).contextChars, chars(second))
    assert.equal(turns.find(t => t.turn === 2).eventCount, 5, '轮内一条无 turn 的用户消息也计入事件数')
    assert.equal(turns.find(t => t.turn === 2).estTokens, 15)

    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const view = await tools.get('memory_forge_extract').execute({ startTurn: 2, endTurn: 2, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    assert.equal(view.contextChars, chars(second), '提取第 2 轮不得带入第 1 轮的用户文本')
    const rendered = view.segments.join('\n')
    assert.ok(rendered.includes('[上下文特征] ' + second))
    assert.ok(!rendered.includes(first))
    assert.ok(!rendered.includes('first_tool'), '第 1 轮工具轨迹必须被范围排除')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('边界：尚无轮次上下文时只暂存不伪造轮次；遇到首个数值轮次后归属', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-no-turn-'))
  try {
    const { tools, listeners } = harness()
    const session = { id: 's-real-unknown-turn', header: { cwd: dir } }
    const early = '先到的消息，尚无轮次上下文'
    const later = '有归属后'
    const log = []
    const send = event => { log.push(event); emit(listeners, session, event) }
    send(user(early))
    const sessionView0 = { ...session, seq: log.length, eventAt: i => log[i] }
    assert.deepEqual((await tools.get('memory_forge_signals').execute({}, { agent: { session: sessionView0 } })).turns, [], '未观测到数值轮次时不得伪造轮次 0 或 NaN')
    send({ type: 'turn/start', data: { turn: 4 } })
    send(user(later))
    send({ type: 'turn/end', data: { turn: 4, reason: 'completed' } })
    const turns = readDisk(dir, session.id).turns
    assert.deepEqual(turns.map(t => t.turn), [4])
    assert.equal(turns[0].contextChars, chars(early) + chars(later), '首轮到达后才把暂存消息归给该轮')
    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const view = await tools.get('memory_forge_extract').execute({ startTurn: 4, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    assert.equal(view.eventCount, turns[0].eventCount, '实时索引与提取的事件数必须一致')
    assert.equal(view.contextChars, turns[0].contextChars, '首条早到 user/message 在两种读数中都必须归给首个到达的数值轮次')
    assert.ok(view.segments.join('\n').includes(early))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('真实边界：turn/end 后、下一轮开始前的压缩检查点归下一轮，不污染上一轮', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-between-'))
  try {
    const { tools, listeners } = harness()
    const session = { id: 's-real-between', header: { cwd: dir } }
    const log = []
    const send = event => { log.push(event); emit(listeners, session, event) }
    const first = '第一轮输入'
    const checkpoint = '[压缩检查点] 上一段对话摘要，下一轮可见'
    const second = '第二轮输入'
    send({ type: 'turn/start', data: { turn: 1 } })
    send(user(first))
    send({ type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    // 原始日志实测：检查点写在 turn/end 后、下一轮 turn/start 前，data.turn 为 null/缺省。
    send({ type: 'compaction/start', data: { turn: null, compactionId: 'c1' } })
    send(user(checkpoint, 'compact-checkpoint'))
    send({ type: 'compaction/end', data: { turn: null, compactionId: 'c1' } })
    send({ type: 'turn/start', data: { turn: 2 } })
    send(user(second))
    send({ type: 'turn/end', data: { turn: 2, reason: 'completed' } })

    const turns = readDisk(dir, session.id).turns
    const firstTurn = turns.find(t => t.turn === 1)
    const secondTurn = turns.find(t => t.turn === 2)
    assert.equal(firstTurn.contextChars, chars(first), '第 1 轮不得吞入结束后才写入的检查点')
    assert.equal(firstTurn.eventCount, 3)
    assert.equal(secondTurn.contextChars, chars(checkpoint) + chars(second), '检查点归入下一轮并计入其上下文规模')
    assert.equal(secondTurn.eventCount, 4, '检查点 + 第 2 轮 turn/start + 用户输入 + turn/end')

    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const extract = turn => tools.get('memory_forge_extract').execute({ startTurn: turn, endTurn: turn, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    const one = await extract(1)
    assert.equal(one.contextChars, chars(first))
    assert.ok(one.segments.join('\n').includes(first))
    assert.ok(!one.segments.join('\n').includes(checkpoint))
    const two = await extract(2)
    assert.equal(two.contextChars, chars(checkpoint) + chars(second))
    assert.ok(two.segments.join('\n').includes(checkpoint))
    assert.ok(two.segments.join('\n').includes(second))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('边界：轮结束后的尾随 user-role 消息若没有下一轮可归属，不倒记也不计入提取', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-tail-'))
  try {
    const { tools, listeners } = harness()
    const session = { id: 's-real-tail', header: { cwd: dir } }
    const log = []
    const send = event => { log.push(event); emit(listeners, session, event) }
    const body = '已结束轮次的输入'
    const tail = '结束后暂存、尚无可归属轮次的消息'
    send({ type: 'turn/start', data: { turn: 3 } })
    send(user(body))
    send({ type: 'turn/end', data: { turn: 3, reason: 'completed' } })
    send(user(tail, 'compact-checkpoint'))
    const persisted = readDisk(dir, session.id).turns.find(t => t.turn === 3)
    assert.equal(persisted.contextChars, chars(body))
    assert.equal(persisted.eventCount, 3)
    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const view = await tools.get('memory_forge_extract').execute({ startTurn: 3, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    assert.equal(view.contextChars, chars(body))
    assert.ok(!view.segments.join('\n').includes(tail))
    const signals = await tools.get('memory_forge_signals').execute({}, { agent: { session: sessionView } })
    assert.deepEqual(signals.turns.map(t => t.turn), [3], '暂存消息不得伪造新轮次')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('重载边界：新插件实例在首个事件即轮间压缩时，实时索引与全量提取仍一致归下一轮', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-reload-'))
  try {
    const session = { id: 's-reload-boundary', header: { cwd: dir } }
    const log = []
    const before = harness()
    const sendBefore = event => { log.push(event); emit(before.listeners, session, event) }
    const old = '重载前的输入'
    sendBefore({ type: 'turn/start', data: { turn: 7 } })
    sendBefore(user(old))
    sendBefore({ type: 'turn/end', data: { turn: 7, reason: 'completed' } })
    assert.equal(readDisk(dir, session.id).turns.find(t => t.turn === 7).contextChars, chars(old))

    // 新 apply 实例只有空内存，磁盘已有 turn 7；首个事件是轮间独立压缩，随后才是 turn 8。
    const after = harness()
    const sendAfter = event => { log.push(event); emit(after.listeners, session, event) }
    const checkpoint = '[压缩检查点] 新进程尚未见过任何轮次事件时写入的摘要'
    const next = '重载后的下一轮输入'
    sendAfter({ type: 'compaction/start', data: { turn: null, compactionId: 'c-reload' } })
    sendAfter(user(checkpoint, 'compact-checkpoint'))
    sendAfter({ type: 'compaction/end', data: { turn: null, compactionId: 'c-reload' } })
    sendAfter({ type: 'turn/start', data: { turn: 8 } })
    sendAfter(user(next))
    sendAfter({ type: 'turn/end', data: { turn: 8, reason: 'completed' } })

    const disk = readDisk(dir, session.id).turns
    const oldTurn = disk.find(t => t.turn === 7)
    const newTurn = disk.find(t => t.turn === 8)
    assert.equal(oldTurn.contextChars, chars(old), '重载后的检查点不得回写已结束的旧轮')
    assert.equal(newTurn.contextChars, chars(checkpoint) + chars(next), '新实例应把检查点归给随后开始的第 8 轮')
    const sessionView = { ...session, seq: log.length, eventAt: i => log[i] }
    const view = await after.tools.get('memory_forge_extract').execute({ startTurn: 8, endTurn: 8, maxChars: 20000, linkContext: true }, { agent: { session: sessionView } })
    assert.equal(view.contextChars, newTurn.contextChars, '实时索引与全量日志提取不得在重载边界分叉')
    assert.ok(view.segments.join('\n').includes(checkpoint))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
