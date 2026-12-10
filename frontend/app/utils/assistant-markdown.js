/**
 * 全局导演助手 Markdown 富文本渲染器（GFM 子集，零依赖，严格 XSS 转义）
 * 与智能选项提取器（兼容未显式调用 pds_present_choices 的存量/文本回复）
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 预处理多步工具调用间粘连的标题（如 `收尾状态。# 标题` → `收尾状态。\n\n# 标题`） */
export function normalizeAssistantMarkdown(raw) {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/([。！？.!?：:])(#{1,4}\s)/g, '$1\n\n$2')
}

function renderInlineMarkdown(escapedText) {
  // 1. 保护行内代码，避免内部 * / _ / [ 被二次解析
  const codeTokens = []
  let out = escapedText.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeTokens.length
    codeTokens.push(`<code class="ga-md-inline-code">${code}</code>`)
    return `\u0000CODE${idx}\u0000`
  })

  // 2. 安全外链 [label](https://...) 或站内路径 [label](/drama/...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g, (_m, label, href) => {
    const isExt = /^https?:\/\//i.test(href)
    const targetAttr = isExt ? ' target="_blank" rel="noopener noreferrer"' : ''
    return `<a class="ga-md-link" href="${href}"${targetAttr}>${label}</a>`
  })

  // 3. 加粗 **text** / __text__
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>')

  // 4. 删除线 ~~text~~
  out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')

  // 5. 斜体 *text*（避免误伤单个乘号或空格）
  out = out.replace(/(^|[\s(（【])\*([^*\n]+?)\*(?=[\s.,;:!?。，；：！？)）】]|$)/g, '$1<em>$2</em>')

  // 6. 还原行内代码占位符
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || '')
  return out
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim()
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|').map(c => c.trim())
  return cells.length >= 2 && cells.every(c => /^:?-{2,}:?$/.test(c))
}

function parseTableCells(line) {
  const stripped = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return stripped.split('|').map(c => c.trim())
}

function parseTableAlignments(sepLine) {
  return parseTableCells(sepLine).map((cell) => {
    if (cell.startsWith(':') && cell.endsWith(':')) return 'center'
    if (cell.endsWith(':')) return 'right'
    return 'left'
  })
}

export function renderAssistantMarkdown(raw) {
  const normalized = normalizeAssistantMarkdown(raw).trim()
  if (!normalized) return ''

  const lines = normalized.split('\n')
  const htmlParts = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // 1. 围栏代码块 ```lang
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)\s*$/)
    if (fenceMatch) {
      const lang = fenceMatch[1] || ''
      const codeLines = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // skip closing ```
      const langBadge = lang ? `<div class="ga-md-code-lang">${escapeHtml(lang)}</div>` : ''
      htmlParts.push(`<div class="ga-md-codeblock">${langBadge}<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`)
      continue
    }

    // 2. 分割线 --- / *** / 独立 —
    if (/^(-{3,}|\*{3,}|_{3,}|—{1,3})$/.test(trimmed)) {
      htmlParts.push('<hr class="ga-md-hr" />')
      i++
      continue
    }

    // 3. 标题 # ~ ####
    const headMatch = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (headMatch) {
      const level = headMatch[1].length
      htmlParts.push(`<h${level} class="ga-md-h${level}">${renderInlineMarkdown(escapeHtml(headMatch[2].trim()))}</h${level}>`)
      i++
      continue
    }

    // 4. GFM 管道表格
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = parseTableCells(trimmed)
      const aligns = parseTableAlignments(lines[i + 1])
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(parseTableCells(lines[i]))
        i++
      }
      const thead = `<thead><tr>${headers.map((h, idx) => `<th style="text-align:${aligns[idx] || 'left'}">${renderInlineMarkdown(escapeHtml(h))}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${rows.map(r => `<tr>${headers.map((_h, idx) => `<td style="text-align:${aligns[idx] || 'left'}">${renderInlineMarkdown(escapeHtml(r[idx] ?? ''))}</td>`).join('')}</tr>`).join('')}</tbody>`
      htmlParts.push(`<div class="ga-md-table-wrap"><table class="ga-md-table">${thead}${tbody}</table></div>`)
      continue
    }

    // 5. 引用块 >
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = []
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      const inner = quoteLines.map(ql => renderInlineMarkdown(escapeHtml(ql))).join('<br />')
      htmlParts.push(`<blockquote class="ga-md-quote">${inner}</blockquote>`)
      continue
    }

    // 6. 无序列表 - / * / •
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = []
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ''))
        i++
      }
      htmlParts.push(`<ul class="ga-md-ul">${items.map(it => `<li>${renderInlineMarkdown(escapeHtml(it))}</li>`).join('')}</ul>`)
      continue
    }

    // 7. 有序列表 1. / 2.
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''))
        i++
      }
      htmlParts.push(`<ol class="ga-md-ol">${items.map(it => `<li>${renderInlineMarkdown(escapeHtml(it))}</li>`).join('')}</ol>`)
      continue
    }

    // 8. 普通段落（合并相邻非特殊行）
    const paraLines = []
    while (i < lines.length) {
      const cur = lines[i].trim()
      if (!cur) break
      if (
        /^```/.test(cur)
        || /^#{1,4}\s+/.test(cur)
        || /^(-{3,}|\*{3,}|_{3,}|—{1,3})$/.test(cur)
        || /^>\s?/.test(cur)
        || /^[-*•]\s+/.test(cur)
        || /^\d+\.\s+/.test(cur)
        || (cur.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break
      }
      paraLines.push(cur)
      i++
    }
    if (paraLines.length) {
      htmlParts.push(`<p class="ga-md-p">${paraLines.map(pl => renderInlineMarkdown(escapeHtml(pl))).join('<br />')}</p>`)
    }
  }

  return htmlParts.join('')
}

