/**
 * dsh-qqbot-hot —— QQ 机器人热搜插件（okdata MCP 版）
 *
 * 单聊/群聊里出现「热搜」「热榜」「热点」，或点名平台（百度、抖音、B站、微博、
 * 头条、谷歌）时，插件自己作为 MCP 客户端调用 okdata 的 MCP 服务取热榜，
 * 再以 Markdown 发回。整条链路不经过百度千帆官方接口，也不再使用本地缓存。
 *
 * MCP 调用顺序（Streamable HTTP，JSON-RPC 2.0）：
 *   POST {url}  initialize            → 取 Mcp-Session-Id
 *   POST {url}  notifications/initialized
 *   POST {url}  tools/call  name=call arguments={capability, view, ...}
 *
 * 会话会复用（同一 Key + URL 内），过期或出错时自动重建一次。
 *
 * 设置：
 *   - Config（cordis.patch.yml 的 qqbot-hot 行）提供初始值；
 *   - 「设置 → QQ 热搜榜」页可改 okdata API Key、发送条数、谷歌地区、单聊/群聊开关，
 *     保存到 ~/.dsh-qqbot/hot-search.json，立即生效。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'qqbot-hot'

const DEFAULT_MCP_URL = 'https://api.okdata.online/mcp'
const MCP_PROTOCOL_VERSION = '2025-06-18'
const QQ_HOME = join(homedir(), '.dsh-qqbot')
const SETTINGS_FILE = process.env.DSH_QQBOT_HOT_SETTINGS || join(QQ_HOME, 'hot-search.json')
const STATE_FILE = process.env.DSH_QQBOT_HOT_STATE || join(QQ_HOME, 'hot-search-state.json')

/** 一次最多发几条消息（QQ 被动回复对同一个 msg_id 有次数上限，留出余量）。 */
const MAX_CHUNKS = 4
/** 单条 Markdown 的字符预算。 */
const CHUNK_LIMIT = 3500
/** MCP 会话复用时长；过期或报错就重建。 */
const SESSION_TTL_MS = 30 * 60 * 1000

/**
 * 支持的平台。capability 是 okdata 的能力 ID（MCP 的 tools/call 用），
 * aliases 用来识别用户话里的平台名。
 */
const PLATFORMS = [
  { id: 'baidu', name: '百度', capability: 'baidu.trends.list', aliases: ['百度'] },
  { id: 'douyin', name: '抖音', capability: 'douyin.list.trends', aliases: ['抖音'] },
  { id: 'bilibili', name: 'B站', capability: 'bilibili.list.trends', aliases: ['b站', 'bilibili', 'bili', '哔哩哔哩', '哔哩'] },
  { id: 'weibo', name: '微博', capability: 'weibo.list.trends', aliases: ['微博'] },
  { id: 'toutiao', name: '头条', capability: 'toutiao.trends.list', aliases: ['头条', '今日头条'] },
  { id: 'google', name: '谷歌', capability: 'google.trends.trending.list', aliases: ['谷歌', 'google', '谷歌热搜'], needsCountry: true },
]

const DEFAULT_PLATFORM = PLATFORMS[0]
const PLATFORM_NAMES = PLATFORMS.map((item) => item.name).join('、')

/** 泛称：命中就取默认平台（百度）。 */
const HOT_WORDS = /热搜|热榜|热点/

const DEFAULT_CONFIG = {
  enabled: true,
  groupEnabled: true,
  okdataApiKey: '',
  count: 10,
  googleCountry: 'US',
  mcpUrl: DEFAULT_MCP_URL,
  timeoutMs: 30000,
}

// ───────────────────────────── 设置读写 ─────────────────────────────

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

function clampCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 10
  return Math.max(1, Math.min(50, Math.trunc(number)))
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function loadOverrides() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    /* 没有设置文件或内容损坏：按没有覆盖处理 */
  }
  return {}
}

