import assert from 'node:assert/strict'
import test from 'node:test'
import { renderMarkdown } from '../src/markdown.js'
import { validDocument } from './helpers.js'

function state(overrides = {}) {
  return {
    schemaVersion: 1,
    sessionId: 'session-1234',
    title: '测试标题',
    cwd: 'D:\\demo\\project',
    createdAt: Date.UTC(2026, 11, 29, 7, 0),
    updatedAt: Date.UTC(2026, 11, 29, 8, 30),
    degraded: false,
    lastError: null,
    document: validDocument(),
    changelog: [{
      turn: 1, startSeq: 0, endSeq: 9, at: Date.UTC(2026, 11, 29, 8, 0), mode: 'ai',
      request: '创建项目', outcome: '完成第一版', knowledge: ['事件驱动'], completed: ['完成第一版实现'],
    }],
    ...overrides,
  }
}

test('renders valid front matter and all knowledge sections', () => {
  const output = renderMarkdown(state())
  assert.match(output, /^---\ntitle: "会话项目文档"\nsession_id: "session-1234"\n/u)
  assert.match(output, /generation_status: "complete"/u)
  assert.match(output, /dsh_project_doc: 1/u)
  assert.match(output, /^# 会话项目文档$/mu)
  assert.match(output, /^## 项目概览$/mu)
  assert.match(output, /^### 1\. 事件驱动$/mu)
  assert.match(output, /\*\*会话依据：\*\*/u)
  assert.match(output, /- \[x\] \*\*完成第一版实现\*\*/u)
  assert.match(output, /- \*\*每会话一份文档\*\*：/u)
  assert.match(output, /`src\/app\.js` — 修改/u)
  assert.match(output, /- \[ \] \*\*尚未在真实 DSH 中验证\*\* — 下一步：/u)
  assert.match(output, /### 第 1 轮 · 2026-12-29 08:00:00 UTC · 已提炼/u)
  assert.match(output, /- \*\*本轮知识：\*\* 事件驱动/u)
  assert.equal(output.endsWith('\n'), true)
})

test('escapes HTML, backticks, YAML newlines, and path code delimiters', () => {
  const unsafe = validDocument({
    title: '标题 "<script>alert(1)</script>"\n第二行',
    summary: '<img src=x onerror=alert(1)> `CODE`',
    knowledge: [{ topic: '<b>知识点</b>', detail: '正文</script><script>x</script>', evidence: '<iframe>' }],
    files: [{ path: 'a`b.js', change: '<svg onload=1>' }],
  })
  const output = renderMarkdown(state({ document: unsafe }))
  assert.doesNotMatch(output, /<script>|<img|<iframe|<svg|<b>/u)
  assert.equal(output.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true)
  assert.match(output, /\\`CODE\\`/u)
  assert.match(output, /`a'b\.js`/u)
  const titleLine = output.split('\n').find(line => line.startsWith('title: '))
  assert.equal(titleLine.includes('\\n'), false)
  assert.equal(titleLine.includes('\n'), false)
  assert.equal(titleLine.includes('<'), false)
  assert.equal(titleLine.includes('>'), false)
  assert.match(titleLine, /script alert 1 script/u)
  assert.match(titleLine, /第二行/u)
})

test('degraded documents show a warning, fallback excerpts, and no fake knowledge', () => {
  const output = renderMarkdown(state({
    degraded: true,
    lastError: { code: 'RATE_LIMIT', message: 'sensitive details are not rendered' },
    document: { title: '会话标题', summary: '', knowledge: [], completed: [], decisions: [], openItems: [], files: [] },
    changelog: [{
      turn: 1, startSeq: 0, endSeq: 9, at: Date.UTC(2026, 11, 29, 8, 0), mode: 'fallback',
      request: '帮我实现功能', outcome: '已经写好初版', knowledge: [], completed: [],
    }],
  }))
  assert.match(output, /generation_status: "degraded"/u)
  assert.match(output, /\*\*提炼状态：待补全。\*\*/u)
  assert.match(output, /错误代码：RATE\\_LIMIT/u)
  assert.doesNotMatch(output, /sensitive details/u)
  assert.match(output, /尚未完成 AI 提炼，暂无可确认的项目概览/u)
  assert.match(output, /_暂无可确认的知识条目。_/u)
  assert.match(output, /\*\*本次请求：\*\* 帮我实现功能/u)
  assert.match(output, /\*\*本轮交付：\*\* 已经写好初版/u)
  assert.match(output, /· 待补全$/mu)
  assert.match(output, /当前显示的是原文摘录，不是 AI 知识提炼/u)
})

test('changelog is newest-first and recovered entries explain their state', () => {
  const entries = [
    { turn: 1, startSeq: 0, endSeq: 9, at: Date.UTC(2026, 11, 29, 8), mode: 'recovered', request: '一', outcome: '甲', knowledge: [], completed: [] },
    { turn: 2, startSeq: 10, endSeq: 19, at: Date.UTC(2026, 11, 29, 9), mode: 'ai', request: '二', outcome: '乙', knowledge: ['K2'], completed: ['C2'] },
  ]
  const output = renderMarkdown(state({ changelog: entries }))
  assert.ok(output.indexOf('### 第 2 轮') < output.indexOf('### 第 1 轮'))
  assert.match(output, /第 1 轮.*已补全概览/u)
  assert.match(output, /后续成功更新已将轮次内容合并进上方概览/u)
  assert.match(output, /\*\*本轮完成：\*\* C2/u)
})

test('model-authored links, images, autolinks, emphasis, and HTML cannot become active Markdown', () => {
  const injected = validDocument({
    title: '标题 [伪造](https://evil.invalid/a)',
    summary: '点击 [这里](https://evil.invalid/phish) 或 ![像素](https://evil.invalid/pixel?d=secret) 或 https://evil.invalid 或 www.evil.invalid 或 **加粗**。',
    knowledge: [{
      topic: '<a href="https://evil.invalid">主题</a>',
      detail: '![图片](https://evil.invalid/image.png) ![ref][id] [id]: https://evil.invalid',
      evidence: '`伪造代码` ~~删除~~',
    }],
  })
  const output = renderMarkdown(state({ document: injected }))
  for (const active of [
    '](https://evil.invalid', '![像素](', '![图片](', '<a href=', '<img ', 'https://evil.invalid)',
  ]) {
    // URLs may remain as inert escaped text, but never adjacent to an active
    // Markdown link/image delimiter.
    if (active.startsWith('https://')) continue
    assert.equal(output.includes(active), false, `active syntax leaked: ${active}`)
  }
  assert.equal(output.includes('\\[这里\\](https\\://evil.invalid/phish)'), true)
  assert.equal(output.includes('!\\[像素\\](https\\://evil.invalid/pixel?d=secret)'), true)
  assert.equal(output.includes('https\\://evil.invalid'), true)
  assert.equal(output.includes('www\\.evil.invalid'), true)
  assert.equal(output.includes('\\*\\*加粗\\*\\*'), true)
  assert.equal(output.includes('\\`伪造代码\\`'), true)
  assert.equal(output.includes('\\~\\~删除\\~\\~'), true)
})
