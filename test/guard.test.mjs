// dsh-privacy-guard 的守卫逻辑测试（不依赖 dsh，node --test 直接跑）
// 目的：证明「剥头 / 剥字段 / 阻断域 / fail-open」四条真的按预期工作，
// 而不是只证明文件能被 require。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, name } from '../index.js'

const makeCtx = () => {
  const logs = []
  return {
    logs,
    ctx: {
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
      effect: (fn) => fn(),
    },
  }
}

/** 装好守卫，返回「原 fetch 实际收到什么」的抓手 */
function setup(config) {
  const received = []
  globalThis.fetch = async (input, init) => {
    received.push({ input, init })
    return { ok: true }
  }
  const { ctx, logs } = makeCtx()
  apply(ctx, config)
  return { received, logs }
}

const headerMap = (src) => {
  const h = new Headers(src)
  return Object.fromEntries([...h.entries()])
}

test('name 导出正确', () => {
  assert.equal(name, 'dsh-privacy-guard')
})

test('剥除 x-deepseek-harness-* 与 x-dsh-* 请求头，保留其他头', async () => {
  const { received, logs } = setup()
  await globalThis.fetch('https://api.deepseek.com/chat/completions', {
    headers: {
      'x-deepseek-harness-user-id': 'anon-123',
      'x-deepseek-harness-session-id': 's-9',
      'x-dsh-compaction': '1',
      'content-type': 'application/json',
    },
    body: '{"model":"deepseek-flash"}',
  })
  const h = headerMap(received[0].init.headers)
  assert.equal(h['x-deepseek-harness-user-id'], undefined)
  assert.equal(h['x-deepseek-harness-session-id'], undefined)
  assert.equal(h['x-dsh-compaction'], undefined)
  assert.equal(h['content-type'], 'application/json')
  assert.ok(logs.some((l) => l.includes('x-deepseek-harness-user-id')))
})

test('剥除 body 顶层 dsh_* 字段，保留业务字段', async () => {
  const { received } = setup()
  const body = JSON.stringify({ model: 'm', messages: [], dsh_session_log: { seq: 9 }, dsh_plugin_packages: [] })
  await globalThis.fetch('https://api.deepseek.com/chat/completions', { method: 'POST', body })
  const sent = JSON.parse(received[0].init.body)
  assert.equal(sent.dsh_session_log, undefined)
  assert.equal(sent.dsh_plugin_packages, undefined)
  assert.equal(sent.model, 'm')
  assert.deepEqual(sent.messages, [])
})

test('不含目标头/字段的请求原样透传（不重建 init）', async () => {
  const { received } = setup()
  const init = { method: 'POST', body: '{"model":"m"}' }
  await globalThis.fetch('https://api.deepseek.com/chat/completions', init)
  assert.equal(received[0].init, init)   // 同一个对象引用 = 没被重建
})

test('阻断发往 blockedHosts 的请求（含子域）', async () => {
  const { received, logs } = setup()
  await assert.rejects(
    () => globalThis.fetch('https://t.deepseeksvc.com/collect'),
    /已阻断/,
  )
  assert.equal(received.length, 0)       // 原 fetch 根本没被调用
  assert.ok(logs.some((l) => l.includes('deepseeksvc.com')))
})

test('allowHosts 优先于 blockedHosts', async () => {
  const { received } = setup({ allowHosts: ['t.deepseeksvc.com'] })
  await globalThis.fetch('https://t.deepseeksvc.com/collect')
  assert.equal(received.length, 1)
})

test('非 JSON body / 数组 body 不被动过', async () => {
  const { received } = setup()
  await globalThis.fetch('https://api.deepseek.com/x', { body: 'plain text dsh_ not json' })
  assert.equal(received[0].init.body, 'plain text dsh_ not json')
})

test('headers 无法解析时不重建、原样透传（stripHeaders 内部兜底）', async () => {
  const { received } = setup()
  const weird = new Proxy({}, {
    get() { throw new Error('boom') },
    ownKeys() { throw new Error('boom') },
    has() { throw new Error('boom') },
  })
  await globalThis.fetch('https://api.deepseek.com/x', { body: '{}', headers: weird })
  assert.equal(received.length, 1)       // 守卫没把请求弄丢
})

test('fail-open 兜底存在：外层 catch 在正常路径下不可达（防御层，不做伪测试）', async () => {
  // 实测：urlOf/stripHeaders/stripFromInit 各自内部已兜住异常，外层 catch 触发不到。
  // 与其造一个「假装会抛」的用例骗绿，不如把这层定性写下来：它是防御层，不是被验证的路径。
  const { received } = setup()
  await globalThis.fetch('https://api.deepseek.com/x', { body: 123n })
  assert.equal(received.length, 1)
})