function saveOverrides(values) {
  try {
    mkdirSync(QQ_HOME, { recursive: true })
    const next = { ...loadOverrides(), ...values }
    writeFileSync(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* 写不进去只影响持久化，本次运行仍然生效 */
  }
}

/** v1（双来源 + 当天缓存）留在状态文件里的键，写入时顺手删掉，避免越积越乱。 */
const OBSOLETE_STATE_KEYS = [
  'provider',
  'okdataCount',
  'cacheEnabled',
  'okdataCacheEnabled',
  'apiKeyConfigured',
  'cacheFile',
]

/**
 * 轻量运行状态文件：排查「插件起来没、挂到哪个机器人、最近一次结果」。
 * 只记录是否配置了 Key，不落盘 Key 本身。
 */
function recordState(rt, patch) {
  try {
    mkdirSync(QQ_HOME, { recursive: true })
    let current = {}
    try {
      current = JSON.parse(readFileSync(STATE_FILE, 'utf8')) || {}
    } catch {
      current = {}
    }
    for (const key of OBSOLETE_STATE_KEYS) delete current[key]
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() }
    writeFileSync(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    /* 状态文件写不动不影响功能 */
  }
}

/** 合并 Config（初始值）与设置页保存的覆盖值。 */
function resolveSettings(config = {}, overrides = loadOverrides()) {
  const envKey = process.env.OKDATA_API_KEY || ''
  const key = hasOwn(overrides, 'okdataApiKey') ? overrides.okdataApiKey : config.okdataApiKey
  const count = hasOwn(overrides, 'count') ? overrides.count : config.count
  const country = hasOwn(overrides, 'googleCountry') ? overrides.googleCountry : config.googleCountry
  return {
    enabled: hasOwn(overrides, 'enabled') ? overrides.enabled !== false : config.enabled !== false,
    groupEnabled: hasOwn(overrides, 'groupEnabled') ? overrides.groupEnabled !== false : config.groupEnabled !== false,
    okdataApiKey: String(key || envKey || '').trim(),
    count: clampCount(count),
    googleCountry: String(country || 'US').trim().toUpperCase().slice(0, 8) || 'US',
    mcpUrl: String(config.mcpUrl || DEFAULT_MCP_URL).trim() || DEFAULT_MCP_URL,
    timeoutMs: clampInt(config.timeoutMs, 5000, 120000, DEFAULT_CONFIG.timeoutMs),
  }
}

function settingsSnapshot(rt) {
  return {
    ok: true,
    enabled: rt.settings.enabled,
    groupEnabled: rt.settings.groupEnabled,
    okdataApiKey: rt.settings.okdataApiKey,
    count: rt.settings.count,
    googleCountry: rt.settings.googleCountry,
    mcpUrl: rt.settings.mcpUrl,
    platforms: PLATFORMS.map((item) => ({ id: item.id, name: item.name, aliases: item.aliases })),
    defaultPlatform: DEFAULT_PLATFORM.name,
  }
}

// ───────────────────────────── 关键词识别 ─────────────────────────────

function normalizeText(text) {
  return String(text ?? '').replace(/[\s\u3000]+/g, '')
}

function findPlatformInText(compact) {
  const lower = compact.toLowerCase()
  let best = null
  for (const platform of PLATFORMS) {
    for (const alias of platform.aliases) {
      const needle = alias.toLowerCase()
      const index = lower.indexOf(needle)
      if (index < 0) continue
      // 取最靠左、且更长的匹配，避免「今日头条」被「头条」抢先
      if (!best || index < best.index || (index === best.index && needle.length > best.length)) {
        best = { platform, index, length: needle.length }
      }
    }
  }
  return best ? best.platform : null
}

/**
 * 判断一条消息是不是热搜请求。
 *
 * - 含泛称（热搜/热榜/热点）→ 用消息里点名的平台，没点名就用默认（百度）；
 * - 没有泛称，但「平台名 + 榜」→ 该平台；
 * - 其它（例如只说「抖音是什么」）→ 放行给 agent。
 *
 * @returns {{ platform: object } | null}
 */
function detectQuery(text) {
  const compact = normalizeText(text)
  if (!compact || compact.length > 60) return null

  const named = findPlatformInText(compact)

  if (HOT_WORDS.test(compact)) return { platform: named ?? DEFAULT_PLATFORM }

  if (named && /榜/.test(compact)) return { platform: named }

  return null
}

// ───────────────────────────── MCP 客户端 ─────────────────────────────

function mcpHeaders(rt, sessionId) {
  const headers = {
    Authorization: `Bearer ${rt.settings.okdataApiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  return headers
}

/** 把 SSE（data: {...}）或纯 JSON 统一解析成 JSON-RPC 消息数组。 */
function parseRpcPayload(body, contentType) {
  const messages = []
  const text = String(body ?? '').trim()
  if (!text) return messages

  const looksSse = /event-stream/i.test(String(contentType ?? '')) || /^data:/m.test(text)
  if (!looksSse) {
    try {
      messages.push(JSON.parse(text))
    } catch {
      /* 交给调用方判断为空 */
    }
    return messages
  }

  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
    const payload = dataLines.join('\n')
    if (!payload) continue
    try {
      messages.push(JSON.parse(payload))
    } catch {
      /* 跳过坏块 */
    }
  }
  return messages
}

/** 发一条 JSON-RPC；返回 { id, result, error, sessionId }。 */
async function rpc(rt, sessionId, message) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), rt.settings.timeoutMs)
  try {
    const response = await globalThis.fetch(rt.settings.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(rt, sessionId),
      body: JSON.stringify(message),
      signal: controller.signal,
    })
    const body = await response.text()
    const newSession = response.headers.get('mcp-session-id') || sessionId
    const messages = parseRpcPayload(body, response.headers.get('content-type'))
    const matched = message.id === undefined
      ? undefined
      : messages.find((item) => item && item.id === message.id)

    if (!response.ok && !matched) {
      const error = new Error(`MCP HTTP ${response.status}${body ? `：${body.slice(0, 200)}` : ''}`)
      error.status = response.status
      throw error
    }
    return { matched, messages, sessionId: newSession, status: response.status }
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeout = new Error('MCP 请求超时')
      timeout.code = 'TIMEOUT'
      throw timeout
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** 建立（或复用）MCP 会话。 */
async function ensureSession(rt) {
  const now = Date.now()
  const cached = rt.mcp.session
  if (cached && cached.url === rt.settings.mcpUrl && cached.key === rt.settings.okdataApiKey && now < cached.expiresAt) {
    return cached
  }

  const init = await rpc(rt, undefined, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dsh-qqbot-hot', version: '2.0.0' },
    },
  })
  if (init.matched?.error) {
    throw new Error(`initialize 失败：${init.matched.error.message ?? 'unknown'}`)
  }
  const sessionId = init.sessionId
  if (!sessionId) throw new Error('MCP 服务没有返回 Mcp-Session-Id')

  // 通知不需要响应，失败也不阻断（部分实现会返回 202 空体）
  try {
    await rpc(rt, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })
  } catch {
    /* 忽略 */
  }

  const session = {
    id: sessionId,
    url: rt.settings.mcpUrl,
    key: rt.settings.okdataApiKey,
    expiresAt: now + SESSION_TTL_MS,
  }
  rt.mcp.session = session
  rt.log?.('info', `MCP 会话已建立：${sessionId.slice(0, 24)}…`)
  return session
}

/**
 * 调 okdata 的一个能力。
 * tools/call 的文本正文形如：
 *   `capability: N items, complete.\nCharged $0.0025; balance $0.153.\n...\n{"rank":1,...}`
 * 这里从正文里逐行取 JSON 条目。
 */
async function callCapability(rt, capability, extraArgs = {}, retried = false) {
  const session = await ensureSession(rt)
  const args = { capability, view: 'brief', ...extraArgs }
  const reply = await rpc(rt, session.id, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'call', arguments: args },
  })

  if (reply.matched?.error) {
    const message = String(reply.matched.error.message ?? '')
    // 会话失效就重建一次
    if (!retried && /session|expired|invalid/i.test(message)) {
      rt.mcp.session = null
      return callCapability(rt, capability, extraArgs, true)
    }
    throw new Error(message || 'MCP tools/call 失败')
  }

  const content = reply.matched?.result?.content
  const text = Array.isArray(content)
    ? content.map((item) => (item?.type === 'text' ? String(item.text ?? '') : '')).join('\n')
    : ''

  if (!text) {
    // 没有正文时也可能带 isError
    throw new Error('MCP 返回内容为空')
  }

  const items = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') items.push(parsed)
    } catch {
      /* 非条目行，跳过 */
    }
  }

  const charged = /Charged \$(\d+(?:\.\d+)?)/i.exec(text)
  const balance = /balance \$(\d+(?:\.\d+)?)/i.exec(text)
  const meta = {
    capability,
    count: items.length,
    charged: charged ? charged[1] : '',
    balance: balance ? balance[1] : '',
    head: text.split(/\r?\n/)[0] || '',
  }

  if (!items.length) {
    const failure = /isError|error|失败|unavailable|not_found/i.test(text)
    if (failure || !/items|complete/i.test(text)) {
      const error = new Error(meta.head || 'okdata 没有返回榜单数据')
      error.mcpText = text.slice(0, 300)
      throw error
    }
  }

  return { items, meta, text }
}

// ───────────────────────────── Markdown 组装 ─────────────────────────────

function pickString(object, keys) {
  for (const key of keys) {
    const value = object?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 标题里的 Markdown 控制符会让整段格式塌掉，这里做温和的替换。 */
function sanitizeText(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[*`]/g, '')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\s+/g, ' ')
    .trim()
}

