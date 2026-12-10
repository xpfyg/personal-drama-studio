import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractChoicesFromMarkdown,
  renderAssistantMarkdown,
} from '../app/utils/assistant-markdown.js'

test('renderAssistantMarkdown renders headings, GFM tables, inline code, lists, and fixes glued headings', () => {
  const md = [
    '初步盘点已拿到。# 《2030真人版》全剧盘点',
    '',
    '## 交付内容概览',
    '',
    '**标题**：第 3 集 · 一百个真人岗位',
    '',
    '| 场 | 场景 | 时长 | 情绪节拍 |',
    '|---|---|---|---|',
    '| S01 | 出租屋 | ~25s | 抬 → 压 → 刺 → 钩 |',
    '',
    '- 说话人统一 `#林小舟` 与 `has_voice: true`',
  ].join('\n')

  const html = renderAssistantMarkdown(md)
  assert.match(html, /<h1 class="ga-md-h1">《2030真人版》全剧盘点<\/h1>/)
  assert.match(html, /<h2 class="ga-md-h2">交付内容概览<\/h2>/)
  assert.match(html, /<strong>标题<\/strong>/)
  assert.match(html, /<div class="ga-md-table-wrap"><table class="ga-md-table">/)
  assert.match(html, /<th[^>]*>情绪节拍<\/th>/)
  assert.match(html, /<td[^>]*>S01<\/td>/)
  assert.match(html, /<code class="ga-md-inline-code">#林小舟<\/code>/)
  assert.match(html, /<ul class="ga-md-ul"><li>/)
})

test('renderAssistantMarkdown escapes raw HTML to prevent XSS', () => {
  const html = renderAssistantMarkdown('正文 <img src=x onerror=alert(1)> `<b>tag</b>`')
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(html, /&lt;b&gt;tag&lt;\/b&gt;/)
})

test('extractChoicesFromMarkdown extracts structured choices with full detail and needsInput', () => {
  const md = [
    '## 下一步（精修顾问模式下等你指令，我不会自己往下跑）',
    '',
    '1. **直接验收** → 我把完整剧本正文贴给你逐场看',
    '2. **调整再改** → 指出要改的点（比如想砍掉 S01 直接开场就是台阶、或想加重许念的戏），我用 `pds_rewrite_script` 局部重写',
    '3. **往下一步走** → 你说一声，我再做「提取资产 → 补音色 → 拆分镜」，或者你切到监制/全自动模式让我把整集托管跑完',
  ].join('\n')

  const card = extractChoicesFromMarkdown(md)
  assert.ok(card)
  assert.equal(card.type, 'choice_prompt')
  assert.equal(card.options.length, 3)
  assert.equal(card.options[0].label, '直接验收')
  assert.equal(card.options[0].needsInput, false)
  assert.equal(card.options[1].label, '调整再改')
  assert.equal(card.options[1].needsInput, true)
  assert.match(card.options[1].detail, /pds_rewrite_script/)
  assert.equal(card.options[2].label, '往下一步走')
})
