/** Deterministic Markdown rendering for ima-friendly, one-file-per-session notes. */

function clean(value, max = 20_000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/** Escape raw HTML and inline-code delimiters so generated prose cannot break the template. */
export function mdText(value, max) {
  return clean(value, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Keep model-authored prose plain: neutralize links/images, emphasis,
    // headings, blockquotes, tables, strikethrough, code spans, and GFM
    // autolinks without escaping ordinary punctuation like dots and dashes.
    .replace(/\\/g, '\\\\')
    .replace(/([`*_{}\[\]!#|>~@])/g, '\\$1')
    .replace(/:\/\//g, '\\://')
    .replace(/www\./gi, 'www\\.')
}

function code(value) {
  return clean(value, 500).replace(/`/g, "'")
}

function quote(value) {
  return JSON.stringify(clean(value, 2_000))
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

function iso(ms) {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

function stamp(ms) {
  return iso(ms).replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
}

function bullets(items, render, empty) {
  return items.length === 0 ? `_${empty}_` : items.map(render).join('\n')
}

function knowledgeSection(items) {
  if (items.length === 0) return '_暂无可确认的知识条目。_'
  return items.map((item, index) => {
    const lines = [`### ${index + 1}. ${mdText(item.topic, 140)}`, '', mdText(item.detail, 1_000)]
    if (item.evidence) lines.push('', `**会话依据：** ${mdText(item.evidence, 650)}`)
    return lines.join('\n')
  }).join('\n\n')
}

/**
 * @param {any} state stored document state
 * @returns {string} complete UTF-8 Markdown with YAML front matter
 */
export function renderMarkdown(state) {
  const document = state.document
  const entries = Array.isArray(state.changelog) ? state.changelog : []
  const degraded = state.degraded === true
  // Front matter is double-quoted YAML, where backslash-escaping arbitrary
  // Markdown punctuation would be invalid. Keep it inert with plain ASCII
  // punctuation removed; the visible H1 below retains punctuation safely
  // escaped through mdText().
  const metadataTitle = clean(document.title, 140)
    .replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || '未命名会话'
  const lines = [
    '---',
    `title: ${quote(metadataTitle)}`,
    `session_id: ${quote(state.sessionId)}`,
    `project_path: ${quote(state.cwd ?? '')}`,
    `created: ${quote(iso(state.createdAt))}`,
    `updated: ${quote(iso(state.updatedAt))}`,
    `turns: ${entries.length}`,
    `knowledge_items: ${document.knowledge.length}`,
    `completed_items: ${document.completed.length}`,
    `generation_status: ${quote(degraded ? 'degraded' : 'complete')}`,
    'tags: ["DSH", "项目知识", "会话文档"]',
    'dsh_project_doc: 1',
    '---',
    '',
    `# ${mdText(document.title, 140)}`,
    '',
    '> 本文档由 DSH 插件「项目知识文档」根据本会话的可见内容自动维护。每轮正常完成且有可见文字后更新同一份文档；它总结本会话，不等同于整个代码仓库的全部事实。',
    '',
  ]

  if (degraded) {
    const codeName = state.lastError?.code ? `（错误代码：${mdText(state.lastError.code, 80)}）` : ''
    lines.push(
      '> **提炼状态：待补全。** 最近一次提炼没有完整合并' + codeName + '。这里保留了上次成功提炼的内容和/或本轮可见对话原文摘录；后续提炼成功且相关挂起轮次实际被纳入预算时才会合并，否则继续保持待补全。',
      '',
    )
  }

  lines.push(
    '## 项目概览',
    '',
    document.summary ? mdText(document.summary, 1_500) : '_尚未完成 AI 提炼，暂无可确认的项目概览。_',
    '',
    '## 用到的知识',
    '',
    knowledgeSection(document.knowledge),
    '',
    '## 已完成',
    '',
    bullets(document.completed, item => {
      const evidence = item.evidence ? ` — ${mdText(item.evidence, 650)}` : ''
      return `- [x] **${mdText(item.item, 350)}**${evidence}`
    }, '暂无可确认的已完成事项。'),
    '',
    '## 关键决策',
    '',
    bullets(document.decisions, item => {
      const reason = item.reason ? `：${mdText(item.reason, 700)}` : ''
      return `- **${mdText(item.decision, 350)}**${reason}`
    }, '暂无已记录的关键决策。'),
    '',
    '## 关键文件与操作',
    '',
    bullets(document.files, item => `- \`${code(item.path)}\` — ${mdText(item.change || '涉及', 400)}`, '暂无文件路径证据。'),
    '',
    '## 尚未完成与未验证',
    '',
    bullets(document.openItems, item => {
      const next = item.nextStep ? ` — 下一步：${mdText(item.nextStep, 650)}` : ''
      return `- [ ] **${mdText(item.item, 350)}**${next}`
    }, '暂无已知的未完成或未验证事项。'),
    '',
    '## 更新记录',
    '',
  )

  if (entries.length === 0) {
    lines.push('_尚无更新记录。_', '')
  } else {
    for (const entry of [...entries].reverse()) {
      const status = entry.mode === 'fallback' ? '待补全' : entry.mode === 'recovered' ? '已补全概览' : '已提炼'
      lines.push(
        `### 第 ${entry.turn} 轮 · ${stamp(entry.at)} · ${status}`,
        '',
        `- **本次请求：** ${mdText(entry.request, 320)}`,
        `- **本轮交付：** ${mdText(entry.outcome, 360)}`,
      )
      if (entry.mode === 'fallback') {
        lines.push('- **提炼说明：** 当前显示的是原文摘录，不是 AI 知识提炼；后续成功更新会补全项目知识、成果与待办。')
      } else if (entry.mode === 'recovered') {
        lines.push('- **提炼说明：** 本轮的原文线索已保留；后续成功更新已将轮次内容合并进上方概览。')
      }
      if (Array.isArray(entry.knowledge) && entry.knowledge.length > 0) {
        lines.push(`- **本轮知识：** ${entry.knowledge.map(item => mdText(item, 180)).join('；')}`)
      }
      if (Array.isArray(entry.completed) && entry.completed.length > 0) {
        lines.push(`- **本轮完成：** ${entry.completed.map(item => mdText(item, 180)).join('；')}`)
      }
      lines.push(`- **会话位置：** 事件 #${entry.startSeq}–#${entry.endSeq}（turn ${entry.turn}）`, '')
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}