function trimText(value, max) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

/** 去掉百度链接里的统计参数，减少字符占用。 */
function shortenLink(rawUrl, fallbackWord) {
  const value = String(rawUrl ?? '').trim()
  if (!value) return `https://www.baidu.com/s?wd=${encodeURIComponent(fallbackWord)}`
  try {
    const url = new URL(value)
    if (/(^|\.)baidu\.com$/i.test(url.hostname)) {
      url.searchParams.delete('sa')
      url.searchParams.delete('rsv_dl')
    }
    return url.toString()
  } catch {
    return value
  }
}

function formatStamp(date) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date)
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
    return `${values.month}-${values.day} ${values.hour}:${values.minute}`
  } catch {
    return ''
  }
}

/** 每条只有标题超链接；okdata 的 Trend 没有简介和配图。 */
function formatItem(item, index) {
  const title = sanitizeText(pickString(item, ['name', 'word', 'title', 'query'])) || `热搜第 ${index} 条`
  const link = shortenLink(item?.url, pickString(item, ['name', 'word']) || title)
  return `**${index}. [${title}](${link})**`
}

function packChunks(blocks, firstHead, continuationHead) {
  const chunks = []
  let cursor = 0
  while (cursor < blocks.length && chunks.length < MAX_CHUNKS) {
    const prefix = chunks.length === 0 ? firstHead : continuationHead
    let body = ''
    while (cursor < blocks.length) {
      const next = body ? `${body}\n\n${blocks[cursor]}` : blocks[cursor]
      if (body && prefix.length + next.length + 8 > CHUNK_LIMIT) break
      body = next
      cursor += 1
    }
    chunks.push(`${prefix}\n\n${body}`)
  }
  return { chunks, remaining: blocks.length - cursor }
}

