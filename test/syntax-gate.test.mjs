// dsh-syntax-gate 单测：不用宿主，假 ctx 抓两个钩子后直接喂 payload。
// 跑法：node --test（本目录）或 node --test test/syntax-gate.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  extractPatchPaths,
  extractPath,
  extractPaths,
  failText,
  kindOf,
  name,
  normalizeConfig,
  runSyntaxCheck,
  shouldCheck,
  summarizeError,
} from '../lib/index.js'

const dir = mkdtempSync(join(tmpdir(), 'syntax-gate-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const good = join(dir, 'good.mjs')
writeFileSync(good, 'export const ok = 1\n')
const bad = join(dir, 'bad.mjs')
writeFileSync(bad, 'export const = 1\n')
const badJson = join(dir, 'bad.json')
writeFileSync(badJson, '{"a": }')
const goodJson = join(dir, 'good.json')
writeFileSync(goodJson, '{"a": 1}')
const badPy = join(dir, 'bad.py')
writeFileSync(badPy, 'def f(:\n')
const goodPy = join(dir, 'good.py')
writeFileSync(goodPy, 'def f():\n    return 1\n')
const badInNodeModules = join(dir, 'node_modules', 'dep', 'bad.mjs')
mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
writeFileSync(badInNodeModules, 'export const = 1\n')

function harness(rawConfig) {
  const handlers = []
  const logs = []
  const ctx = {
    on(event, handler) {
      handlers.push({ event, handler })
    },
    logger: { warn: (message) => logs.push(message) },
  }
  apply(ctx, rawConfig)
  const byEvent = (event) => handlers.filter((h) => h.event === event)
  const result = async (exec) => {
    for (const h of byEvent('tools/result')) await h.handler(exec)
  }
  const step = (payload, decision = { kind: 'enter', messages: [] }) => {
    const last = byEvent('agent/pre-step')
    assert.equal(last.length, 1)
    let pass = false
    return last[0].handler(payload, async () => {
      pass = true
      return decision
    }).then((out) => {
      assert.equal(pass, true)
      return out
    })
  }
  return { result, step, logs, handlers }
}

const agent = { session: { id: 'session-x', header: { origin: undefined, delegationDepth: 0 } } }
const enterPayload = { agent, turn: 1, step: 2, signal: undefined }

test('坏文件 → 下一步注入一条带路径与错误的用户消息，再下一步清空', async () => {
  const { result, step } = harness()
  await result({ name: 'write', arguments: { file_path: bad } })
  const first = await step(enterPayload)
  assert.equal(first.messages.length, 1)
  const [message] = first.messages
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, name)
  assert.match(message.content[0].text, /语法闸门/)
  assert.match(message.content[0].text, new RegExp(bad.replace(/\\/g, '\\\\')))
  assert.match(message.content[0].text, /Unexpected|SyntaxError/)
  const second = await step(enterPayload)
  assert.equal(second.messages.length, 0)
})

test('好文件不产生任何消息', async () => {
  const { result, step } = harness()
  await result({ name: 'write', arguments: { file_path: good } })
  assert.equal((await step(enterPayload)).messages.length, 0)
})

test('edit 同样校验；read 之类的工具完全不看', async () => {
  const edited = harness()
  await edited.result({ name: 'edit', arguments: { file_path: bad } })
  assert.equal((await edited.step(enterPayload)).messages.length, 1)

  const read = harness()
  await read.result({ name: 'read', arguments: { file_path: bad } })
  assert.equal((await read.step(enterPayload)).messages.length, 0)
})

test('JSON / Python 也查，坏 JSON 与坏 .py 都会被拦下', async () => {
  const h = harness()
  await h.result({ name: 'write', arguments: { file_path: badJson } })
  await h.result({ name: 'write', arguments: { file_path: badPy } })
  const decision = await h.step(enterPayload)
  const text = decision.messages.map((m) => m.content[0].text).join('\n')
  assert.match(text, /bad\.json/)
  assert.match(text, /bad\.py/)
})

test('node_modules 里的文件跳过（不查也不报）', async () => {
  const h = harness()
  await h.result({ name: 'write', arguments: { file_path: badInNodeModules } })
  assert.equal((await h.step(enterPayload)).messages.length, 0)
})

test('同一路径只留最新一条，队列有上限', async () => {
  const h = harness({ maxQueued: 2 })
  const files = []
  for (let i = 0; i < 4; i += 1) {
    const f = join(dir, `q${i}.mjs`)
    writeFileSync(f, 'export const = 1\n')
    files.push(f)
    await h.result({ name: 'write', arguments: { file_path: f } })
  }
  const decision = await h.step(enterPayload)
  const text = decision.messages[0].content[0].text
  // maxQueued=2 → 只留最后两条；注入最多 3 条
  assert.match(text, /q3\.mjs/)
  assert.match(text, /q2\.mjs/)
  assert.doesNotMatch(text, /q0\.mjs/)
  assert.equal((await h.step(enterPayload)).messages.length, 0)
})

test('abort 与 reject 时原样透传、不注入', async () => {
  const aborted = harness()
  await aborted.result({ name: 'write', arguments: { file_path: bad } })
  const withAbort = await aborted.step({ ...enterPayload, signal: { aborted: true } })
  assert.equal(withAbort.messages.length, 0)

  const rejected = harness()
  await rejected.result({ name: 'write', arguments: { file_path: bad } })
  const out = await rejected.step(enterPayload, { kind: 'reject' })
  assert.equal(out.kind, 'reject')
})

test('过期条目被丢弃（ttlMs 设成 1 毫秒）', async () => {
  const h = harness({ ttlMs: 1 })
  await h.result({ name: 'write', arguments: { file_path: bad } })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal((await h.step(enterPayload)).messages.length, 0)
})

test('enabled=false 不注册任何钩子', () => {
  const ctx = { on() { throw new Error('不应注册钩子') }, logger: { warn() {} } }
  apply(ctx, { enabled: false })
})

test('apply_patch 也校验：多文件里坏文件报、好文件不报', async () => {
  const h = harness()
  const patch = [
    '*** Begin Patch',
    `*** Update File: ${good}`,
    '@@',
    '+export const ok = 2',
    `*** Add File: ${bad}`,
    '+export const = 1',
    '*** End Patch',
  ].join('\n')
  await h.result({ name: 'apply_patch', arguments: { patch } })
  const decision = await h.step(enterPayload)
  assert.equal(decision.messages.length, 1)
  const text = decision.messages[0].content[0].text
  assert.match(text, /bad\.mjs/)
  assert.doesNotMatch(text, /good\.mjs/)
})

test('apply_patch 抽路径：Update / Add / Delete / Move 都认，抽不到时跳过', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: a.mjs',
    '*** Add File: b.py',
    '*** Delete File: c.json',
    '*** Move to: d.mjs',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(extractPatchPaths({ name: 'apply_patch', arguments: { patch } }), ['a.mjs', 'b.py', 'c.json', 'd.mjs'])
  assert.deepEqual(extractPatchPaths({ name: 'apply_patch', arguments: {} }), [])
  assert.deepEqual(extractPaths({ name: 'apply_patch', arguments: { patch: '*** Update File: e.mjs' } }), ['e.mjs'])
  assert.deepEqual(extractPaths({ name: 'apply_patch', arguments: 'not json' }), [])
  assert.deepEqual(extractPaths({ name: 'read', arguments: { file_path: 'a.mjs' } }), [])
})

