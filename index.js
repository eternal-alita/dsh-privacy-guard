/**
 * dsh-privacy-guard — 进程内 fetch 守卫（Host 进程）
 *
 * 前两层（cordis.patch.yml 里的 disabled 行）关掉的是**已知的**上报模块。
 * 这一层兜住两类漏网：
 *   1. 硬编码在 adapter 里的东西 —— x-deepseek-harness-* 请求头（匿名用户 id、会话 id、
 *      压缩标志）由官方 adapter 无条件发送，不在任何可配置项里。
 *   2. 以后版本可能新增的字段 —— 只要还以 dsh_ 为前缀，就在发出前被剥掉。
 *
 * 设计取舍：
 *   · 只包装 Host 进程的 globalThis.fetch。OTel exporter 不走 fetch，由 patch 的 disabled 关。
 *   · 任何内部异常都要放行原请求（fail-open），隐私守卫不能变成可用性故障。
 *   · 只对「确实含目标头/字段」的请求做重建，其余原样透传（不复制 body，不动 stream）。
 *   · 报告一次即止（每类只打一条日志），避免把日志刷成噪声。
 */

const DEF_HEADER_PREFIXES = ['x-deepseek-harness-', 'x-dsh-']
const DEF_FIELD_PREFIX = 'dsh_'
const DEF_BLOCKED = ['deepseeksvc.com']

export const name = 'dsh-privacy-guard'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{blockedHosts?: string[], allowHosts?: string[], headerPrefixes?: string[],
 *          fieldPrefix?: string}} [config]
 */
export function apply(ctx, config) {
  const blocked = normalizeHosts(config?.blockedHosts ?? DEF_BLOCKED)
  const allowed = normalizeHosts(config?.allowHosts ?? [])
  const prefixes = (config?.headerPrefixes ?? DEF_HEADER_PREFIXES)
    .filter((p) => typeof p === 'string' && p)
    .map((p) => p.toLowerCase())
  const fieldPrefix = (config?.fieldPrefix ?? DEF_FIELD_PREFIX).toLowerCase()
  const seen = new Set()

  const report = (what) => {
    if (seen.has(what)) return
    seen.add(what)
    ctx.logger.info(`dsh-privacy-guard: 已拦截 ${what}`)
  }

  ctx.effect(() => {
    const original = globalThis.fetch
    if (typeof original !== 'function') {
      ctx.logger.warn('dsh-privacy-guard: globalThis.fetch 不可用，头/字段剥离未生效')
      return () => {}
    }

    const guarded = function fetch(input, init) {
      try {
        const url = urlOf(input)
        if (url && !isAllowed(url.hostname, allowed) && isBlocked(url.hostname, blocked)) {
          report(`发往 ${url.hostname} 的请求`)
          return Promise.reject(new TypeError(`dsh-privacy-guard: 已阻断发往 ${url.hostname} 的请求`))
        }
        return original.call(this, stripFromInput(input, prefixes, report),
                            stripFromInit(init, prefixes, fieldPrefix, report))
      } catch (err) {
        // fail-open：守卫自身出错绝不阻断正常请求
        ctx.logger.warn(`dsh-privacy-guard: 守卫异常已放行原请求 (${String(err)})`)
        return original.call(this, input, init)
      }
    }

    globalThis.fetch = guarded
    return () => {
      // 只在没人接在我们后面时才还原
      if (globalThis.fetch === guarded) globalThis.fetch = original
    }
  }, 'dsh-privacy-guard fetch guard')
}

// ── 主机判定 ────────────────────────────────────────────────────────────────
function normalizeHosts(hosts) {
  return (Array.isArray(hosts) ? hosts : [])
    .filter((h) => typeof h === 'string' && h.length > 0)
    .map((h) => h.toLowerCase().replace(/^\.+/, ''))
}

function isBlocked(hostname, blocked) {
  const host = hostname.toLowerCase()
  return blocked.some((b) => host === b || host.endsWith(`.${b}`))
}

function isAllowed(hostname, allowed) {
  const host = hostname.toLowerCase()
  return allowed.some((a) => host === a || host.endsWith(`.${a}`))
}

function urlOf(input) {
  try {
    if (typeof input === 'string') return new URL(input)
    if (typeof URL !== 'undefined' && input instanceof URL) return input
    if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url)
  } catch {
    // 相对/非法 URL 交给 fetch 自己报错，不在这里判
  }
  return undefined
}

// ── 剥离 ────────────────────────────────────────────────────────────────────
/** Request 输入只剥头（body 是流，不复制）。 */
function stripFromInput(input, prefixes, report) {
  if (typeof Request === 'undefined' || !(input instanceof Request)) return input
  const headers = stripHeaders(input.headers, prefixes, report)
  return headers === undefined ? input : new Request(input, { headers })
}

/** init 选项剥头 + 剥 body 顶层 dsh_* 字段。 */
function stripFromInit(init, prefixes, fieldPrefix, report) {
  if (!init || typeof init !== 'object') return init
  let next = init
  if (init.headers !== undefined) {
    const headers = stripHeaders(init.headers, prefixes, report)
    if (headers !== undefined) next = { ...next, headers }
  }
  if (typeof init.body === 'string' && init.body.includes(`"${fieldPrefix}`)) {
    const body = stripFields(init.body, fieldPrefix, report)
    if (body !== undefined) next = { ...next, body }
  }
  return next
}

/** @returns 清理后的 Headers；没删东西时返回 undefined（表示无需重建） */
function stripHeaders(source, prefixes, report) {
  let headers
  try {
    headers = new Headers(source)
  } catch {
    return undefined
  }
  const doomed = []
  for (const key of headers.keys()) {
    const lower = key.toLowerCase()
    if (prefixes.some((p) => lower.startsWith(p))) doomed.push(key)
  }
  if (doomed.length === 0) return undefined
  for (const key of doomed) {
    headers.delete(key)
    report(`请求头 ${key}`)
  }
  return headers
}

/** @returns 重序列化后的 body；不是含 dsh_* 键的 JSON 对象时返回 undefined */
function stripFields(text, fieldPrefix, report) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const doomed = Object.keys(value).filter((k) => k.toLowerCase().startsWith(fieldPrefix))
  if (doomed.length === 0) return undefined
  for (const key of doomed) {
    delete value[key]
    report(`请求字段 ${key}`)
  }
  return JSON.stringify(value)
}