function buildChunks(rt, platform, items) {
  const selected = items.slice(0, clampCount(rt.settings.count))
  const stamp = formatStamp(new Date())
  const title = `${platform.name}热搜`
  const firstHead = `# 🔥 ${title}\n> ${stamp} · 共 ${selected.length} 条`
  const continuationHead = `# 🔥 ${title}\n> ${stamp} · 续`
  const blocks = selected.map((item, index) => formatItem(item, index + 1))
  const { chunks, remaining } = packChunks(blocks, firstHead, continuationHead)
  if (remaining > 0 && chunks.length > 0) {
    const last = chunks.length - 1
    chunks[last] += `\n\n> 还有 ${remaining} 条没放下。可以在「设置 → QQ 热搜榜」把条数调小，或稍后再试。`
  }
  return chunks
}

/** Markdown 发送失败时的纯文本兜底。 */
function toPlainText(content) {
  return String(content)
    .replace(/!\[[^\]]*\]\(([^)]+)\)/g, '配图：$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）')
    .replace(/^#+\s*/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*/g, '')
    .trim()
}

// ───────────────────────────── 消息处理 ─────────────────────────────

function errorText(error) {
  const status = error?.status
  const message = String(error?.message ?? error ?? '')
  if (error?.code === 'TIMEOUT' || /timeout|aborted|超时/i.test(message)) {
    return '⏱️ okdata 响应超时了，稍后再试。'
  }
  if (/insufficient_balance|余额不足|balance/i.test(message)) {
    return '💰 okdata 余额不足了，请到 okdata 控制台充值后再试。'
  }
  if (status === 401 || status === 403 || /unauthorized|invalid.*key|apikey/i.test(message)) {
    return '🔑 okdata API Key 无效或没有权限，请在「设置 → QQ 热搜榜」里检查。'
  }
  if (status === 429 || /rate.?limit|频繁|限流/i.test(message)) {
    return '🚦 okdata 接口限流了，等一分钟再试。'
  }
  return `⚠️ 热搜获取失败：${sanitizeText(trimText(message, 120)) || '未知错误'}`
}

async function sendMarkdownSafe(rt, bot, target, content) {
  try {
    await bot.sendMarkdown(target, content)
    return true
  } catch (error) {
    rt.log('warn', `Markdown 发送失败，改发纯文本：${error?.message ?? error}`)
    try {
      await bot.sendText(target, toPlainText(content))
      return true
    } catch (fallbackError) {
      rt.log('warn', `纯文本兜底也失败：${fallbackError?.message ?? fallbackError}`)
      return false
    }
  }
}