test('工具函数：路径提取 / 扩展名 / 错误摘要 / 配置归一', async () => {
  assert.equal(extractPath({ name: 'write', arguments: { file_path: 'a.mjs' } }), 'a.mjs')
  assert.equal(extractPath({ name: 'write', arguments: '{"file_path":"b.json"}' }), 'b.json')
  assert.equal(extractPath({ name: 'write', arguments: 'not json' }), '')
  assert.equal(extractPath({}), '')

  assert.equal(kindOf('x.mjs'), 'node')
  assert.equal(kindOf('x.PY'), 'python')
  assert.equal(kindOf('x.md'), '')

  assert.match(summarizeError('header\nSyntaxError: bad token\n  at x'), /SyntaxError/)
  assert.equal(summarizeError(''), '未知错误')

  assert.equal(normalizeConfig({ maxQueued: 2 }).maxQueued, 2)
  assert.equal(normalizeConfig({ maxQueued: -1 }).maxQueued, 5)
  assert.equal(normalizeConfig('nope').enabled, true)
  assert.equal(normalizeConfig({ enabled: false }).enabled, false)
  assert.deepEqual(normalizeConfig({ skipDirs: ['tmp'] }).skipDirs, ['tmp'])

  assert.equal((await runSyntaxCheck(goodJson)).ok, true)
  assert.equal((await runSyntaxCheck(badJson)).ok, false)
  assert.equal((await runSyntaxCheck(good)).ok, true)
  assert.equal((await runSyntaxCheck(bad)).ok, false)
  assert.equal(shouldCheck(good, normalizeConfig()), true)
  assert.equal(shouldCheck(badInNodeModules, normalizeConfig()), false)
  assert.equal(shouldCheck(join(dir, 'missing.mjs'), normalizeConfig()), false)

  assert.match(failText([{ path: 'a.mjs', error: 'boom' }]), /a\.mjs：boom/)
})