function stripMdFormatting(text) {
  return String(text || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim()
}

/**
 * 智能回退选项提取器：
 * 当助手消息未调用 pds_present_choices、但在正文末尾以有序列表给出 2~6 个可选方案时，
 * 自动解析为结构化 ChoicePromptCard，用于弹出选择框与悬浮完整信息预览。
 */
export function extractChoicesFromMarkdown(raw) {
  const text = normalizeAssistantMarkdown(raw).trim()
  if (!text) return null

  const lines = text.split('\n')
  // 查找所有连续的有序列表区块（2~6 项），优先取靠近消息后半段、且带选择语境的区块
  const groups = []
  let i = 0
  while (i < lines.length) {
    if (/^\d+\.\s+/.test(lines[i].trim())) {
      const start = i
      const items = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim())
        i++
      }
      if (items.length >= 2 && items.length <= 6) {
        // 向前取最多 3 行非空文本作为上下文标题判断
        const prevLines = []
        for (let p = start - 1; p >= 0 && prevLines.length < 3; p--) {
          const t = lines[p].trim()
          if (t) prevLines.unshift(t)
        }
        groups.push({ start, end: i, items, context: prevLines.join(' ') })
      }
    } else {
      i++
    }
  }

  if (!groups.length) return null

  const CHOICE_CUE_RE = /(下一步|请选择|你选|选一条|选一个|两条路|三条路|方案|选项|怎么走|怎么处理|方向|choose|option|next step)/i
  const picked = [...groups].reverse().find(g => CHOICE_CUE_RE.test(g.context) || g.items.every(it => /^\d+\.\s+\*\*/.test(it)))
  if (!picked) return null

  // 提取选择引导问题标题
  const rawHeading = picked.context
    .split('\n')
    .map(s => s.replace(/^#{1,4}\s+/, '').trim())
    .filter(Boolean)
    .pop() || '请选择下一步方案'
  const question = stripMdFormatting(rawHeading).replace(/[：:]\s*$/, '').slice(0, 48) || '请选择下一步方案'

  const NEEDS_INPUT_RE = /(指出|贴给我|告诉我|补充|写明|调整再改|修改意见|你给料|自定义)/
  const options = picked.items.map((line, idx) => {
    const body = line.replace(/^\d+\.\s+/, '').trim()
    // 支持 `**标题** → 说明` / `**标题**：说明` / `**标题** - 说明`
    const m = body.match(/^\*\*([^*]+)\*\*\s*(?:[：:\-—→]|->)\s*([\s\S]+)$/)
      || body.match(/^([^：:→]{2,18})\s*(?:[：:→]|->)\s*([\s\S]+)$/)
    const rawLabel = m ? m[1] : body.slice(0, 18)
    const rawDetail = m ? m[2] : body
    const label = stripMdFormatting(rawLabel)
    const cleanSummary = stripMdFormatting(rawDetail)
    const summary = cleanSummary.length > 46 ? `${cleanSummary.slice(0, 45)}…` : cleanSummary
    const needsInput = NEEDS_INPUT_RE.test(label) || NEEDS_INPUT_RE.test(cleanSummary.slice(0, 32))
    return {
      id: `auto_opt_${idx + 1}`,
      label,
      summary,
      detail: body,
      replyText: `我选择第 ${idx + 1} 项「${label}」：${cleanSummary}`,
      needsInput,
    }
  })

  return {
    type: 'choice_prompt',
    id: `auto_${picked.start}_${options.length}`,
    question,
    options,
  }
}