async function handleHotRequest(rt, mc, detected) {
  const bot = mc.bot
  const target = mc.replyTarget
  const platform = detected.platform

  if (!rt.settings.okdataApiKey) {
    await sendMarkdownSafe(
      rt,
      bot,
      target,
      '🔑 还没有配置 okdata API Key。\n打开「设置 → QQ 热搜榜」，填入 Key（okd_ 开头）后就能查热搜了。',
    )
    return
  }

  const extra = {}
  if (platform.needsCountry) {
    extra.country = rt.settings.googleCountry
    extra.hours = '24'
  }

  let result
  try {
    result = await callCapability(rt, platform.capability, extra)
  } catch (error) {
    rt.log('warn', `取「${platform.name}热搜」失败：${error?.message ?? error}`)
    await sendMarkdownSafe(rt, bot, target, errorText(error))
    return
  }

  recordState(rt, {
    lastCall: {
      at: new Date().toISOString(),
      platform: platform.id,
      capability: platform.capability,
      count: result.meta.count,
      charged: result.meta.charged,
      balance: result.meta.balance,
    },
  })

  if (!result.items.length) {
    await sendMarkdownSafe(rt, bot, target, `「${platform.name}热搜」暂时没有数据，稍后再试试。`)
    return
  }

  const chunks = buildChunks(rt, platform, result.items)
  for (const chunk of chunks) {
    const sent = await sendMarkdownSafe(rt, bot, target, chunk)
    if (!sent) break
  }
}

function createMiddleware(rt) {
  return async function qqbotHotMiddleware(mc, next) {
    try {
      const message = mc.message
      if (!message) return next()
      // 单聊和群聊各有开关；其它场景（频道等）不处理。
      if (message.kind === 'c2c') {
        if (!rt.settings.enabled) return next()
      } else if (message.kind === 'group') {
        if (!rt.settings.groupEnabled) return next()
      } else {
        return next()
      }

      const detected = detectQuery(message.content)
      if (!detected) return next()

      rt.log('info', `命中热搜请求（${message.kind}）：${normalizeText(message.content).slice(0, 40)}`)
      recordState(rt, {
        lastHit: {
          at: new Date().toISOString(),
          kind: message.kind,
          peerId: message.kind === 'group' ? (message.groupOpenid ?? message.senderId ?? null) : (message.senderId ?? null),
          text: normalizeText(message.content).slice(0, 60),
          platform: detected.platform.name,
        },
      })
      await handleHotRequest(rt, mc, detected)
      mc.stop('dsh-qqbot-hot')
    } catch (error) {
      rt.log('error', `热搜中间件异常：${error?.stack ?? error}`)
      try {
        await mc.bot.sendMarkdown(mc.replyTarget, '⚠️ 热搜处理出错，请稍后再试。')
      } catch {
        /* 回复失败时只能放弃 */
      }
      mc.stop('dsh-qqbot-hot:error')
    }
  }
}

// ───────────────────────────── 挂到 QQBot 实例 ─────────────────────────────

function attachBot(rt, entry) {
  const bot = entry?.bot
  if (!bot || typeof bot.use !== 'function') return
  if (rt.attached.has(bot)) return
  const middleware = createMiddleware(rt)
  bot.use(middleware)
  rt.attached.add(bot)
  const key = `${entry.appId ?? ''}:${bot.appId ?? ''}`
  rt.bots.set(key, { appId: entry.appId, bot, middleware })
  rt.log('info', `已挂到 QQ 机器人 ${entry.appId ?? bot.appId ?? '(unknown)'}`)
  recordState(rt, { attached: attachedBotsOf(rt) })
}

function attachedBotsOf(rt) {
  return [...rt.bots.values()].map((item) => ({ appId: item.appId ?? null }))
}

function removeMiddleware(bot, middleware) {
  try {
    const list = typeof bot.getMiddlewares === 'function' ? bot.getMiddlewares() : bot.middlewares
    if (!Array.isArray(list)) return
    const index = list.indexOf(middleware)
    if (index >= 0) list.splice(index, 1)
  } catch {
    /* 旧实例通常已经销毁 */
  }
}

function detachAll(rt) {
  for (const { bot, middleware } of rt.bots.values()) removeMiddleware(bot, middleware)
  rt.bots.clear()
  recordState(rt, { attached: [] })
}

