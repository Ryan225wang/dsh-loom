// dsh-loom 的设置面板（Client 半）。
//
// 契约（从 app.asar 里读出来的，不是猜的）：
//   - 模块通过 window.__ModuleLoader__.load({ id, factory }) 注册，id 必须等于包名；
//   - React 从浏览器模块表拿（require('react')），不另外装；
//   - 设置页的插件行配置 slot 叫 `plugins.row.config`，key 是 `<包名>#<row id>`
//     —— 我们的是 `dsh-loom#loom-memory`；
//   - slot props: { view: 'summary' | 'page', form?: ConfigPageForm }
//   - ConfigPageForm = {
//       state: { status, value, base, writable, ... },       // Host 已接受的值
//       mutate(ops, expectedRevision?): Promise<boolean>      // ops: {op:'set'|'unset', path:[field], value}
//     }
//
// 设计取舍：
//   - 编辑在本地草稿里进行，点"保存"才提交，避免每敲一个字符就写一次设置；
//   - "重置"用 op:'unset'，让字段回落到 composition 层（而不是写一个假默认值）。
window.__ModuleLoader__.load({
  id: 'dsh-loom',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // ★ 2026-12-27 UI 评审：DSH 设置页只允许修改 Config schema 中 `.volatile()` 的字段。
    //   之前这里列了 embedBackend/injectMaxItems/observeProvider 等 13 个非 volatile 字段：
    //   Host 对整批 mutate 原子拒绝，保存/恢复默认永远失败，看起来就是“插件页面点不动”。
    //   现在只列真正可热更的 enabled 与 rejudge；其余请改 cordis 配置或 ~/.dsh/memory/config.json。
    const DEFAULTS = { enabled: true, rejudge: false }
    const SECTIONS = [
      {
        title: '可热更新设置',
        fields: [
          { key: 'enabled', label: '启用记忆', kind: 'bool', hint: '关闭后不再写入、检索与注入；需重载插件/重启 DSH 后生效' },
          {
            key: 'rejudge', label: '读时重判', kind: 'bool',
            hint: '每次检索后对前 N 个候选再问模型要不要用 / 是否过时（需要配好 rejudge/observe provider）',
          },
        ],
      },
    ]
    const ALL = SECTIONS.flatMap((s) => s.fields)

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: '18px', color: 'inherit', fontSize: '13px' },
      section: { display: 'flex', flexDirection: 'column', gap: '10px' },
      legend: { margin: 0, fontSize: '12px', fontWeight: 600, opacity: 0.75, letterSpacing: '0.02em' },
      row: { display: 'grid', gridTemplateColumns: '150px 1fr', gap: '10px', alignItems: 'center' },
      label: { opacity: 0.9 },
      hint: { gridColumn: '2', fontSize: '11px', opacity: 0.55, marginTop: '-6px' },
      input: {
        padding: '5px 8px', borderRadius: '6px', fontSize: '13px',
        border: '1px solid currentColor', background: 'transparent', color: 'inherit',
        opacity: 0.95, width: '100%', boxSizing: 'border-box',
      },
      bar: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '4px' },
      btn: {
        padding: '6px 14px', borderRadius: '6px', fontSize: '13px', cursor: 'pointer',
        border: '1px solid currentColor', background: 'transparent', color: 'inherit',
      },
      status: { fontSize: '12px', opacity: 0.7 },
    }

    function Summary() {
      return h('span', { style: { opacity: 0.85 } }, '跨会话记忆：三通道检索 · 预算注入 · 可遗忘')
    }

    function Field(props) {
      const { field, value, writable, onChange } = props
      const set = (v) => onChange(field.key, v)
      let control
      if (field.kind === 'bool') {
        control = h('input', {
          type: 'checkbox', checked: !!value, disabled: !writable,
          onChange: (e) => set(e.target.checked),
        })
      } else if (field.kind === 'select') {
        control = h('select', {
          style: S.input, value: value ?? '', disabled: !writable,
          onChange: (e) => set(e.target.value),
        }, field.options.map(([v, t]) => h('option', { key: v, value: v }, t)))
      } else if (field.kind === 'number') {
        control = h('input', {
          type: 'number', style: S.input, value: value ?? '', min: field.min, max: field.max,
          disabled: !writable,
          onChange: (e) => set(e.target.value === '' ? '' : Number(e.target.value)),
        })
      } else {
        control = h('input', {
          type: 'text', style: S.input, value: value ?? '', placeholder: field.placeholder ?? '',
          disabled: !writable,
          onChange: (e) => set(e.target.value),
        })
      }
      return h(React.Fragment, null,
        h('div', { key: field.key + '-l', style: S.label }, field.label),
        h('div', { key: field.key + '-c' }, control),
        field.hint ? h('div', { key: field.key + '-h', style: S.hint }, field.hint) : null,
      )
    }

    function Config(props) {
      const form = props && props.form

      const state = (form && form.state) || {}
      // ConfigFormSnapshot: value = Host 已解析值，base = composition 层。
      // 两者都可能为 undefined（还没收到第一帧），此时用内置默认兜底，
      // 否则面板会显示成一个"看起来全空"的表单。
      const host = state.value || state.base || {}
      const value = host
      const writable = state.writable !== false && !!form
      const [draft, setDraft] = React.useState({})
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      // 记忆展板：宿主 webServer 注册了 /dsh-loom-board 路由（lib/index.js），
      // 同窗口导航：DSH Desktop 的 window.open 会走外部浏览器且拿不到 Electron 的登录 cookie
      // （页面 401 或无反应）；同窗口用当前 session 的 cookie，打开后可用返回键回来。
      const openBoard = () => {
        try { window.location.assign('/dsh-loom-board') } catch (err) { setNote('打开记忆展板失败：' + String(err && err.message || err)) }
      }
      const boardBar = h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('button', { type: 'button', style: { ...S.btn, cursor: 'pointer' }, onClick: openBoard }, '打开记忆展板'),
        h('span', { style: S.status }, '当前窗口打开 · 实时快照 · 返回键可回来 · 这里只显示可编辑字段（enabled / rejudge），其余在 Cordis 配置或 ~/.dsh/memory/config.json 中改'),
      )

      // Host 值刷新时丢弃本地草稿（保存成功后由 owner 推一次新快照）
      const revision = JSON.stringify(value)
      React.useEffect(() => { setDraft({}) }, [revision])

      const current = (key) => (key in draft ? draft[key] : (key in value ? value[key] : DEFAULTS[key]))
      // 与"显示出来的基线"比较（宿主值优先，其次默认值），否则默认值字段会被误判成已修改
      const dirty = Object.keys(draft).filter(
        (k) => JSON.stringify(draft[k]) !== JSON.stringify(k in value ? value[k] : DEFAULTS[k]),
      )

      const onChange = (key, v) => setDraft((d) => ({ ...d, [key]: v }))

      const save = async () => {
        if (!form || !form.mutate || !dirty.length) return
        setBusy(true)
        setNote('')
        try {
          const ops = dirty.map((key) => ({ op: 'set', path: [key], value: draft[key] }))
          const ok = await form.mutate(ops)
          setNote(ok ? '已保存' : '宿主拒绝了这次修改（值可能不满足约束）')
          if (ok) setDraft({})
        } catch (err) {
          setNote('保存失败：' + String((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }

      const resetAll = async () => {
        if (!form || !form.mutate) return
        setBusy(true)
        try {
          // unset 让字段回落到 composition 层，而不是写一个假默认值
          const ok = await form.mutate(ALL.map((f) => ({ op: 'unset', path: [f.key] })))
          setNote(ok ? '已恢复默认' : '恢复默认被拒绝')
          if (ok) setDraft({})
        } catch (err) {
          setNote('恢复失败：' + String((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }

      // hooks 必须无条件调用：summary 视图也不能在 useState/useEffect 之前 return，
      // 否则同一实例从 summary 切到 page 会抛 "Rendered more hooks"。
      if (props && props.view === 'summary') return h(Summary)

      // 宿主没给 form 时明确说明，而不是渲染一个能点但没反应的表单
      if (!form) {
        const readonly = SECTIONS.map((section) =>
          h('div', { key: section.title, style: S.section },
            h('h4', { style: S.legend }, section.title),
            section.fields.map((f) =>
              h('div', { key: f.key, style: S.row },
                h(Field, { field: f, value: current(f.key), writable: false, onChange: () => {} }),
              ),
            ),
          ),
        )
        return h('div', { style: S.page },
          boardBar,
          h('div', { style: S.status }, '宿主未提供配置表单（form 为空）。下面显示当前默认值，只读。'),
          // 诊断信息：把宿主实际传进来的 props 名字与 form 状态打出来，
          // 这样"面板能不能改"不用猜——截图就能定位。
          h('div', { style: { ...S.status, fontSize: '11px', fontFamily: 'monospace', wordBreak: 'break-all' } },
            'props = ' + JSON.stringify(Object.keys(props || {})) +
            ' | view = ' + JSON.stringify(props && props.view) +
            ' | form = ' + (form === null ? 'null' : typeof form)),
          readonly,
        )
      }

      if (state.status === 'unavailable') {
        return h('div', { style: S.page }, boardBar, h('div', { style: S.status }, '该记忆插件的配置对本客户端不可用。'))
      }

      return h('div', { style: S.page },
        boardBar,
        SECTIONS.map((section) =>
          h('div', { key: section.title, style: S.section },
            h('h4', { style: S.legend }, section.title),
            section.fields.map((f) =>
              h('div', { key: f.key, style: S.row },
                h(Field, { field: f, value: current(f.key), writable, onChange }),
              ),
            ),
          ),
        ),
        h('div', { style: S.bar },
          h('button', {
            style: { ...S.btn, opacity: busy || !dirty.length ? 0.5 : 1, cursor: busy || !dirty.length ? 'default' : 'pointer' },
            disabled: busy || !dirty.length, onClick: save,
          }, dirty.length ? `保存 (${dirty.length})` : '保存'),
          h('button', {
            style: { ...S.btn, opacity: busy ? 0.5 : 1 },
            disabled: busy, onClick: resetAll,
          }, '恢复默认'),
          note ? h('span', { style: S.status }, note) : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () =>
          ctx.slots.register(
            { name: 'plugins.row.config', key: 'dsh-loom#loom-memory' },
            (slotProps) => h(Config, slotProps),
          ),
        )
        // 不注册 plugins.bundle.config：DSH 的 bundle 详情页只传 {view:'page'} 不传 form，
        // 注册它会在包页渲染一块全部 disabled 的假表单（用户反馈“插件页面点不动”）。
        // 设置入口改由 plugins.row.config 行级配置页提供（宿主会传 form）。
      },
    }
  },
})
