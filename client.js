// dsh-qqbot-hot 的浏览器半边：
// 「设置 → QQ 热搜榜」一页 —— 热搜开关、okdata API Key、发送条数、谷歌地区、支持平台。
// 数据全部来自 okdata 的 MCP 服务，插件本体即 MCP 客户端。

window.__ModuleLoader__.load({
  id: 'dsh-qqbot-hot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/qqbot-hot/settings'

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 16, padding: '4px 0 24px' },
      block: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        paddingBottom: 14,
        borderBottom: '0.5px solid var(--dsw-alias-border-l3)',
      },
      title: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      label: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: 120,
        height: 30,
        padding: '0 8px',
        borderRadius: 8,
        border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 13,
      },
      wide: {
        width: '100%',
        height: 30,
        padding: '0 8px',
        borderRadius: 8,
        border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 13,
        boxSizing: 'border-box',
      },
      btn: {
        height: 30,
        padding: '0 14px',
        borderRadius: 999,
        cursor: 'pointer',
        font: 'inherit',
        fontSize: 13,
        border: '0.5px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
      },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 },
      ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary, #2f9e44)' },
      err: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #e03131)', whiteSpace: 'pre-wrap' },
    }

    const DEFAULT_COUNT = 10

    function toDraft(data) {
      return {
        enabled: data.enabled !== false,
        groupEnabled: data.groupEnabled !== false,
        okdataApiKey: data.okdataApiKey || '',
        count: Number(data.count) || DEFAULT_COUNT,
        googleCountry: data.googleCountry || 'US',
      }
    }

    function Section() {
      const [draft, setDraft] = React.useState(null)
      const [meta, setMeta] = React.useState(null)
      const [msg, setMsg] = React.useState({ kind: '', text: '' })
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState('')

      // 返回取消函数（不是 Promise），React 才会把它当 cleanup 用。
      const load = React.useCallback(() => {
        let alive = true
        setFailed('')
        setMsg({ kind: '', text: '' })
        fetch(API, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          .then(async (response) => {
            if (!response.ok) {
              let detail = ''
              try {
                const text = await response.text()
                try {
                  const parsed = JSON.parse(text)
                  detail = String(parsed?.error || parsed?.message || '')
                } catch {
                  detail = String(text).trim().slice(0, 120)
                }
              } catch {
                /* 读不到正文就只报状态码 */
              }
              const hint = response.status === 401 || response.status === 403
                ? '设置接口未通过宿主认证。先刷新页面（F5）再试；仍失败请确认是从 dsh 启动时打印的地址打开的本页。'
                : ''
              throw new Error(`HTTP ${response.status}${detail ? ` · ${detail}` : ''}${hint ? `\n${hint}` : ''}`)
            }
            return response.json()
          })
          .then((data) => {
            if (!alive) return
            if (!data || data.ok === false) throw new Error((data && data.error) || '未知错误')
            setMeta(data)
            setDraft(toDraft(data))
          })
          .catch((error) => {
            if (!alive) return
            setFailed(String(error && error.message ? error.message : error))
          })
        return () => {
          alive = false
        }
      }, [])

      React.useEffect(() => load(), [load])

      // 读取失败必须把原因显示出来；否则界面会永远停在「正在读取设置…」。
      if (!draft) {
        if (failed) {
          return h(
            'div',
            { style: S.wrap },
            h('div', { style: S.title }, '读取设置失败'),
            h('div', { style: S.err }, failed),
            h('div', { style: S.row }, h('button', { style: S.btn, type: 'button', onClick: () => load() }, '重试')),
            h('div', { style: S.hint }, `接口：${API}`),
          )
        }
        return h('div', { style: S.wrap }, h('div', { style: S.hint }, '正在读取设置…'))
      }

      const set = (key, value) => setDraft({ ...draft, [key]: value })

      const save = async () => {
        setBusy(true)
        setMsg({ kind: '', text: '' })
        const count = Math.max(1, Math.min(50, Math.trunc(Number(draft.count) || DEFAULT_COUNT)))
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
              enabled: Boolean(draft.enabled),
              groupEnabled: Boolean(draft.groupEnabled),
              okdataApiKey: String(draft.okdataApiKey || ''),
              count,
              googleCountry: String(draft.googleCountry || 'US').trim().toUpperCase(),
            }),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`)
          setMeta(data)
          setDraft(toDraft(data))
          setMsg({ kind: 'ok', text: '已保存，立即生效' })
        } catch (error) {
          setMsg({ kind: 'err', text: `保存失败：${error.message}` })
        } finally {
          setBusy(false)
        }
      }

      const platforms = (meta && meta.platforms) || []

      return h(
        'div',
        { style: S.wrap },

        h(
          'div',
          { style: S.block },
          h('div', { style: S.title }, '热搜开关'),
          h(
            'label',
            { style: S.row },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.enabled),
              onChange: (event) => set('enabled', event.target.checked),
            }),
            h('span', { style: S.label }, '启用单聊热搜'),
          ),
          h(
            'label',
            { style: S.row },
            h('input', {
              type: 'checkbox',
              checked: Boolean(draft.groupEnabled),
              onChange: (event) => set('groupEnabled', event.target.checked),
            }),
            h('span', { style: S.label }, '启用群聊热搜'),
          ),
          h(
            'div',
            { style: S.hint },
            '单聊：直接发「热搜」或「抖音热搜」这类关键词。群聊：按官方 QQ 插件的 @ 规则，@ 机器人后发关键词；如果官方插件关闭了 requireMention，群里直接发也会触发。',
          ),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.title }, 'okdata API Key'),
          h(
            'div',
            { style: S.hint },
            'okdata 控制台的 Key，以 okd_ 开头。插件通过 okdata 的 MCP 服务取热榜，按次计费（多数平台 $0.0025/次，谷歌 $0.012/次）。只保存在本机 ~/.dsh-qqbot/hot-search.json。',
          ),
          h('input', {
            style: S.wide,
            type: 'password',
            autoComplete: 'off',
            spellCheck: false,
            placeholder: 'okd_...',
            value: draft.okdataApiKey,
            onChange: (event) => set('okdataApiKey', event.target.value),
          }),
          h(
            'div',
            { style: S.hint },
            `MCP 端点：${(meta && meta.mcpUrl) || 'https://api.okdata.online/mcp'}　当前 Key：${draft.okdataApiKey ? '已填写' : '未填写'}`,
          ),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.title }, '发送条数'),
          h(
            'div',
            { style: S.row },
            h('input', {
              style: S.input,
              type: 'number',
              min: 1,
              max: 50,
              step: 1,
              value: draft.count,
              onChange: (event) => set('count', event.target.value),
            }),
            h('span', { style: S.hint }, '条（1~50，默认 10；接口通常返回 50~100 条，超出部分自动截断）'),
          ),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.title }, '谷歌热搜地区'),
          h(
            'div',
            { style: S.row },
            h('input', {
              style: S.input,
              type: 'text',
              maxLength: 8,
              placeholder: 'US',
              value: draft.googleCountry,
              onChange: (event) => set('googleCountry', event.target.value.toUpperCase()),
            }),
            h('span', { style: S.hint }, '两字母国家码，如 US、GB、JP；也可用 US-CA 这样的地区码。只影响「谷歌热搜」'),
          ),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.title }, '支持的热搜'),
          h(
            'div',
            { style: S.hint },
            platforms.length
              ? platforms.map((item) => `${item.name}（${item.aliases.join('/')}）`).join('、')
              : '百度、抖音、B站、微博、头条、谷歌',
          ),
          h(
            'div',
            { style: S.hint },
            `用法：发「热搜」「热榜」「热点」默认看${(meta && meta.defaultPlatform) || '百度'}；点名平台就取那个平台，比如「抖音热搜」「B站热榜」「谷歌热搜」。分类榜（民生榜、电影榜等）已不再支持，这类消息交给 AI 回答。`,
          ),
        ),

        h(
          'div',
          { style: S.row },
          h('button', { style: S.btn, type: 'button', disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          msg.kind === 'ok' ? h('span', { style: S.ok }, msg.text) : null,
          msg.kind === 'err' ? h('span', { style: S.err }, msg.text) : null,
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'qqbot-hot',
            order: 9,
            label: 'QQ 热搜榜',
          },
          Section,
        ),
      )
    }

    return { inject: ['slots'], apply }
  },
})