function attachBots(ctx, rt) {
  ctx.inject(['qqbot-bots'], (scoped) => {
    let registry
    try {
      registry = scoped['qqbot-bots'] ?? (typeof scoped.get === 'function' ? scoped.get('qqbot-bots') : undefined)
    } catch {
      registry = undefined
    }
    if (!registry || typeof registry.onBot !== 'function') {
      rt.log('warn', 'qqbot-bots 服务不可用：请确认已安装并启用 @tencent-connect/dsh-qqbot')
      return
    }

    const attach = (entry) => {
      try {
        attachBot(rt, entry)
      } catch (error) {
        rt.log('warn', `挂载机器人失败：${error?.message ?? error}`)
      }
    }

    const off = registry.onBot(attach)

    // 对账：插件热重载会新建 QQBot 实例，靠注册回调偶尔会漏。
    const timer = setInterval(() => {
      try {
        const list = registry.list
        if (!list || typeof list.values !== 'function') return
        for (const entry of list.values()) attach(entry)
      } catch (error) {
        rt.log('warn', `机器人对账失败：${error?.message ?? error}`)
      }
    }, 60000)
    if (typeof timer.unref === 'function') timer.unref()

    scoped.effect(() => () => {
      try {
        off?.()
      } catch {
        /* ignore */
      }
      clearInterval(timer)
      detachAll(rt)
    }, 'dsh-qqbot-hot.bots')
  })
}

// ───────────────────────────── 设置接口的准入 ─────────────────────────────

function sendJson(response, status, value) {
  try {
    const body = JSON.stringify(value)
    response.statusCode = status
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    response.end(body)
  } catch {
    /* 响应已经结束时忽略 */
  }
}

function readBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/** 请求的 Host 是不是回环地址（不含域名，防 DNS rebinding）。 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function hostNameOf(rawHost) {
  const raw = String(rawHost ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 0 ? raw.slice(0, end + 1) : raw
  }
  const colon = raw.lastIndexOf(':')
  return colon > 0 ? raw.slice(0, colon) : raw
}

function isLoopbackHost(request) {
  const name = hostNameOf(request?.headers?.host)
  if (!name) return true
  return LOOPBACK_HOSTS.has(name)
}

function isLoopbackSocket(request) {
  const address = String(request?.socket?.remoteAddress ?? '')
  if (!address) return true
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** 只记录「有什么」，不记录凭据内容。 */
function describeRequest(request) {
  const headers = request?.headers ?? {}
  const names = String(headers.cookie ?? '')
    .split(';')
    .map((item) => item.split('=')[0].trim())
    .filter(Boolean)
  return {
    method: String(request?.method ?? ''),
    host: String(headers.host ?? ''),
    origin: String(headers.origin ?? ''),
    cookieNames: names.slice(0, 8),
    hasAuthorization: Boolean(headers.authorization),
    remoteAddress: String(request?.socket?.remoteAddress ?? ''),
  }
}

/**
 * 给「另一个 Web 路由」做准入。
 *
 * 依次尝试：
 *   1. connection.authentication.authenticate —— 这个宿主真正的凭据校验入口
 *      （connection.admit 内部要用它，未注入时 admit 会直接抛错）；
 *   2. connection.requestRejection —— 宿主为页面路由提供的现成入口（新版才有）；
 *   3. connection.admit —— 核对浏览器/API 凭据，拿到 Peer 才算过；
 *   4. 回环兜底 —— 上面几步明确「缺凭据（401）」或直接抛错时，若 Host 与来源套接字
 *      都是回环，放行。宿主 Web 默认只绑 127.0.0.1，这与同环境里 dsh-meme 图库接口
 *      （只校验 Host 为回环）是同一条安全线。
 *
 * 403（Host/Origin 校验失败，CSRF / DNS rebinding 信号）不兜底，直接拒绝。
 */
