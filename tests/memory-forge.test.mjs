import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const CONFIG = {
  persistIndex: true, notifyEnabled: false, notifyAfterSteps: 200, notifyAfterTools: 200,
  ctxSignalChars: 800, compactHintTokens: 300000, compactHintEnabled: false,
  mirrorCheckScript: '',
}

function harness(remember) {
  const tools = new Map()
  const listeners = new Map()
  const ctx = {
    on(name, fn) { listeners.set(name, fn); return () => {} },
    tools: {
      register(tool) { tools.set(tool.name, tool) },
      get(name) { return name === 'remember' ? { execute: remember } : tools.get(name) },
    },
    agents: { get() { return undefined } },
    logger() { return { info() {} } },
  }
  apply(ctx, CONFIG)
  return { tools, listeners }
}

test('只注册记忆熔炉五个工具，不暴露旧技能写入入口', () => {
  const { tools } = harness(async () => ({ id: 'm1', action: 'created' }))
  assert.deepEqual([...tools.keys()].sort(), [
    'memory_forge_commit', 'memory_forge_extract', 'memory_forge_marks', 'memory_forge_signals', 'memory_forge_waste',
  ])
  const commit = tools.get('memory_forge_commit')
  assert.ok(commit.description.includes('绝不写 SKILL.md'))
  assert.ok(!JSON.stringify([...tools.values()].map((t) => [t.name, t.description])).match(/skill_commit|skill_signals|skill_extract|skill_marks|skill_waste/))
})

test('提交只委托主记忆 remember：结构化字段原样传入且不写技能文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-commit-'))
  try {
    let called = null
    const { tools } = harness(async (args, exec) => { called = { args, exec }; return { id: 'mem-42', action: 'updated', sourceNotice: ['缺 provenance'] } })
    const commit = tools.get('memory_forge_commit')
    const exec = { agent: { session: { id: 's1', header: { cwd: dir } } } }
    const a = {
      text: '地图：插件配置在哪\n只记稳定坐标与读取入口。', kind: 'fact', key: 'map:forge-test',
      tags: ['地图', '测试'], aliases: ['东西在哪', '去哪改'], cue: ['要改一个本地插件前'],
      watchFor: ['目录改名'], provenance: 'measured', memType: 'semantic', space: 'system', reviewAfter: '+30d',
    }
    const out = await commit.execute(a, exec)
    assert.equal(out.written, true)
    assert.equal(out.id, 'mem-42')
    assert.equal(out.action, 'updated')
    assert.deepEqual(called.args, a)
    assert.equal(called.exec, exec)
    assert.ok(out.note.includes('只写记忆，未写技能'))
    assert.ok(out.note.includes('缺 provenance'))
    assert.equal(existsSync(join(dir, '.agents')), false)
    assert.equal(existsSync(join(dir, 'SKILL.md')), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('remember 抛错或无有效回执：报告未写入且不销账', async () => {
  for (const remember of [async () => { throw new Error('库已满') }, async () => ({ error: 'x' })]) {
    const dir = mkdtempSync(join(tmpdir(), 'memory-forge-fail-'))
    try {
      const { tools, listeners } = harness(remember)
      const session = { id: 's-fail', header: { cwd: dir } }
      listeners.get('session/event')(session, { type: 'tool/call', data: { turn: 8, name: 'x' } })
      const out = await tools.get('memory_forge_commit').execute({ text: '状态：不应被写入', turns: [8] }, { agent: { session } })
      assert.equal(out.written, false)
      assert.match(out.note, /未写入|未确认落库/)
      assert.equal(existsSync(join(dir, '.dsh', 'memory-forge-index-s-fail.json')), false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('成功写入后才把声明的轮次销账，并持久化到记忆熔炉索引', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-forge-mark-'))
  try {
    const { tools, listeners } = harness(async () => ({ id: 'mem-7', action: 'created' }))
    const session = { id: 's-mark', header: { cwd: dir } }
    listeners.get('session/event')(session, { type: 'tool/call', data: { turn: 7, name: 'x' } })
    const out = await tools.get('memory_forge_commit').execute({ text: '状态：已覆盖', turns: [7] }, { agent: { session } })
    assert.equal(out.written, true)
    assert.match(out.note, /新标记 1 轮/)
    const file = join(dir, '.dsh', 'memory-forge-index-s-mark.json')
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(disk.turns.find((t) => t.turn === 7).wasted, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