function admitRequest(rt, env, request, response) {
  const connection = env?.connection
  const authentication = env?.authentication
  const headers = request.headers ?? {}
  const info = describeRequest(request)
  const loopback = isLoopbackHost(request) && isLoopbackSocket(request)
  const record = (verdict, detail) => {
    try {
      rt?.log?.(verdict === 'allow' ? 'info' : 'warn', `设置接口准入 ${verdict}：${detail}`)
      if (rt) recordState(rt, { lastAdmission: { at: new Date().toISOString(), verdict, detail, ...info } })
    } catch {
      /* 诊断失败不影响判断 */
    }
  }
  const deny = (code, detail) => {
    record(`deny-${code}`, detail)
    sendJson(response, code, { ok: false, error: detail })
    return false
  }
  /** 统一处理 PeerAdmission：拿到 peer 放行；403 拒绝；401 交回调用方决定是否兜底。 */
  const settle = (admission, label) => {
    if (admission?.peer) {
      record('allow', `${label} 拿到 Peer`)
      return 'allow'
    }
    if (admission?.rejection === 403) return 'forbidden'
    return 'unauthorized'
  }

  const authService = authentication ?? connection?.authentication
  if (authService && typeof authService.authenticate === 'function') {
    let admission
    try {
      admission = authService.authenticate({ headers })
    } catch (error) {
      if (!loopback) return deny(401, `认证失败：${error?.message ?? error}`)
      record('allow', `authenticate 抛错但在回环内放行：${error?.message ?? error}`)
      return true
    }
    const verdict = settle(admission, 'authenticate')
    if (verdict === 'allow') return true
    if (verdict === 'forbidden') return deny(403, 'forbidden')
    if (!loopback) return deny(401, 'unauthorized')
    record('allow', `authenticate=401，回环兜底放行`)
    return true
  }

  if (connection && typeof connection.requestRejection === 'function') {
    let rejection
    try {
      rejection = connection.requestRejection({ headers, method: request.method, url: request.url })
    } catch (error) {
      if (!loopback) return deny(401, `认证失败：${error?.message ?? error}`)
      record('allow', `requestRejection 抛错但在回环内放行：${error?.message ?? error}`)
      return true
    }
    if (rejection === undefined) {
      record('allow', 'requestRejection 放行')
      return true
    }
    if (rejection !== 401 || !loopback) return deny(rejection, rejection === 403 ? 'forbidden' : 'unauthorized')
    record('allow', `requestRejection=${rejection}，回环兜底放行`)
    return true
  }

  if (connection && typeof connection.admit === 'function') {
    let admission
    try {
      admission = connection.admit({ headers, method: request.method, url: request.url })
    } catch (error) {
      if (!loopback) return deny(401, `认证失败：${error?.message ?? error}`)
      record('allow', `admit 抛错但在回环内放行：${error?.message ?? error}`)
      return true
    }
    const verdict = settle(admission, 'admit')
    if (verdict === 'allow') return true
    if (verdict === 'forbidden') return deny(403, 'forbidden')
    if (!loopback) return deny(401, 'unauthorized')
    record('allow', `admit=401，回环兜底放行`)
    return true
  }

  if (loopback) {
    record('allow', '宿主无认证服务，回环兜底放行')
    return true
  }
  return deny(403, '设置接口不可用：宿主未提供 connection 服务，且请求不是本机来源')
}

async function handleSettingsRequest(rt, request, response) {
  try {
    if (request.method === 'GET' || request.method === 'HEAD') {
      sendJson(response, 200, settingsSnapshot(rt))
      return
    }
    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, error: '仅支持 GET / POST' })
      return
    }

    const raw = await readBody(request)
    let body
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      sendJson(response, 400, { ok: false, error: '请求体不是合法 JSON' })
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(response, 400, { ok: false, error: '请求体必须是对象' })
      return
    }

    const next = { ...rt.settings }
    for (const field of ['enabled', 'groupEnabled']) {
      if (hasOwn(body, field)) {
        if (typeof body[field] !== 'boolean') {
          sendJson(response, 400, { ok: false, error: `${field} 必须是布尔值` })
          return
        }
        next[field] = body[field]
      }
    }
    if (hasOwn(body, 'okdataApiKey')) {
      if (typeof body.okdataApiKey !== 'string') {
        sendJson(response, 400, { ok: false, error: 'okdataApiKey 必须是字符串' })
        return
      }
      const key = body.okdataApiKey.trim()
      if (key.length > 300) {
        sendJson(response, 400, { ok: false, error: 'okdataApiKey 过长' })
        return
      }
      next.okdataApiKey = key
    }
    if (hasOwn(body, 'count')) {
      const count = Number(body.count)
      if (!Number.isInteger(count) || count < 1 || count > 50) {
        sendJson(response, 400, { ok: false, error: 'count 必须是 1~50 的整数' })
        return
      }
      next.count = count
    }
    if (hasOwn(body, 'googleCountry')) {
      if (typeof body.googleCountry !== 'string') {
        sendJson(response, 400, { ok: false, error: 'googleCountry 必须是字符串' })
        return
      }
      const country = body.googleCountry.trim().toUpperCase()
      if (!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(country)) {
        sendJson(response, 400, { ok: false, error: 'googleCountry 形如 US、GB、JP 或 US-CA' })
        return
      }
      next.googleCountry = country
    }

    // Key 变了就丢掉旧 MCP 会话
    if (next.okdataApiKey !== rt.settings.okdataApiKey) rt.mcp.session = null

    rt.settings = next
    saveOverrides({
      enabled: next.enabled,
      groupEnabled: next.groupEnabled,
      okdataApiKey: next.okdataApiKey,
      count: next.count,
      googleCountry: next.googleCountry,
    })
    recordState(rt, {
      enabled: next.enabled,
      groupEnabled: next.groupEnabled,
      count: next.count,
      googleCountry: next.googleCountry,
      okdataApiKeyConfigured: Boolean(next.okdataApiKey),
    })
    rt.log(
      'info',
      `设置已更新：单聊 ${next.enabled ? '开' : '关'}，群聊 ${next.groupEnabled ? '开' : '关'}，条数 ${next.count}，谷歌地区 ${next.googleCountry}，Key ${next.okdataApiKey ? '已配置' : '未配置'}`,
    )
    sendJson(response, 200, settingsSnapshot(rt))
  } catch (error) {
    rt.log('warn', `设置接口异常：${error?.message ?? error}`)
    sendJson(response, 500, { ok: false, error: '设置保存失败' })
  }
}

function registerSettingsRoute(ctx, rt) {
  const diag = (stage, detail) => {
    rt.log(stage === 'registered' ? 'info' : 'warn', `设置路由 ${stage}：${detail}`)
    recordState(rt, { settingsRoute: { stage, detail, at: new Date().toISOString() } })
  }

  diag('start', '准备注册 /qqbot-hot/settings')

  ctx.inject(['webServer', 'connection'], (scoped) => {
    const webServer = scoped.webServer ?? (typeof scoped.get === 'function' ? scoped.get('webServer') : undefined)
    const connection = scoped.connection ?? (typeof scoped.get === 'function' ? scoped.get('connection') : undefined)
    // connection.admit 内部要用 connection.authentication；这个子服务需要单独取，
    // 否则 admit 会抛 `cannot get property "connection.authentication" without inject`。
    let authentication
    try {
      authentication = typeof scoped.get === 'function' ? scoped.get('connection.authentication') : undefined
    } catch {
      authentication = undefined
    }
    const env = { connection, authentication }

    if (!webServer || typeof webServer.register !== 'function') {
      diag('no-webServer', `webServer=${typeof webServer} register=${typeof webServer?.register}`)
      return
    }
    const canAuth = typeof (authentication ?? connection?.authentication)?.authenticate === 'function'
    const canBrowser = typeof connection?.requestRejection === 'function'
    const canApi = typeof connection?.admit === 'function'
    const authMode = canAuth
      ? 'authentication.authenticate（凭据校验）'
      : canBrowser
        ? 'requestRejection（浏览器登录态）'
        : canApi
          ? 'admit（回环兜底）'
          : '无认证能力，仅回环放行'

    try {
      const dispose = webServer.register({
        kind: 'exact',
        path: '/qqbot-hot/settings',
        handler: (request, response) => {
          if (!admitRequest(rt, env, request, response)) return
          void handleSettingsRequest(rt, request, response)
        },
      })
      scoped.effect(() => dispose, 'dsh-qqbot-hot.settings-route')
      diag('registered', `/qqbot-hot/settings 已注册，认证方式：${authMode}`)
    } catch (error) {
      diag('register-threw', String(error?.message ?? error))
    }
  })
}

// ───────────────────────────── 插件入口 ─────────────────────────────

export function apply(ctx, config = {}) {
  const rt = {
    ctx,
    config,
    settings: resolveSettings(config),
    mcp: { session: null },
    bots: new Map(),
    attached: new WeakSet(),
    log: (level, message) => {
      try {
        const logger = ctx.logger ?? console
        const write = typeof logger[level] === 'function' ? logger[level].bind(logger) : console.log
        write(`[dsh-qqbot-hot] ${message}`)
      } catch {
        /* 日志失败不影响主流程 */
      }
    },
  }

  rt.log(
    'info',
    `已启用（okdata MCP）：单聊 ${rt.settings.enabled ? '开' : '关'}，群聊 ${rt.settings.groupEnabled ? '开' : '关'}，条数 ${rt.settings.count}，谷歌地区 ${rt.settings.googleCountry}，Key ${rt.settings.okdataApiKey ? '已配置' : '未配置'}，MCP ${rt.settings.mcpUrl}`,
  )
  recordState(rt, {
    version: '2.0.0',
    mode: 'okdata-mcp',
    enabled: rt.settings.enabled,
    groupEnabled: rt.settings.groupEnabled,
    count: rt.settings.count,
    googleCountry: rt.settings.googleCountry,
    okdataApiKeyConfigured: Boolean(rt.settings.okdataApiKey),
    mcpUrl: rt.settings.mcpUrl,
    settingsFile: SETTINGS_FILE,
    attached: [],
  })

  attachBots(ctx, rt)
  registerSettingsRoute(ctx, rt)
}

export const __test = {
  PLATFORMS,
  DEFAULT_PLATFORM,
  detectQuery,
  findPlatformInText,
  formatItem,
  buildChunks,
  toPlainText,
  resolveSettings,
  clampCount,
  errorText,
  parseRpcPayload,
  callCapability,
  ensureSession,
}
