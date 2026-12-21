<template>
  <div class="ga-root" aria-live="polite">
    <!-- ========== 1. 收起态：全局最顶层可自由拖拽悬浮球 ========== -->
    <div
      v-if="!isOpen"
      class="ga-orb-wrap"
      :style="{ left: `${orbPos.x}px`, top: `${orbPos.y}px` }"
      @pointerdown="onOrbPointerDown"
    >
      <!-- 后台运行进度 / 待确认脉冲胶囊 -->
      <div
        v-if="isRunning || hasPendingCheckpoint"
        class="ga-orb-pill"
        :class="{
          'is-running': isRunning,
          'is-checkpoint': !isRunning && hasPendingCheckpoint,
          'pill-left': orbPos.x > viewportW / 2,
        }"
        @click.stop="openPanel"
      >
        <Loader2 v-if="isRunning" :size="12" class="animate-spin" />
        <BellRing v-else :size="12" />
        <span class="ga-orb-pill-text">
          {{ isRunning ? (liveStepLabel || '导演助手执行中…') : `待确认 · ${pendingCheckpointTitle}` }}
        </span>
      </div>

      <button
        type="button"
        class="ga-orb"
        :class="{
          'is-running': isRunning,
          'is-checkpoint': !isRunning && hasPendingCheckpoint,
        }"
        :title="`打开全局导演助手（当前：${pageContext.label}）`"
      >
        <span class="ga-orb-ring" aria-hidden="true" />
        <Sparkles :size="20" :stroke-width="2" />
        <span v-if="hasPendingCheckpoint && !isRunning" class="ga-orb-dot" />
      </button>
    </div>

    <!-- ========== 2. 展开态：悬浮灵动窗 ↔ 右侧分屏停靠 ========== -->
    <section
      v-else
      class="ga-panel"
      :class="{
        'is-docked': isDocked,
        'is-running': isRunning,
        'is-checkpoint': !isRunning && hasPendingCheckpoint,
      }"
      :style="panelStyle"
      role="dialog"
      aria-label="全局导演助手"
      @dragenter.prevent="onWindowDragEnter"
      @dragover.prevent
      @dragleave.prevent="onWindowDragLeave"
      @drop.prevent="onWindowDrop"
    >
      <div v-if="isDraggingFile" class="ga-drop-overlay" aria-hidden="true">
        <div class="ga-drop-box">
          <FileText :size="26" />
          <div class="ga-drop-title">松开鼠标导入小说 / 剧本文档</div>
          <div class="ga-drop-sub">支持 .txt（自动识别 UTF-8 / GBK）· .docx · .md · .pdf · .rtf</div>
        </div>
      </div>
      <div class="ga-aura-top" aria-hidden="true" />
      <!-- 顶部栏（悬浮态可拖拽移动） -->
      <header
        class="ga-header"
        :class="{ 'is-draggable': !isDocked, 'app-drag': isDocked }"
        @pointerdown="onHeaderPointerDown"
      >
        <div class="ga-header-left">
          <span class="ga-logo">
            <Sparkles :size="14" :stroke-width="2.1" />
          </span>
          <div class="ga-title-group">
            <span class="ga-title">导演助手</span>
            <span class="ga-ai-pill">AI</span>
            <span v-if="isRunning" class="ga-status-badge running">运行中</span>
            <span v-else-if="hasPendingCheckpoint" class="ga-status-badge checkpoint">待确认</span>
          </div>
        </div>

        <div class="ga-header-actions" @pointerdown.stop>
          <!-- 会话切换 -->
          <div class="ga-session-picker">
            <button
              ref="sessionBtnRef"
              type="button"
              class="ga-icon-btn"
              :class="{ active: showSessionMenu }"
              title="切换 / 管理历史会话"
              @click.stop="toggleSessionMenu"
            >
              <History :size="14" />
            </button>
          </div>

          <button
            type="button"
            class="ga-icon-btn"
            title="新建对话"
            @click="createNewSession"
          >
            <Plus :size="14" />
          </button>

          <button
            type="button"
            class="ga-icon-btn"
            :class="{ active: autoFollow }"
            :title="autoFollow ? '视图自动跟随：已开启（点击关闭）' : '视图自动跟随：已关闭（点击开启）'"
            @click="toggleAutoFollow"
          >
            <Compass :size="14" />
          </button>

          <button
            type="button"
            class="ga-icon-btn"
            :class="{ active: isDocked }"
            :title="isDocked ? '切回悬浮灵动窗' : '停靠右侧分屏'"
            @click="toggleDock"
          >
            <PanelRightClose v-if="isDocked" :size="14" />
            <PanelRightOpen v-else :size="14" />
          </button>

          <button
            type="button"
            class="ga-icon-btn"
            title="最小化为悬浮球（后台任务保持运行）"
            @click="closePanel"
          >
            <Minimize2 :size="14" />
          </button>
        </div>
      </header>

      <!-- 实时页面上下文感知胶囊 -->
      <div class="ga-context-bar">
        <MapPin :size="12" class="ga-context-icon" />
        <span class="ga-context-text" :title="pageContext.label">{{ pageContext.label }}</span>
        <span v-if="pageContext.focusedItem" class="ga-focus-tag">已锁定焦点</span>
      </div>

      <!-- 对话消息流 -->
      <div ref="scrollRef" class="ga-messages" @click="closeAllDropdowns">
        <!-- 空会话引导 -->
        <div v-if="!messages.length && !isRunning" class="ga-empty">
          <div class="ga-empty-icon">
            <Clapperboard :size="24" />
          </div>
          <div class="ga-empty-title">你好，我是你的全局 PDS 短剧导演助手</div>
          <div class="ga-empty-sub">
            我已识别你当前位于「<strong>{{ pageContext.label }}</strong>」。你可以让我直接精修提示词、排查模型，或切换「监制共创 / 全自动导演」托管整集短剧制作。
          </div>
          <div class="ga-chips">
            <button
              v-for="(chip, idx) in quickChips"
              :key="idx"
              type="button"
              class="ga-chip"
              @click="applyChip(chip)"
            >
              {{ chip.label }}
            </button>
          </div>
        </div>

        <!-- 历史消息列表 -->
        <template v-for="msg in messages" :key="msg.id">
          <div class="ga-msg" :class="`is-${msg.role}`">
            <div v-if="msg.role === 'user' && msg.page_context?.label" class="ga-msg-ctx">
              📍 {{ msg.page_context.label }}
            </div>
            <div v-if="msg.role === 'user' && msg.page_context?.attachments?.length" class="ga-msg-docs">
              <span
                v-for="(att, ai) in msg.page_context.attachments"
                :key="att.docId || ai"
                class="ga-msg-doc-pill"
              >
                <FileText :size="11" />
                <span>{{ att.fileName }}</span>
                <span v-if="att.charCount" class="ga-doc-meta">{{ formatDocChars(att.charCount) }}</span>
              </span>
            </div>
            <div class="ga-bubble">
              <!-- 默认收起的 Agent 深度思考过程（点击展开查看完整推理） -->
              <details v-if="msg.role === 'assistant' && msg.reasoning_text" class="ga-thinking-box">
                <summary class="ga-thinking-summary">
                  <Brain :size="13" class="ga-thinking-icon" />
                  <span>深度思考过程（{{ msg.reasoning_text.length }} 字）</span>
                  <span class="ga-thinking-hint">点击展开 / 收起</span>
                </summary>
                <div class="ga-thinking-body">{{ msg.reasoning_text }}</div>
              </details>

              <div
                v-if="msg.role === 'assistant'"
                class="ga-bubble-md ga-md"
                v-html="renderAssistantMarkdown(msg.content)"
              />
              <div v-else class="ga-bubble-text">{{ msg.content }}</div>

              <!-- 工具调用折叠摘要 -->
              <details v-if="msg.tool_calls?.length" class="ga-tools-trace">
                <summary>已执行 {{ msg.tool_calls.length }} 项 PDS 操作</summary>
                <ul>
                  <li v-for="(tc, ti) in msg.tool_calls" :key="ti">
                    <CheckCircle2 :size="11" />
                    <span>{{ tc.stepLabel || tc.toolName }}</span>
                  </li>
                </ul>
              </details>
            </div>

            <!-- 附带富媒体交互卡片 -->
            <div v-if="msg.cards?.length" class="ga-cards">
              <template v-for="(card, ci) in msg.cards" :key="ci">
                <!-- 1. 提示词变更对比卡片（一键撤销 + 一键重抽） -->
                <div v-if="card.type === 'prompt_diff'" class="ga-card ga-card-diff">
                  <div class="ga-card-head">
                    <span class="ga-card-badge" :class="{ amber: card.issues?.length }">
                      {{ card.issues?.length ? '衔接审查已修复' : '提示词已生效' }}
                    </span>
                    <span class="ga-card-title">{{ card.label }}</span>
                  </div>
                  <div v-if="card.issues?.length" class="ga-review-issues">
                    <div class="ga-review-issues-title">
                      🔍 {{ card.reviewNote || '上下文衔接审查发现以下不合理之处并已修复' }}
                    </div>
                    <ul class="ga-review-issues-list">
                      <li v-for="(iss, ii) in card.issues" :key="ii">{{ iss }}</li>
                    </ul>
                  </div>
                  <details class="ga-diff-body" open>
                    <summary>查看修改前后对比</summary>
                    <div class="ga-diff-block is-before">
                      <div class="ga-diff-label">修改前</div>
                      <pre>{{ card.beforePrompt || '（原为空）' }}</pre>
                    </div>
                    <div class="ga-diff-block is-after">
                      <div class="ga-diff-label">修改后</div>
                      <pre>{{ card.afterPrompt }}</pre>
                    </div>
                  </details>
                  <div class="ga-card-actions">
                    <button
                      type="button"
                      class="ga-card-btn"
                      :disabled="card.undone || busyCardId === card.id"
                      @click="onRevertPrompt(card)"
                    >
                      <RotateCcw :size="12" />
                      {{ card.undone ? '已恢复旧词' : '撤销恢复旧词' }}
                    </button>
                    <button
                      type="button"
                      class="ga-card-btn primary"
                      :disabled="busyCardId === card.id"
                      @click="onRegeneratePrompt(card)"
                    >
                      <Zap :size="12" />
                      用新词重抽
                    </button>
                  </div>
                </div>

                <!-- 2. 监制共创卡点确认卡片 -->
                <div v-else-if="card.type === 'checkpoint'" class="ga-card ga-card-checkpoint">
                  <div class="ga-card-head">
                    <span class="ga-card-badge amber">
                      {{ card.checkpointType === 'prompt_review' ? '共创衔接提醒' : '监制确认卡点' }}
                    </span>
                    <span class="ga-card-title">{{ card.title }}</span>
                  </div>
                  <div class="ga-card-summary ga-md" v-html="renderAssistantMarkdown(card.summary || '')" />

                  <div v-if="card.contactSheetUrl" class="ga-sheet-wrap">
                    <img
                      :src="mediaUrl(card.contactSheetUrl)"
                      :alt="card.checkpointType === 'prompt_review' ? '上一镜成片结尾帧' : '质检联排图'"
                      class="ga-sheet-img"
                      @click="previewImageUrl = mediaUrl(card.contactSheetUrl)"
                    />
                    <span class="ga-sheet-tip">
                      {{ card.checkpointType === 'prompt_review' ? '点击放大查看上一镜成片结尾帧' : '点击放大核查定妆拼图' }}
                    </span>
                  </div>
                  <div v-else-if="card.contactSheetUrls?.length" class="ga-sheet-grid">
                    <img
                      v-for="(u, ui) in card.contactSheetUrls"
                      :key="ui"
                      :src="mediaUrl(u)"
                      alt="视频质检联排图"
                      class="ga-sheet-img"
                      @click="previewImageUrl = mediaUrl(u)"
                    />
                  </div>

                  <!-- 角色音色试听列表 -->
                  <div v-if="card.voices?.length" class="ga-voice-list">
                    <div v-for="v in card.voices" :key="v.id" class="ga-voice-item">
                      <span class="ga-voice-name">{{ v.name }}</span>
                      <audio v-if="v.voiceUrl" :src="mediaUrl(v.voiceUrl)" controls preload="none" class="ga-voice-audio" />
                      <span v-else class="ga-voice-missing">未绑定音色</span>
                    </div>
                  </div>

                  <!-- 结尾钩子摘要 -->
                  <div v-if="card.endingHook" class="ga-hook-box">
                    <div class="ga-hook-title">🎯 压轴结尾钩子设计</div>
                    <pre class="ga-hook-text">{{ card.endingHook }}</pre>
                  </div>

                  <!-- 火山方舟等一键开通链接 -->
                  <a
                    v-if="card.activationUrl"
                    :href="card.activationUrl"
                    target="_blank"
                    rel="noreferrer"
                    class="ga-activation-link"
                  >
                    前往开通模型服务 →
                  </a>

                  <!-- 卡点操作按钮（仅当前处于等待确认态时可操作） -->
                  <div
                    v-if="pendingCheckpoint?.checkpointId === card.checkpointId && !isRunning"
                    class="ga-card-actions"
                  >
                    <button
                      type="button"
                      class="ga-card-btn primary"
                      @click="approveCheckpoint"
                    >
                      <Check :size="13" />
                      确认无误，继续推进
                    </button>
                    <button
                      type="button"
                      class="ga-card-btn"
                      @click="focusFeedbackInput"
                    >
                      我要调整…
                    </button>
                  </div>
                </div>

                <!-- 3. 质检联排图卡片 -->
                <div v-else-if="card.type === 'qa_report'" class="ga-card ga-card-qa">
                  <div class="ga-card-head">
                    <span class="ga-card-badge">多模态质检</span>
                    <span class="ga-card-title">
                      {{ card.scope === 'assets' ? '资产定妆联排图' : '分镜视频对比联排图' }}
                    </span>
                  </div>
                  <div v-if="card.contactSheetUrls?.length" class="ga-sheet-grid">
                    <img
                      v-for="(u, ui) in card.contactSheetUrls"
                      :key="ui"
                      :src="mediaUrl(u)"
                      alt="质检联排图"
                      class="ga-sheet-img"
                      @click="previewImageUrl = mediaUrl(u)"
                    />
                  </div>
                  <div v-if="card.visionNotes" class="ga-card-summary ga-md" v-html="renderAssistantMarkdown(card.visionNotes)" />
                </div>

                <!-- 4. 成片交付预览卡片 -->
                <div v-else-if="card.type === 'final_cut'" class="ga-card ga-card-final">
                  <div class="ga-card-head">
                    <span class="ga-card-badge green">成片已渲染</span>
                    <span class="ga-card-title">
                      精剪成片 MP4{{ card.duration ? `（${card.duration}s）` : '' }}
                    </span>
                  </div>
                  <video :src="mediaUrl(card.mergedUrl)" controls playsinline class="ga-final-video" />
                </div>

                <!-- 4b. 3D 白模预演预览卡片 -->
                <div v-else-if="card.type === 'clay_render'" class="ga-card ga-card-clay">
                  <div class="ga-card-head">
                    <span class="ga-card-badge blue">
                      {{ card.rendererTier === 'webgl2' ? 'WebGL2 3D 白模' : '3D 白模预演' }}
                    </span>
                    <span class="ga-card-title">
                      {{ card.title || '白模预演' }}（{{ card.durationSec }}s · {{ card.aspectRatio }}）
                    </span>
                  </div>
                  <video
                    :src="mediaUrl(card.clayVideoUrl)"
                    :poster="card.posterUrl ? mediaUrl(card.posterUrl) : undefined"
                    controls
                    loop
                    playsinline
                    class="ga-final-video"
                  />
                  <div v-if="card.colorLegend?.length" class="ga-clay-legend">
                    <span v-for="c in card.colorLegend" :key="c.name" class="ga-clay-chip">
                      <i class="ga-clay-dot" :style="{ background: c.color }" />
                      <span>{{ c.name }}</span>
                    </span>
                  </div>
                  <div v-if="card.summary" class="ga-card-summary">{{ card.summary }}</div>
                  <div v-if="card.visionQaNote" class="ga-clay-qa-note">视觉复查：{{ card.visionQaNote }}</div>
                  <div class="ga-clay-links">
                    <a
                      v-if="card.editableProjectUrl"
                      :href="mediaUrl(card.editableProjectUrl)"
                      target="_blank"
                      rel="noopener"
                      class="ga-clay-link-btn"
                    >
                      打开 3D 可编辑工程 ↗
                    </a>
                    <button
                      v-if="card.contactSheetUrl"
                      type="button"
                      class="ga-clay-link-btn"
                      @click="previewImageUrl = mediaUrl(card.contactSheetUrl)"
                    >
                      查看 6 帧复查网格
                    </button>
                  </div>
                </div>

                <!-- 5. 页面/步骤定位快捷胶囊 -->
                <button
                  v-else-if="card.type === 'navigation'"
                  type="button"
                  class="ga-nav-pill"
                  @click="navigateToAssistantTarget(card)"
                >
                  <MapPin :size="12" />
                  <span>{{ card.label }}</span>
                  <ArrowUpRight :size="12" />
                </button>
              </template>
            </div>
          </div>
        </template>

        <!-- 当前流式运行态气泡 -->
        <div v-if="isRunning" class="ga-msg is-assistant is-live">
          <div class="ga-live-status">
            <Loader2 :size="13" class="animate-spin" />
            <span>{{ liveStepLabel || '正在思考与调用 PDS 工具…' }}</span>
          </div>
          <!-- 流式深度思考折叠盒（默认收起，可随时点击展开实时阅读） -->
          <details v-if="liveThinkingText || liveThinkingChars > 0" class="ga-thinking-box is-live-thinking">
            <summary class="ga-thinking-summary">
              <Brain :size="13" class="ga-thinking-icon is-pulsing" />
              <span>正在深度思考（{{ liveThinkingText.length || liveThinkingChars }} 字）…</span>
              <span class="ga-thinking-hint">点击展开</span>
            </summary>
            <div class="ga-thinking-body">{{ liveThinkingText || '正在生成推理过程…' }}</div>
          </details>
          <div v-if="liveText" class="ga-bubble">
            <div class="ga-bubble-md ga-md" v-html="renderAssistantMarkdown(liveText)" />
          </div>
          <div v-if="liveToolCalls.length" class="ga-live-tools">
            <span v-for="(tc, ti) in liveToolCalls.slice(-5)" :key="ti" class="ga-live-tool-pill" :class="{ done: tc.done }">
              <CheckCircle2 v-if="tc.done" :size="11" />
              <Loader2 v-else :size="11" class="animate-spin" />
              {{ tc.stepLabel }}
            </span>
          </div>
        </div>
      </div>

      <!-- 弹出式交互选择框（有可选项时自动弹出，支持收起/重开与鼠标悬浮查看完整信息） -->
      <div v-if="activeChoicePrompt && !isRunning" class="ga-choice-dock">
        <div v-if="choicePopoverOpen" class="ga-choice-popover">
          <div class="ga-choice-head">
            <div class="ga-choice-head-left">
              <ListChecks :size="14" class="ga-choice-head-icon" />
              <span class="ga-choice-question">{{ activeChoicePrompt.question }}</span>
            </div>
            <button
              type="button"
              class="ga-choice-close"
              title="收起选择框"
              @click="choicePopoverOpen = false; hideHoverPreview(true)"
            >
              <ChevronDown :size="14" />
            </button>
          </div>
          <div class="ga-choice-list">
            <button
              v-for="(opt, oi) in activeChoicePrompt.options"
              :key="opt.id || oi"
              type="button"
              class="ga-choice-item"
              :class="{ 'is-hovered': hoverPreview?.id === (opt.id || String(oi)) }"
              @mouseenter="showHoverPreview($event, {
                id: opt.id || String(oi),
                index: oi + 1,
                title: opt.label,
                detail: opt.detail || opt.summary || opt.label,
                actionHint: opt.needsInput ? '点击填入输入框，补充细节后发送' : '点击立即发送该选择',
                needsInput: Boolean(opt.needsInput),
              })"
              @mouseleave="hideHoverPreview(false)"
              @click="onSelectChoiceOption(opt)"
            >
              <span class="ga-choice-num">{{ oi + 1 }}</span>
              <span class="ga-choice-body">
                <span class="ga-choice-label">{{ opt.label }}</span>
                <span v-if="opt.summary" class="ga-choice-summary">{{ opt.summary }}</span>
              </span>
              <span class="ga-choice-tag" :class="{ 'is-input': opt.needsInput }">
                {{ opt.needsInput ? '补充' : '选择' }}
              </span>
            </button>

            <!-- 永久固定的「自定义输入」选项 -->
            <button
              v-if="!customChoiceOpen"
              type="button"
              class="ga-choice-item is-custom"
              :class="{ 'is-hovered': hoverPreview?.id === '__custom_choice__' }"
              @mouseenter="showHoverPreview($event, {
                id: '__custom_choice__',
                title: '✏️ 自定义输入',
                detail: '不采用以上预设方案，直接输入你自己的想法、具体修改要求或自定义指令发给导演助手。',
                actionHint: '点击展开自定义输入框，回车立即发送',
                needsInput: true,
              })"
              @mouseleave="hideHoverPreview(false)"
              @click="openCustomChoiceInput"
            >
              <span class="ga-choice-num is-custom">
                <Pencil :size="11" />
              </span>
              <span class="ga-choice-body">
                <span class="ga-choice-label">自定义输入…</span>
                <span class="ga-choice-summary">不按预设选项，输入你自己的方案或具体要求</span>
              </span>
              <span class="ga-choice-tag is-input">自定义</span>
            </button>

            <div v-else class="ga-choice-custom-box">
              <input
                ref="customChoiceInputRef"
                v-model="customChoiceDraft"
                type="text"
                class="ga-choice-custom-input"
                placeholder="输入你的自定义想法或具体要求，回车发送…"
                @keydown.enter.prevent="submitCustomChoice"
                @keydown.esc.prevent="customChoiceOpen = false"
              />
              <button
                type="button"
                class="ga-choice-custom-btn primary"
                :disabled="!customChoiceDraft.trim()"
                @click="submitCustomChoice"
              >
                发送
              </button>
              <button
                type="button"
                class="ga-choice-custom-btn"
                @click="customChoiceOpen = false"
              >
                取消
              </button>
            </div>
          </div>
          <div class="ga-choice-foot">鼠标悬浮任意选项可查看完整内容</div>
        </div>
        <button
          v-else
          type="button"
          class="ga-choice-reopen"
          @click="choicePopoverOpen = true"
        >
          <ListChecks :size="13" />
          <span>展开选择框：{{ activeChoicePrompt.question }}（{{ activeChoicePrompt.options.length }} 项）</span>
          <ChevronUp :size="13" />
        </button>
      </div>

      <!-- 上下文快捷指令条（有历史消息时也提供紧凑入口） -->
      <div v-if="messages.length && !isRunning" class="ga-quick-strip">
        <button
          v-for="(chip, idx) in quickChips.slice(0, 3)"
          :key="idx"
          type="button"
          class="ga-chip sm"
          @mouseenter="showHoverPreview($event, {
            id: `chip_${idx}`,
            title: chip.label,
            detail: chip.prompt,
            actionHint: chip.suggestMode ? `点击将切换至「${modeLabel(chip.suggestMode)}」并执行` : '点击立即发送该快捷指令',
            needsInput: false,
          })"
          @mouseleave="hideHoverPreview(false)"
          @click="hideHoverPreview(true); applyChip(chip)"
        >
          {{ chip.label }}
        </button>
      </div>

      <!-- 底部输入区：模式下拉选择 + 文本模型下拉选择紧贴输入框上方 -->
      <footer class="ga-footer">
        <div class="ga-composer-toolbar">
          <!-- 1. 工作模式下拉选择 -->
          <button
            ref="modeBtnRef"
            type="button"
            class="ga-picker-btn"
            :class="[`is-${currentMode}`, { open: openDropdown === 'mode' }]"
            @mouseenter="showHoverPreview($event, {
              id: `mode_cur_${currentMode}`,
              title: `${activeModeObj.icon} ${activeModeObj.label}模式`,
              detail: activeModeObj.desc,
              actionHint: '点击切换「精修顾问 / 监制共创 / 全自动导演」模式',
              needsInput: false,
            })"
            @mouseleave="hideHoverPreview(false)"
            @click.stop="toggleComposerDropdown('mode')"
          >
            <span class="ga-picker-emoji">{{ activeModeObj.icon }}</span>
            <span class="ga-picker-text">{{ activeModeObj.label }}</span>
            <ChevronDown :size="12" class="ga-picker-arrow" :class="{ open: openDropdown === 'mode' }" />
          </button>

          <!-- 2. 文本模型下拉选择 -->
          <button
            ref="modelBtnRef"
            type="button"
            class="ga-picker-btn ga-model-picker-btn"
            :class="{ open: openDropdown === 'model' }"
            :title="currentTextModelTooltip"
            @click.stop="toggleComposerDropdown('model')"
          >
            <img
              v-if="currentTextModelIcon"
              :src="currentTextModelIcon"
              class="ga-model-icon"
              alt=""
            />
            <Cpu v-else :size="12" class="ga-model-fallback-icon" />
            <span class="ga-picker-text mono">{{ currentTextModelLabel }}</span>
            <ChevronDown :size="12" class="ga-picker-arrow" :class="{ open: openDropdown === 'model' }" />
          </button>

          <!-- 3. 导入本地小说/剧本文档 -->
          <input
            ref="docFileInputRef"
            type="file"
            accept=".txt,.md,.markdown,.docx,.doc,.pdf,.rtf,.html,.htm,.srt,.json"
            multiple
            style="display: none"
            @change="onDocInputChange"
          />
          <button
            type="button"
            class="ga-picker-btn ga-doc-picker-btn"
            :disabled="uploadingDoc || isRunning"
            @mouseenter="showHoverPreview($event, {
              id: 'composer_doc_upload',
              title: '📎 导入本地小说 / 剧本文档',
              detail: '点击选择文件或直接把文档拖入助手窗口。\n支持 **.txt（自动识别 UTF-8 / GBK 防乱码）、.docx、.md、.pdf、.rtf**。\n导入后可直接说「做 3 集看看」，全自动导演会自动建剧、按章切分并一集一集出成片。',
              actionHint: '点击选择本地文档（或直接拖拽到本窗口）',
              needsInput: false,
            })"
            @mouseleave="hideHoverPreview(false)"
            @click="docFileInputRef?.click()"
          >
            <Loader2 v-if="uploadingDoc" :size="12" class="ga-spin" />
            <Paperclip v-else :size="12" />
            <span class="ga-picker-text">{{ uploadingDoc ? '解析中…' : '导入文档' }}</span>
          </button>
        </div>

        <!-- 待发送文档附件条 -->
        <div v-if="pendingAttachments.length" class="ga-pending-docs">
          <div
            v-for="(att, ai) in pendingAttachments"
            :key="att.docId"
            class="ga-doc-chip"
            @mouseenter="showHoverPreview($event, {
              id: `pending_doc_${att.docId}`,
              title: `📄 ${att.fileName}`,
              detail: `推测书名：**《${att.titleGuess}》**\n总字数：${formatDocChars(att.charCount)} · 识别到 ${att.chapterCount} 章/段\n\n---\n${att.preview}`,
              actionHint: '发送消息时将自动附带该文档供导演助手读取改编',
              needsInput: false,
            })"
            @mouseleave="hideHoverPreview(false)"
          >
            <FileText :size="12" class="ga-doc-chip-icon" />
            <span class="ga-doc-chip-name">{{ att.fileName }}</span>
            <span class="ga-doc-chip-meta">{{ formatDocChars(att.charCount) }} · {{ att.chapterCount }}章</span>
            <button
              type="button"
              class="ga-doc-chip-remove"
              title="移除文档"
              @click.stop="removePendingAttachment(ai)"
            >
              <X :size="11" />
            </button>
          </div>
        </div>
        <div class="ga-input-wrap" :class="`mode-${currentMode}`">
          <textarea
            ref="inputRef"
            v-model="draft"
            class="ga-textarea"
            rows="2"
            :placeholder="inputPlaceholder"
            @keydown.enter.exact.prevent="sendCurrentDraft"
          />
          <div class="ga-input-actions">
            <button
              v-if="isRunning"
              type="button"
              class="ga-send-btn danger"
              title="中止当前任务"
              @click="abortCurrentRun"
            >
              <Square :size="13" />
              <span>中止</span>
            </button>
            <button
              v-else
              type="button"
              class="ga-send-btn primary"
              :disabled="!draft.trim() && !pendingAttachments.length"
              @click="sendCurrentDraft"
            >
              <Send :size="13" />
              <span>发送</span>
            </button>
          </div>
        </div>
      </footer>

      <!-- 悬浮窗右下角缩放手柄 -->
      <div
        v-if="!isDocked"
        class="ga-resize-handle"
        title="拖拽调整窗口大小"
        @pointerdown="onResizePointerDown"
      />
    </section>

    <!-- 顶层历史会话浮层（挂在根层避免被面板 overflow 裁切及冒泡误关闭） -->
    <div
      v-if="showSessionMenu && isOpen"
      class="ga-session-menu"
      :style="sessionMenuPosStyle"
      @click.stop
    >
      <div class="ga-session-menu-head">
        <span>历史会话（{{ sessions.length }}）</span>
        <div class="ga-session-head-actions">
          <button
            v-if="sessions.length"
            type="button"
            class="ga-mini-btn danger"
            :disabled="clearingAllSessions"
            title="清空全部历史会话"
            @click="confirmClearAllSessions = !confirmClearAllSessions"
          >
            <Trash2 :size="11" /> 清空
          </button>
          <button type="button" class="ga-mini-btn primary" @click="createNewSession">
            <Plus :size="12" /> 新对话
          </button>
        </div>
      </div>

      <div v-if="confirmClearAllSessions && sessions.length" class="ga-session-confirm">
        <span>确定清空全部 {{ sessions.length }} 条历史会话？</span>
        <div class="ga-session-confirm-actions">
          <button
            type="button"
            class="ga-mini-btn danger solid"
            :disabled="clearingAllSessions"
            @click="clearAllHistorySessions"
          >
            {{ clearingAllSessions ? '清空中…' : '确认清空' }}
          </button>
          <button
            type="button"
            class="ga-mini-btn"
            :disabled="clearingAllSessions"
            @click="confirmClearAllSessions = false"
          >
            取消
          </button>
        </div>
      </div>

      <div class="ga-session-list">
        <div
          v-for="s in sessions"
          :key="s.id"
          class="ga-session-item"
          :class="{ active: s.id === activeSessionId }"
          @click="selectSession(s.id)"
        >
          <div class="ga-session-item-main">
            <span class="ga-session-item-title" :title="s.title">{{ s.title }}</span>
            <span class="ga-session-item-meta">
              {{ modeLabel(s.mode) }}
              <template v-if="s.updated_at"> · {{ formatSessionTime(s.updated_at) }}</template>
              <template v-if="s.status === 'running'"> · 运行中</template>
              <template v-else-if="s.status === 'awaiting_confirmation'"> · 待确认</template>
            </span>
          </div>
          <button
            type="button"
            class="ga-session-del"
            :disabled="deletingSessionId === s.id"
            title="删除该历史会话"
            @click.stop="removeSession(s.id)"
          >
            <Loader2 v-if="deletingSessionId === s.id" :size="12" class="animate-spin" />
            <Trash2 v-else :size="12" />
          </button>
        </div>
        <div v-if="!sessions.length" class="ga-session-empty">暂无历史会话</div>
      </div>
    </div>

    <!-- 顶层向上弹出菜单：模式选择 / 文本模型选择（挂在根层避免被面板裁切） -->
    <div
      v-if="openDropdown === 'mode' && isOpen"
      class="ga-dropdown-menu ga-mode-dropdown"
      :style="dropdownPosStyle"
      @click.stop
    >
      <div class="ga-dropdown-head">选择导演助手工作模式</div>
      <button
        v-for="m in MODES"
        :key="m.id"
        type="button"
        class="ga-dropdown-item"
        :class="[{ active: currentMode === m.id }, `is-${m.id}`]"
        @click="pickModeFromMenu(m.id)"
      >
        <span class="ga-dropdown-emoji">{{ m.icon }}</span>
        <span class="ga-dropdown-copy">
          <span class="ga-dropdown-title">{{ m.label }}</span>
          <span class="ga-dropdown-desc">{{ m.desc }}</span>
        </span>
        <Check v-if="currentMode === m.id" :size="14" class="ga-dropdown-check" />
      </button>
    </div>

    <div
      v-if="openDropdown === 'model' && isOpen"
      class="ga-dropdown-menu ga-model-dropdown"
      :style="dropdownPosStyle"
      @click.stop
    >
      <div class="ga-dropdown-head">选择助手文本模型</div>
      <div class="ga-dropdown-scroll">
        <button
          type="button"
          class="ga-dropdown-item compact"
          :class="{ active: selectedTextModelKey === '' }"
          @click="pickTextModel('')"
        >
          <img
            v-if="defaultTextModelIcon"
            :src="defaultTextModelIcon"
            class="ga-model-icon"
            alt=""
          />
          <Cpu v-else :size="13" class="ga-model-fallback-icon" />
          <span class="ga-dropdown-copy">
            <span class="ga-dropdown-title">
              {{ textModelOptions.length ? `默认 (${textModelOptions[0].model})` : '跟随系统默认文本模型' }}
            </span>
          </span>
          <Check v-if="selectedTextModelKey === ''" :size="14" class="ga-dropdown-check" />
        </button>

        <template v-if="tuotuTextOptions.length">
          <div class="ga-dropdown-group">✦ 拓途办公 · 企业首选</div>
          <button
            v-for="o in tuotuTextOptions"
            :key="o.key"
            type="button"
            class="ga-dropdown-item compact"
            :class="{ active: selectedTextModelKey === o.key }"
            @click="pickTextModel(o.key)"
          >
            <img v-if="modelIconUrl(o.provider, o.model)" :src="modelIconUrl(o.provider, o.model)" class="ga-model-icon" alt="" />
            <span v-else class="ga-model-dot" />
            <span class="ga-dropdown-copy">
              <span class="ga-dropdown-title mono">{{ o.model }}</span>
            </span>
            <span v-if="o.priceBadge" class="ga-dropdown-price mono">{{ o.priceBadge }}</span>
            <Check v-if="selectedTextModelKey === o.key" :size="14" class="ga-dropdown-check" />
          </button>
        </template>

        <template v-if="otherTextOptions.length">
          <div v-if="tuotuTextOptions.length" class="ga-dropdown-group">自定义 / 第三方直连</div>
          <button
            v-for="o in otherTextOptions"
            :key="o.key"
            type="button"
            class="ga-dropdown-item compact"
            :class="{ active: selectedTextModelKey === o.key }"
            @click="pickTextModel(o.key)"
          >
            <img v-if="modelIconUrl(o.provider, o.model)" :src="modelIconUrl(o.provider, o.model)" class="ga-model-icon" alt="" />
            <span v-else class="ga-model-dot" />
            <span class="ga-dropdown-copy">
              <span class="ga-dropdown-title mono">{{ o.model }}</span>
              <span v-if="textModelMultiCfg && o.configName" class="ga-dropdown-sub">{{ o.configName }}</span>
            </span>
            <span v-if="o.priceBadge" class="ga-dropdown-price mono">{{ o.priceBadge }}</span>
            <Check v-if="selectedTextModelKey === o.key" :size="14" class="ga-dropdown-check" />
          </button>
        </template>

        <div v-if="!textModelOptions.length" class="ga-dropdown-empty">
          暂未配置启用的文本模型，请前往「设置 → AI 服务」配置
        </div>
      </div>
    </div>

    <!-- 鼠标悬浮选项完整信息预览卡（挂在根层避免被面板 overflow 裁切） -->
    <div
      v-if="hoverPreview && isOpen"
      class="ga-hover-preview"
      :style="hoverPreviewStyle"
      @mouseenter="cancelHideHoverPreview"
      @mouseleave="hideHoverPreview(false)"
    >
      <div class="ga-hover-head">
        <span v-if="hoverPreview.index" class="ga-hover-num">{{ hoverPreview.index }}</span>
        <span class="ga-hover-title">{{ hoverPreview.title }}</span>
      </div>
      <div class="ga-hover-content ga-md" v-html="renderAssistantMarkdown(hoverPreview.detail)" />
      <div class="ga-hover-foot">{{ hoverPreview.actionHint }}</div>
    </div>

    <!-- 联排图大图预览灯箱 -->
    <div v-if="previewImageUrl" class="ga-lightbox" @click="previewImageUrl = ''">
      <img :src="previewImageUrl" alt="大图预览" class="ga-lightbox-img" @click.stop />
      <button type="button" class="ga-lightbox-close" @click="previewImageUrl = ''">
        <X :size="18" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  ArrowUpRight,
  BellRing,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Compass,
  Cpu,
  FileText,
  History,
  ListChecks,
  Loader2,
  MapPin,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { aiConfigAPI, assistantAPI } from '~/composables/useApi'
import { modelIconUrl } from '~/composables/useProviderIcon'
import { ensureFiremuxPricing, formatFiremuxUnitBadge, isFiremuxConfig, isTokensatuConfig } from '~/composables/useFiremuxPricing'
import { resolveTextModelSelection } from '~/utils/text-model-selection'
import {
  navigateToAssistantTarget,
  triggerActivePageRefresh,
  useAssistantContext,
} from '~/composables/useAssistantContext'
import {
  extractChoicesFromMarkdown,
  renderAssistantMarkdown,
} from '~/utils/assistant-markdown'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

type AssistantMode = 'advisor' | 'co_producer' | 'autopilot'

const MODES: Array<{ id: AssistantMode; icon: string; label: string; desc: string }> = [
  { id: 'advisor', icon: '🎯', label: '精修顾问', desc: '仅执行本次指令（改提示词/修单镜/体检），绝不擅自推进烧额度步骤' },
  { id: 'co_producer', icon: '🎬', label: '监制共创', desc: '自动推进流水线，在「资产定妆」与「分镜开拍前」双卡点暂停向你确认' },
  { id: 'autopilot', icon: '🚀', label: '全自动导演', desc: '从当前进度无人值守直出精剪成片，严守片尾钩子完整性铁律' },
]

const STORAGE_ORB_KEY = 'tuotu_assistant_orb_pos_v1'
const STORAGE_WIN_KEY = 'tuotu_assistant_win_rect_v1'
const STORAGE_PREF_KEY = 'tuotu_assistant_prefs_v1'
const STORAGE_MODEL_KEY = 'tuotu_assistant_text_model_v1'

const { pageContext, quickChips } = useAssistantContext()

// UI 布局状态
const isOpen = ref(false)
const isDocked = ref(false)
const autoFollow = ref(false)
const showSessionMenu = ref(false)
const sessionBtnRef = ref<HTMLButtonElement | null>(null)
const sessionMenuPos = reactive({ top: 56, left: 12, width: 300 })
const deletingSessionId = ref<number | null>(null)
const confirmClearAllSessions = ref(false)
const clearingAllSessions = ref(false)
const previewImageUrl = ref('')
const viewportW = ref(1280)
const viewportH = ref(800)

const orbPos = reactive({ x: 1180, y: 680 })
const winRect = reactive({ x: 760, y: 100, w: 460, h: 640 })

// 底部模式 & 文本模型下拉菜单状态
const openDropdown = ref<'mode' | 'model' | null>(null)
const dropdownPos = reactive({ left: 0, bottom: 0, width: 280 })
const modeBtnRef = ref<HTMLButtonElement | null>(null)
const modelBtnRef = ref<HTMLButtonElement | null>(null)
const docFileInputRef = ref<HTMLInputElement | null>(null)
const uploadingDoc = ref(false)
const isDraggingFile = ref(false)
let dragDepth = 0
interface PendingDocAttachment {
  docId: string
  fileName: string
  charCount: number
  chapterCount: number
  titleGuess: string
  preview: string
}
const pendingAttachments = ref<PendingDocAttachment[]>([])
const textConfigs = ref<any[]>([])
const selectedTextModelKey = ref('')

// 弹出选择框 & 鼠标悬浮完整预览状态
const choicePopoverOpen = ref(true)
const dismissedChoiceKey = ref('')
const customChoiceOpen = ref(false)
const customChoiceDraft = ref('')
const customChoiceInputRef = ref<HTMLInputElement | null>(null)
const hoverPreview = ref<{
  id: string
  index?: number
  title: string
  detail: string
  actionHint: string
  needsInput?: boolean
  x: number
  y: number
} | null>(null)
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null

// 会话与消息状态
const sessions = ref<any[]>([])
const activeSessionId = ref<number | null>(null)
const currentSession = ref<any | null>(null)
const currentMode = ref<AssistantMode>('advisor')
const messages = ref<any[]>([])
const draft = ref('')
const busyCardId = ref('')
const feedbackPendingMode = ref(false)

// 实时运行态
const isRunning = ref(false)
const liveStepLabel = ref('')
const liveThinkingChars = ref(0)
const liveThinkingText = ref('')
const liveText = ref('')
const liveToolCalls = ref<Array<{ toolName: string; stepLabel: string; done?: boolean }>>([])
let activeEventSource: EventSource | null = null

const scrollRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLTextAreaElement | null>(null)

const activeModeObj = computed(() => MODES.find(m => m.id === currentMode.value) || MODES[0])

function parseConfigModels(cfg: any): string[] {
  if (!cfg) return []
  if (Array.isArray(cfg.model)) return cfg.model.map((m: any) => String(m || '').trim()).filter(Boolean)
  if (typeof cfg.model === 'string') {
    const raw = cfg.model.trim()
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed.map((m: any) => String(m || '').trim()).filter(Boolean)
    } catch { /* plain string */ }
    return [raw]
  }
  return []
}

const textModelOptions = computed(() => {
  const seen = new Set<string>()
  const out: Array<{
    key: string
    model: string
    provider: string
    configId: number
    isTuotu: boolean
    configName: string
    priceBadge: string
  }> = []
  const sorted = [...textConfigs.value]
    .filter(c => c.is_active)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))
  for (const c of sorted) {
    for (const m of parseConfigModels(c)) {
      const key = `${c.provider}/${m}`
      if (seen.has(key)) continue
      seen.add(key)
      const tuotu = isTokensatuConfig(c)
      out.push({
        key,
        model: m,
        provider: c.provider,
        configId: c.id,
        isTuotu: tuotu,
        configName: tuotu ? '拓途办公' : (c.name || c.provider),
        priceBadge: isFiremuxConfig(c) ? formatFiremuxUnitBadge(m) : '',
      })
    }
  }
  return out
})

const tuotuTextOptions = computed(() => textModelOptions.value.filter(o => o.isTuotu))
const otherTextOptions = computed(() => textModelOptions.value.filter(o => !o.isTuotu))
const textModelMultiCfg = computed(() => new Set(textModelOptions.value.map(o => o.configId)).size > 1)

const activeTextOption = computed(() => {
  if (!textModelOptions.value.length) return null
  if (!selectedTextModelKey.value) return textModelOptions.value[0]
  return textModelOptions.value.find(o => o.key === selectedTextModelKey.value || o.model === selectedTextModelKey.value)
    || textModelOptions.value[0]
})

const defaultTextModelIcon = computed(() => {
  const first = textModelOptions.value[0]
  return first ? modelIconUrl(first.provider, first.model) : ''
})

const currentTextModelIcon = computed(() => {
  const opt = activeTextOption.value
  return opt ? modelIconUrl(opt.provider, opt.model) : ''
})

const currentTextModelLabel = computed(() => {
  if (!textModelOptions.value.length) return '默认模型'
  if (!selectedTextModelKey.value) return `默认 · ${textModelOptions.value[0].model}`
  return activeTextOption.value?.model || selectedTextModelKey.value
})

const currentTextModelTooltip = computed(() => {
  const opt = activeTextOption.value
  if (!opt) return '选择助手使用的文本模型'
  return `文本模型：${opt.model}${opt.configName ? `（${opt.configName}）` : ''}`
})

const dropdownPosStyle = computed(() => ({
  left: `${dropdownPos.left}px`,
  bottom: `${dropdownPos.bottom}px`,
  width: `${dropdownPos.width}px`,
}))

const sessionMenuPosStyle = computed(() => ({
  top: `${sessionMenuPos.top}px`,
  left: `${sessionMenuPos.left}px`,
  width: `${sessionMenuPos.width}px`,
}))

function updateSessionMenuPos() {
  if (typeof window === 'undefined' || !sessionBtnRef.value) return
  const rect = sessionBtnRef.value.getBoundingClientRect()
  const menuW = Math.min(308, window.innerWidth - 24)
  sessionMenuPos.width = menuW
  sessionMenuPos.left = Math.min(Math.max(12, rect.right - menuW), Math.max(12, window.innerWidth - menuW - 12))
  sessionMenuPos.top = Math.min(rect.bottom + 8, Math.max(12, window.innerHeight - 160))
}

function toggleSessionMenu() {
  hideHoverPreview(true)
  openDropdown.value = null
  confirmClearAllSessions.value = false
  if (showSessionMenu.value) {
    showSessionMenu.value = false
    return
  }
  updateSessionMenuPos()
  showSessionMenu.value = true
  void refreshSessionsList()
}

function formatSessionTime(iso?: string | null): string {
  if (!iso) return ''
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const diffMs = Date.now() - dt.getTime()
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}分钟前`
  const nowDt = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  if (dt.getFullYear() === nowDt.getFullYear() && dt.getMonth() === nowDt.getMonth() && dt.getDate() === nowDt.getDate()) {
    return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`
  }
  return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
}

async function loadTextModels() {
  try {
    const list = await aiConfigAPI.list('text')
    textConfigs.value = Array.isArray(list) ? list : []
    const firemux = textConfigs.value.find(c => isFiremuxConfig(c))
    if (firemux) void ensureFiremuxPricing(firemux.base_url)
  } catch { /* ignore */ }
}

function closeAllDropdowns() {
  showSessionMenu.value = false
  confirmClearAllSessions.value = false
  openDropdown.value = null
}

function toggleComposerDropdown(kind: 'mode' | 'model') {
  hideHoverPreview(true)
  showSessionMenu.value = false
  if (openDropdown.value === kind) {
    openDropdown.value = null
    return
  }
  if (kind === 'model') void loadTextModels()
  const btn = kind === 'mode' ? modeBtnRef.value : modelBtnRef.value
  const menuW = kind === 'mode' ? 300 : 320
  if (btn && typeof window !== 'undefined') {
    const rect = btn.getBoundingClientRect()
    dropdownPos.width = Math.min(menuW, window.innerWidth - 24)
    dropdownPos.left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - dropdownPos.width - 12))
    dropdownPos.bottom = Math.max(12, window.innerHeight - rect.top + 8)
  }
  openDropdown.value = kind
}

async function pickModeFromMenu(mode: AssistantMode) {
  openDropdown.value = null
  await setMode(mode)
}

function pickTextModel(key: string) {
  selectedTextModelKey.value = key
  openDropdown.value = null
  if (typeof window !== 'undefined') {
    try { localStorage.setItem(STORAGE_MODEL_KEY, key) } catch { /* ignore */ }
  }
}

function resolveAssistantTextModel() {
  if (textModelOptions.value.length) {
    return resolveTextModelSelection(textModelOptions.value, selectedTextModelKey.value)
  }
  return {
    model: pageContext.value.models?.textModel,
    configId: pageContext.value.models?.textConfigId,
  }
}

const pendingCheckpoint = computed(() => currentSession.value?.pending_checkpoint || null)
const hasPendingCheckpoint = computed(() => Boolean(pendingCheckpoint.value && currentSession.value?.status === 'awaiting_confirmation'))
const pendingCheckpointTitle = computed(() => pendingCheckpoint.value?.title || '关键卡点')

const inputPlaceholder = computed(() => {
  if (feedbackPendingMode.value) return '输入你对当前卡点的修改意见，回车发送…'
  if (pageContext.value.focusedItem?.kind === 'storyboard') {
    return `直接说对第 ${pageContext.value.focusedItem.number || ''} 镜的修改要求，或托管推进…`
  }
  if (pageContext.value.focusedItem?.name) {
    return `直接说对「${pageContext.value.focusedItem.name}」提示词的调整要求…`
  }
  return '告诉导演助手你想改什么提示词，或托管制作当前剧集（Enter 发送）…'
})

const panelStyle = computed(() => {
  if (isDocked.value) {
    return {
      right: '0px',
      top: '0px',
      width: '450px',
      height: '100vh',
    }
  }
  return {
    left: `${winRect.x}px`,
    top: `${winRect.y}px`,
    width: `${winRect.w}px`,
    height: `${winRect.h}px`,
  }
})

// 提取最新一条助手消息中的交互式选择项（优先显式 choice_prompt 卡片，否则智能回退解析 Markdown 有序选项）
const activeChoicePrompt = computed(() => {
  if (!messages.value.length) return null
  const last = messages.value[messages.value.length - 1]
  if (!last || last.role !== 'assistant') return null
  const explicit = Array.isArray(last.cards)
    ? [...last.cards].reverse().find((c: any) => c?.type === 'choice_prompt' && Array.isArray(c.options) && c.options.length >= 2)
    : null
  const resolved = explicit || extractChoicesFromMarkdown(last.content || '')
  if (!resolved) return null
  const key = `${last.id}:${resolved.id}`
  if (dismissedChoiceKey.value === key) return null
  return { ...resolved, _key: key }
})

watch(() => activeChoicePrompt.value?._key, (nextKey, prevKey) => {
  if (nextKey && nextKey !== prevKey) {
    choicePopoverOpen.value = true
    customChoiceOpen.value = false
    customChoiceDraft.value = ''
  }
})

const hoverPreviewStyle = computed(() => {
  if (!hoverPreview.value) return {}
  return {
    left: `${hoverPreview.value.x}px`,
    top: `${hoverPreview.value.y}px`,
  }
})

function cancelHideHoverPreview() {
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function showHoverPreview(
  e: MouseEvent,
  item: { id: string; index?: number; title: string; detail: string; actionHint: string; needsInput?: boolean },
) {
  cancelHideHoverPreview()
  if (typeof window === 'undefined') return
  const el = e.currentTarget as HTMLElement | null
  const rect = el?.getBoundingClientRect()
  const cardW = 340
  const estH = 220
  let x = 16
  let y = 16
  if (rect) {
    // 优先放在选项框/面板左侧（不挡鼠标上下滑选其他选项）；左侧空间不足时放到选项正上方
    const panelLeft = isDocked.value ? viewportW.value - 450 : winRect.x
    if (panelLeft - cardW - 14 >= 12) {
      x = panelLeft - cardW - 12
      y = Math.min(Math.max(12, rect.top - 12), Math.max(12, viewportH.value - estH - 16))
    } else if (rect.right + cardW + 14 <= viewportW.value - 12) {
      x = rect.right + 12
      y = Math.min(Math.max(12, rect.top - 12), Math.max(12, viewportH.value - estH - 16))
    } else {
      x = Math.min(Math.max(12, rect.left), Math.max(12, viewportW.value - cardW - 12))
      y = Math.max(12, rect.top - estH - 10)
    }
  }
  hoverPreview.value = { ...item, x, y }
}

function hideHoverPreview(immediate = false) {
  cancelHideHoverPreview()
  if (immediate) {
    hoverPreview.value = null
    return
  }
  hoverHideTimer = setTimeout(() => {
    hoverPreview.value = null
  }, 130)
}

async function onSelectChoiceOption(opt: any) {
  hideHoverPreview(true)
  customChoiceOpen.value = false
  if (activeChoicePrompt.value?._key) {
    dismissedChoiceKey.value = activeChoicePrompt.value._key
  }
  if (opt.needsInput) {
    draft.value = `我选择「${opt.label}」：`
    nextTick(() => inputRef.value?.focus())
    return
  }
  draft.value = opt.replyText || `我选择「${opt.label}」${opt.summary ? `：${opt.summary}` : ''}`
  await sendCurrentDraft()
}

function openCustomChoiceInput() {
  hideHoverPreview(true)
  customChoiceOpen.value = true
  nextTick(() => customChoiceInputRef.value?.focus())
}

async function submitCustomChoice() {
  const text = customChoiceDraft.value.trim()
  if (!text) return
  customChoiceOpen.value = false
  customChoiceDraft.value = ''
  if (activeChoicePrompt.value?._key) {
    dismissedChoiceKey.value = activeChoicePrompt.value._key
  }
  draft.value = text
  await sendCurrentDraft()
}

function modeLabel(m: string) {
  return MODES.find(item => item.id === m)?.label || '精修顾问'
}

function clampPositions() {
  if (typeof window === 'undefined') return
  viewportW.value = window.innerWidth
  viewportH.value = window.innerHeight
  orbPos.x = Math.min(Math.max(14, orbPos.x), Math.max(14, viewportW.value - 66))
  orbPos.y = Math.min(Math.max(14, orbPos.y), Math.max(14, viewportH.value - 66))
  winRect.w = Math.min(Math.max(360, winRect.w), Math.max(360, viewportW.value - 24))
  winRect.h = Math.min(Math.max(460, winRect.h), Math.max(460, viewportH.value - 24))
  winRect.x = Math.min(Math.max(12, winRect.x), Math.max(12, viewportW.value - winRect.w - 12))
  winRect.y = Math.min(Math.max(12, winRect.y), Math.max(12, viewportH.value - winRect.h - 12))
  if (showSessionMenu.value) updateSessionMenuPos()
}

function saveLayoutPrefs() {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(STORAGE_ORB_KEY, JSON.stringify({ x: orbPos.x, y: orbPos.y }))
    localStorage.setItem(STORAGE_WIN_KEY, JSON.stringify({ x: winRect.x, y: winRect.y, w: winRect.w, h: winRect.h }))
    localStorage.setItem(STORAGE_PREF_KEY, JSON.stringify({ isDocked: isDocked.value, autoFollow: autoFollow.value }))
  } catch { /* ignore */ }
}

function syncDockedBodyClass() {
  if (typeof document === 'undefined') return
  const active = isOpen.value && isDocked.value
  document.documentElement.classList.toggle('assistant-docked', active)
  if (active) document.documentElement.dataset.gaDocked = 'true'
  else delete document.documentElement.dataset.gaDocked
  document.documentElement.style.setProperty('--assistant-dock-w', active ? '450px' : '0px')
}

function scrollToBottom() {
  nextTick(() => {
    if (scrollRef.value) {
      scrollRef.value.scrollTop = scrollRef.value.scrollHeight
    }
  })
}

// ─── 悬浮球拖拽与点击区分 ────────────────────────────────────────────────────
function onOrbPointerDown(e: PointerEvent) {
  if ((e.target as HTMLElement)?.closest('.ga-orb-pill')) return
  const startX = e.clientX
  const startY = e.clientY
  const origX = orbPos.x
  const origY = orbPos.y
  let moved = false

  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - startX
    const dy = ev.clientY - startY
    if (Math.hypot(dx, dy) >= 5) moved = true
    if (!moved) return
    orbPos.x = Math.min(Math.max(14, origX + dx), viewportW.value - 66)
    orbPos.y = Math.min(Math.max(14, origY + dy), viewportH.value - 66)
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    if (moved) {
      saveLayoutPrefs()
    } else {
      openPanel()
    }
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

// ─── 悬浮窗标题栏拖拽 ────────────────────────────────────────────────────────
function onHeaderPointerDown(e: PointerEvent) {
  if (isDocked.value) return
  const startX = e.clientX
  const startY = e.clientY
  const origX = winRect.x
  const origY = winRect.y

  const onMove = (ev: PointerEvent) => {
    winRect.x = Math.min(Math.max(12, origX + (ev.clientX - startX)), viewportW.value - winRect.w - 12)
    winRect.y = Math.min(Math.max(12, origY + (ev.clientY - startY)), viewportH.value - winRect.h - 12)
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    saveLayoutPrefs()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

// ─── 悬浮窗右下角缩放 ────────────────────────────────────────────────────────
function onResizePointerDown(e: PointerEvent) {
  e.preventDefault()
  const startX = e.clientX
  const startY = e.clientY
  const origW = winRect.w
  const origH = winRect.h

  const onMove = (ev: PointerEvent) => {
    winRect.w = Math.min(Math.max(360, origW + (ev.clientX - startX)), viewportW.value - winRect.x - 12)
    winRect.h = Math.min(Math.max(460, origH + (ev.clientY - startY)), viewportH.value - winRect.y - 12)
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    saveLayoutPrefs()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

function openPanel() {
  if (!isDocked.value) {
    // 智能锚定到悬浮球附近并避免超出视口
    const preferredX = orbPos.x > viewportW.value / 2
      ? orbPos.x - winRect.w + 52
      : orbPos.x
    const preferredY = orbPos.y > viewportH.value / 2
      ? orbPos.y - winRect.h + 52
      : orbPos.y
    winRect.x = preferredX
    winRect.y = preferredY
    clampPositions()
  }
  isOpen.value = true
  syncDockedBodyClass()
  void loadTextModels()
  void ensureSessionLoaded()
  scrollToBottom()
}

function closePanel() {
  isOpen.value = false
  closeAllDropdowns()
  hideHoverPreview(true)
  syncDockedBodyClass()
}

function toggleDock() {
  isDocked.value = !isDocked.value
  saveLayoutPrefs()
  syncDockedBodyClass()
}

function toggleAutoFollow() {
  autoFollow.value = !autoFollow.value
  saveLayoutPrefs()
  toast.info(autoFollow.value ? '已开启视图自动跟随' : '已关闭视图自动跟随')
}

// ─── SSE 订阅（与后端独立运行器断线重连）─────────────────────────────────────
function closeEventSource() {
  if (activeEventSource) {
    activeEventSource.close()
    activeEventSource = null
  }
}

function attachSessionStream(sessionId: number) {
  closeEventSource()
  if (typeof window === 'undefined') return
  const es = new EventSource(assistantAPI.eventsUrl(sessionId))
  activeEventSource = es

  let terminalReceived = false
  es.addEventListener('session-state', (e: MessageEvent) => {
    const data = JSON.parse(e.data || '{}')
    const sess = data.session
    if (sess && sess.status !== 'running') {
      // 若任务在建连前已结束且超过保留窗，短延时后兜底拉取最新消息解除运行态
      setTimeout(async () => {
        if (terminalReceived || activeSessionId.value !== sessionId) return
        isRunning.value = false
        liveText.value = ''
        liveStepLabel.value = ''
        liveToolCalls.value = []
        closeEventSource()
        try {
          const latest = await assistantAPI.getSession(sessionId)
          currentSession.value = latest.session
          messages.value = latest.messages || []
          scrollToBottom()
        } catch { /* ignore */ }
      }, 250)
    }
  })

  es.addEventListener('run-start', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    isRunning.value = true
    liveText.value = ''
    liveThinkingChars.value = 0
    liveThinkingText.value = ''
    liveToolCalls.value = []
    liveStepLabel.value = data.step_label || '正在执行…'
    scrollToBottom()
  })

  es.addEventListener('step-progress', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    if (data.label) liveStepLabel.value = data.label
  })

  es.addEventListener('thinking', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    liveThinkingChars.value = Number(data.totalReasoningChars || 0)
    if (typeof data.text === 'string' && data.text) {
      liveThinkingText.value = data.text
    }
  })

  es.addEventListener('text-delta', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    if (typeof data.delta === 'string') {
      liveText.value += data.delta
      scrollToBottom()
    }
  })

  es.addEventListener('tool-call', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    liveStepLabel.value = data.stepLabel || data.toolName
    liveToolCalls.value.push({ toolName: data.toolName, stepLabel: data.stepLabel || data.toolName, done: false })
    scrollToBottom()
  })

  es.addEventListener('tool-result', (e: MessageEvent) => {
    const data = JSON.parse(e.data)
    const pending = [...liveToolCalls.value].reverse().find(t => t.toolName === data.toolName && !t.done)
    if (pending) pending.done = true
  })

  es.addEventListener('ui-refresh', (e: MessageEvent) => {
    const scope = JSON.parse(e.data || '{}')
    void triggerActivePageRefresh()
    if (autoFollow.value && (scope.stage || scope.storyboardId)) {
      void navigateToAssistantTarget({
        stage: scope.stage,
        storyboardId: scope.storyboardId,
      })
    }
  })

  es.addEventListener('run-done', (e: MessageEvent) => {
    terminalReceived = true
    const data = JSON.parse(e.data)
    isRunning.value = false
    liveText.value = ''
    liveStepLabel.value = ''
    liveThinkingChars.value = 0
    liveThinkingText.value = ''
    liveToolCalls.value = []
    if (data.message && !messages.value.some(m => m.id === data.message.id)) {
      messages.value.push(data.message)
    }
    if (currentSession.value) {
      currentSession.value.status = data.status || 'idle'
      currentSession.value.pending_checkpoint = data.pending_checkpoint || null
    }
    closeEventSource()
    void refreshSessionsList()
    void triggerActivePageRefresh()
    scrollToBottom()
  })

  es.addEventListener('run-error', (e: MessageEvent) => {
    terminalReceived = true
    const data = JSON.parse(e.data)
    isRunning.value = false
    liveText.value = ''
    liveStepLabel.value = ''
    liveThinkingChars.value = 0
    liveThinkingText.value = ''
    liveToolCalls.value = []
    if (data.assistant_message && !messages.value.some(m => m.id === data.assistant_message.id)) {
      messages.value.push(data.assistant_message)
    }
    if (currentSession.value) {
      currentSession.value.status = data.aborted ? 'idle' : 'error'
    }
    closeEventSource()
    void refreshSessionsList()
    scrollToBottom()
  })

  es.onerror = () => {
    // 浏览器断开或任务完成自动关闭；若后台仍在跑，稍后重连一次
    if (!isRunning.value) closeEventSource()
  }
}

// ─── 会话加载、新建与切换 ────────────────────────────────────────────────────
async function refreshSessionsList() {
  try {
    const res = await assistantAPI.listSessions(pageContext.value.dramaId || null)
    sessions.value = res.sessions || []
    return res
  } catch {
    return { sessions: [], recommended_session_id: null }
  }
}

async function selectSession(id: number) {
  showSessionMenu.value = false
  confirmClearAllSessions.value = false
  feedbackPendingMode.value = false
  dismissedChoiceKey.value = ''
  customChoiceOpen.value = false
  closeEventSource()
  try {
    const data = await assistantAPI.getSession(id)
    activeSessionId.value = id
    currentSession.value = data.session
    currentMode.value = (data.session?.mode as AssistantMode) || 'advisor'
    messages.value = data.messages || []
    isRunning.value = data.session?.status === 'running'
    if (isRunning.value) {
      liveStepLabel.value = data.session?.active_run?.step_label || '后台任务执行中…'
      liveText.value = data.session?.active_run?.text || ''
      liveThinkingText.value = data.session?.active_run?.reasoning_text || ''
      liveThinkingChars.value = liveThinkingText.value.length
      liveToolCalls.value = data.session?.active_run?.tool_calls || []
      attachSessionStream(id)
    } else {
      liveStepLabel.value = ''
      liveText.value = ''
      liveThinkingText.value = ''
      liveThinkingChars.value = 0
      liveToolCalls.value = []
    }
    scrollToBottom()
  } catch (e: any) {
    toast.error(e?.message || '加载会话失败')
  }
}

async function createNewSession() {
  showSessionMenu.value = false
  confirmClearAllSessions.value = false
  feedbackPendingMode.value = false
  closeEventSource()
  try {
    const s = await assistantAPI.createSession({
      drama_id: pageContext.value.dramaId || null,
      episode_id: pageContext.value.episodeId || null,
      mode: currentMode.value,
    })
    activeSessionId.value = s.id
    currentSession.value = s
    messages.value = []
    isRunning.value = false
    liveText.value = ''
    liveStepLabel.value = ''
    await refreshSessionsList()
  } catch (e: any) {
    toast.error(e?.message || '新建对话失败')
  }
}

async function removeSession(id: number) {
  if (deletingSessionId.value === id) return
  deletingSessionId.value = id
  const wasActive = activeSessionId.value === id
  try {
    await assistantAPI.deleteSession(id)
    const res = await refreshSessionsList()
    toast.success('已删除历史会话')
    if (wasActive) {
      if (res.recommended_session_id) {
        await selectSession(res.recommended_session_id)
      } else {
        await createNewSession()
      }
    }
  } catch (e: any) {
    toast.error(e?.message || '删除会话失败')
  } finally {
    if (deletingSessionId.value === id) deletingSessionId.value = null
  }
}

async function clearAllHistorySessions() {
  if (clearingAllSessions.value) return
  clearingAllSessions.value = true
  try {
    const res = await assistantAPI.clearSessions()
    confirmClearAllSessions.value = false
    showSessionMenu.value = false
    toast.success(`已清空 ${res?.deleted_count ?? sessions.value.length} 条历史会话`)
    await createNewSession()
  } catch (e: any) {
    toast.error(e?.message || '清空历史会话失败')
  } finally {
    clearingAllSessions.value = false
  }
}

async function ensureSessionLoaded() {
  const res = await refreshSessionsList()
  if (activeSessionId.value && sessions.value.some(s => s.id === activeSessionId.value)) {
    // 若当前会话未加载消息则加载一次
    if (!currentSession.value) await selectSession(activeSessionId.value)
    return
  }
  if (res.recommended_session_id) {
    await selectSession(res.recommended_session_id)
  } else {
    await createNewSession()
  }
}

async function setMode(mode: AssistantMode) {
  currentMode.value = mode
  if (activeSessionId.value) {
    try {
      const updated = await assistantAPI.updateSession(activeSessionId.value, { mode })
      currentSession.value = updated
      void refreshSessionsList()
    } catch { /* ignore */ }
  }
}

async function applyChip(chip: { label: string; prompt: string; suggestMode?: AssistantMode }) {
  if (chip.suggestMode && currentMode.value !== chip.suggestMode) {
    await setMode(chip.suggestMode)
  }
  draft.value = chip.prompt
  await sendCurrentDraft()
}

function mediaUrl(u?: string | null): string {
  const s = String(u || '').trim()
  if (!s) return ''
  if (/^(?:https?:|data:|blob:|\/)/i.test(s)) return s
  return `/${s}`
}

function formatDocChars(n?: number): string {
  const num = Number(n || 0)
  if (!num) return ''
  if (num >= 10000) return `${(num / 10000).toFixed(1)}万字`
  return `${num}字`
}

async function ingestDocumentFiles(files: FileList | File[]) {
  const arr = Array.from(files || [])
  if (!arr.length) return
  uploadingDoc.value = true
  try {
    for (const file of arr) {
      const res = await assistantAPI.uploadDocument(file)
      pendingAttachments.value.push({
        docId: res.doc_id,
        fileName: res.file_name,
        charCount: res.char_count,
        chapterCount: res.chapter_count,
        titleGuess: res.title_guess,
        preview: res.preview,
      })
      toast.success(`已导入《${res.file_name}》（${formatDocChars(res.char_count)}）`)
    }
    nextTick(() => inputRef.value?.focus())
  } catch (e: any) {
    toast.error(e?.message || '文档解析失败')
  } finally {
    uploadingDoc.value = false
  }
}

async function onDocInputChange(ev: Event) {
  const input = ev.target as HTMLInputElement | null
  if (input?.files?.length) {
    await ingestDocumentFiles(input.files)
    input.value = ''
  }
}

function onWindowDragEnter(ev: DragEvent) {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  dragDepth++
  isDraggingFile.value = true
}

function onWindowDragLeave(ev: DragEvent) {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) isDraggingFile.value = false
}

async function onWindowDrop(ev: DragEvent) {
  dragDepth = 0
  isDraggingFile.value = false
  if (isRunning.value) {
    toast.info('当前任务正在运行，请等待完成或中止后再导入文档')
    return
  }
  const files = ev.dataTransfer?.files
  if (files?.length) {
    await ingestDocumentFiles(files)
  }
}

function removePendingAttachment(idx: number) {
  pendingAttachments.value.splice(idx, 1)
  hideHoverPreview(true)
}

async function sendCurrentDraft() {
  const rawDraft = draft.value.trim()
  const atts = [...pendingAttachments.value]
  if ((!rawDraft && !atts.length) || isRunning.value) return
  const content = rawDraft || `请读取我上传的文档《${atts[0].fileName}》，按内容规划并推进制作。`
  if (!activeSessionId.value) {
    await ensureSessionLoaded()
  }
  if (!activeSessionId.value) return

  const isFeedback = feedbackPendingMode.value && hasPendingCheckpoint.value
  feedbackPendingMode.value = false
  draft.value = ''
  pendingAttachments.value = []
  closeAllDropdowns()
  const chosenModel = resolveAssistantTextModel()
  const compactAttachments = atts.map(a => ({
    docId: a.docId,
    fileName: a.fileName,
    charCount: a.charCount,
    chapterCount: a.chapterCount,
    titleGuess: a.titleGuess,
  }))
  const effectivePageContext = compactAttachments.length
    ? { ...pageContext.value, attachments: compactAttachments }
    : pageContext.value

  try {
    const res = isFeedback
      ? await assistantAPI.checkpointAction(activeSessionId.value, {
          action: 'feedback',
          feedback: content,
          page_context: effectivePageContext,
          model: chosenModel.model,
          config_id: chosenModel.configId,
        })
      : await assistantAPI.sendMessage(activeSessionId.value, {
          content,
          mode: currentMode.value,
          page_context: effectivePageContext,
          model: chosenModel.model,
          config_id: chosenModel.configId,
          ...(compactAttachments.length ? { attachments: compactAttachments } : {}),
        })

    if (res.user_message) {
      messages.value.push(res.user_message)
    }
    currentSession.value = res.session
    isRunning.value = true
    liveStepLabel.value = '正在理解当前页面上下文…'
    liveText.value = ''
    liveToolCalls.value = []
    attachSessionStream(activeSessionId.value)
    scrollToBottom()
  } catch (e: any) {
    toast.error(e?.message || '发送失败')
    draft.value = rawDraft
    pendingAttachments.value = atts
  }
}

async function approveCheckpoint() {
  if (!activeSessionId.value || isRunning.value) return
  try {
    const res = await assistantAPI.checkpointAction(activeSessionId.value, {
      action: 'approve',
      page_context: pageContext.value,
    })
    if (res.user_message) messages.value.push(res.user_message)
    currentSession.value = res.session
    isRunning.value = true
    liveStepLabel.value = '已确认卡点，正在推进下一阶段…'
    liveText.value = ''
    liveToolCalls.value = []
    attachSessionStream(activeSessionId.value)
    scrollToBottom()
  } catch (e: any) {
    toast.error(e?.message || '确认推进失败')
  }
}

function focusFeedbackInput() {
  feedbackPendingMode.value = true
  nextTick(() => inputRef.value?.focus())
}

async function abortCurrentRun() {
  if (!activeSessionId.value) return
  liveStepLabel.value = '正在中止当前任务…'
  try {
    const res = await assistantAPI.abortRun(activeSessionId.value)
    if (res && res.aborted === false) {
      // 后端已无在途任务（例如刚重启服务），立即释放前端运行态
      isRunning.value = false
      liveText.value = ''
      liveStepLabel.value = ''
      liveThinkingChars.value = 0
      liveThinkingText.value = ''
      liveToolCalls.value = []
      if (currentSession.value) currentSession.value.status = 'idle'
      closeEventSource()
      await refreshSessionsList()
      toast.info('已中止并复位会话状态')
    } else {
      toast.info('已发送中止指令')
    }
  } catch (e: any) {
    toast.error(e?.message || '中止失败')
  }
}

// ─── 提示词对比卡片：一键撤销 & 一键重抽 ─────────────────────────────────────
async function onRevertPrompt(card: any) {
  busyCardId.value = card.id
  try {
    await assistantAPI.revertPromptDiff({
      target_kind: card.targetKind,
      target_id: card.targetId,
      before_prompt: card.beforePrompt || '',
    })
    card.undone = true
    toast.success(`已恢复「${card.label}」旧提示词`)
    await triggerActivePageRefresh()
  } catch (e: any) {
    toast.error(e?.message || '撤销失败')
  } finally {
    busyCardId.value = ''
  }
}

async function onRegeneratePrompt(card: any) {
  busyCardId.value = card.id
  try {
    await assistantAPI.regeneratePromptDiff({
      target_kind: card.targetKind,
      target_id: card.targetId,
      parent_id: card.parentId,
      episode_id: card.episodeId || pageContext.value.episodeId,
    })
    toast.success(`已使用新提示词提交「${card.label}」重抽任务`)
    await triggerActivePageRefresh()
  } catch (e: any) {
    toast.error(e?.message || '触发重抽失败')
  } finally {
    busyCardId.value = ''
  }
}

// 切剧目时自动切换到该剧目最近会话（前提：当前无活跃运行任务）
watch(() => pageContext.value.dramaId, async (newDramaId, oldDramaId) => {
  if (!newDramaId || newDramaId === oldDramaId || isRunning.value) return
  const res = await refreshSessionsList()
  const matched = (res.sessions || []).find((s: any) => Number(s.drama_id) === Number(newDramaId))
  if (matched && matched.id !== activeSessionId.value) {
    await selectSession(matched.id)
  }
})

onMounted(() => {
  if (typeof window === 'undefined') return
  viewportW.value = window.innerWidth
  viewportH.value = window.innerHeight
  orbPos.x = viewportW.value - 78
  orbPos.y = viewportH.value - 86
  winRect.x = Math.max(16, viewportW.value - 450)
  winRect.y = Math.max(24, viewportH.value - 660)

  try {
    const savedOrb = JSON.parse(localStorage.getItem(STORAGE_ORB_KEY) || 'null')
    if (savedOrb && Number.isFinite(savedOrb.x) && Number.isFinite(savedOrb.y)) {
      orbPos.x = savedOrb.x
      orbPos.y = savedOrb.y
    }
    const savedWin = JSON.parse(localStorage.getItem(STORAGE_WIN_KEY) || 'null')
    if (savedWin && Number.isFinite(savedWin.w) && Number.isFinite(savedWin.h)) {
      Object.assign(winRect, savedWin)
    }
    const savedPref = JSON.parse(localStorage.getItem(STORAGE_PREF_KEY) || 'null')
    if (savedPref) {
      isDocked.value = Boolean(savedPref.isDocked)
      autoFollow.value = Boolean(savedPref.autoFollow)
    }
    const savedModel = localStorage.getItem(STORAGE_MODEL_KEY)
    if (typeof savedModel === 'string') {
      selectedTextModelKey.value = savedModel
    }
  } catch { /* ignore */ }
  clampPositions()

  window.addEventListener('resize', clampPositions)
  window.addEventListener('click', closeAllDropdowns)
  void loadTextModels()
  // 页面刷新后自动检查是否有正在运行的托管会话并无缝重连进度
  void ensureSessionLoaded()
})

useDismissibleLayer({
  open: () => Boolean(previewImageUrl.value),
  priority: LAYER_PRIORITY.LIGHTBOX,
  onDismiss: () => { previewImageUrl.value = '' },
})

useDismissibleLayer({
  open: () => Boolean(isOpen.value && (openDropdown.value || showSessionMenu.value)),
  priority: LAYER_PRIORITY.POPOVER,
  onDismiss: () => closeAllDropdowns(),
})

useDismissibleLayer({
  open: () => Boolean(isOpen.value && !isDocked.value),
  priority: LAYER_PRIORITY.FLOATING_ASSISTANT,
  onDismiss: () => closePanel(),
})

onUnmounted(() => {
  closeEventSource()
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', clampPositions)
    window.removeEventListener('click', closeAllDropdowns)
  }
  if (typeof document !== 'undefined') {
    document.documentElement.classList.remove('assistant-docked')
    delete document.documentElement.dataset.gaDocked
  }
})
</script>

<style scoped>
.ga-root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: var(--z-assistant, 10020);
}

/* ========== 悬浮球 ========== */
.ga-orb-wrap {
  position: fixed;
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  touch-action: none;
  user-select: none;
}

.ga-orb {
  position: relative;
  width: 54px;
  height: 54px;
  border-radius: 50%;
  border: 1.5px solid rgba(255, 255, 255, 0.45);
  background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 48%, #06b6d4 100%);
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  box-shadow:
    0 0 0 4px rgba(99, 102, 241, 0.16),
    0 0 24px rgba(6, 182, 212, 0.36),
    0 12px 30px rgba(79, 70, 229, 0.44);
  transition: transform 0.18s var(--ease-out), box-shadow 0.18s var(--ease-out);
}
.ga-orb:hover {
  transform: scale(1.07);
  box-shadow:
    0 0 0 6px rgba(99, 102, 241, 0.22),
    0 0 32px rgba(6, 182, 212, 0.5),
    0 14px 36px rgba(79, 70, 229, 0.52);
}
.ga-orb:active {
  cursor: grabbing;
  transform: scale(0.98);
}

.ga-orb-ring {
  position: absolute;
  inset: -5px;
  border-radius: 50%;
  border: 2px solid rgba(99, 102, 241, 0.38);
  border-top-color: #22d3ee;
  border-right-color: #a855f7;
  animation: gaSpin 7s linear infinite;
  pointer-events: none;
}
.ga-orb.is-running .ga-orb-ring {
  border-color: rgba(34, 211, 238, 0.25);
  border-top-color: #22d3ee;
  border-right-color: #818cf8;
  animation: gaSpin 1.05s linear infinite;
}
.ga-orb.is-checkpoint .ga-orb-ring {
  border-color: #f59e0b;
  animation: gaPulse 1.6s ease-out infinite;
}
.ga-orb-dot {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #f59e0b;
  border: 2px solid #ffffff;
}

.ga-orb-pill {
  position: absolute;
  left: 60px;
  white-space: nowrap;
  max-width: 240px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface-raised);
  color: var(--text-0);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  cursor: pointer;
}
.ga-orb-pill.pill-left {
  left: auto;
  right: 60px;
}
.ga-orb-pill.is-checkpoint {
  background: var(--warning-bg);
  border-color: var(--slate-amber-border);
  color: var(--warn-text);
}
.ga-orb-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ========== 展开面板（AI 极光流光边缘 + 多层光晕，清晰区分于底层工作台）========== */
.ga-panel {
  position: fixed;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  /* 2px 流动极光渐变光边（padding-box 为面板实体，border-box 为流光边缘） */
  border: 2px solid transparent;
  background:
    linear-gradient(var(--surface-overlay), var(--surface-overlay)) padding-box,
    linear-gradient(135deg, #6366f1 0%, #06b6d4 34%, #a855f7 68%, #38bdf8 100%) border-box;
  background-size: 100% 100%, 220% 220%;
  animation: gaAuraFlow 7s ease infinite;
  backdrop-filter: blur(20px);
  border-radius: var(--radius-xl);
  box-shadow: var(--elev-4);
  overflow: hidden;
  color: var(--text-0);
}
.ga-panel.is-running {
  animation-duration: 2.4s;
  box-shadow:
    0 0 0 1px rgba(34, 211, 238, 0.42),
    0 0 34px rgba(79, 70, 229, 0.36),
    0 0 68px rgba(6, 182, 212, 0.26),
    0 24px 64px rgba(15, 23, 42, 0.32);
}
.ga-panel.is-checkpoint {
  background:
    linear-gradient(var(--surface-overlay), var(--surface-overlay)) padding-box,
    linear-gradient(135deg, #f59e0b 0%, #fb7185 50%, #fbbf24 100%) border-box;
  background-size: 100% 100%, 220% 220%;
  animation-duration: 3.2s;
  box-shadow:
    0 0 0 1px rgba(245, 158, 11, 0.38),
    0 0 30px rgba(245, 158, 11, 0.26),
    0 22px 58px rgba(15, 23, 42, 0.24);
}
.ga-panel.is-docked {
  border-radius: 0;
  border-top: none;
  border-bottom: none;
  border-right: none;
  border-left: 1px solid var(--accent-border);
  background: var(--surface-overlay);
  box-shadow: var(--elev-3);
  animation: gaDockSlideIn var(--dur-4) var(--ease-standard);
}
@keyframes gaDockSlideIn {
  from { opacity: 0; transform: translateX(32px); }
  to { opacity: 1; transform: translateX(0); }
}
.ga-aura-top {
  height: 2.5px;
  width: 100%;
  flex-shrink: 0;
  background: linear-gradient(90deg, #6366f1, #06b6d4, #a855f7, #38bdf8, #6366f1);
  background-size: 200% 100%;
  animation: gaAuraFlow 4.5s linear infinite;
}
.ga-panel.is-checkpoint .ga-aura-top {
  background: linear-gradient(90deg, #f59e0b, #fb7185, #fbbf24, #f59e0b);
  background-size: 200% 100%;
}

.ga-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background:
    linear-gradient(135deg, rgba(79, 70, 229, 0.09) 0%, rgba(6, 182, 212, 0.06) 55%, rgba(168, 85, 247, 0.08) 100%),
    var(--bg-0);
  flex-shrink: 0;
  user-select: none;
}
:root[data-desktop] .ga-panel.is-docked .ga-header {
  min-height: calc(var(--titlebar-h) - 2.5px);
  padding-right: max(12px, calc(var(--safe-right) + 10px));
}
.ga-header.is-draggable { cursor: move; }
.ga-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ga-logo {
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: linear-gradient(135deg, #4f46e5, #7c3aed 55%, #06b6d4);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 2px 10px rgba(79, 70, 229, 0.38);
}
.ga-title-group {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ga-title {
  font-size: 13.5px;
  font-weight: 750;
  color: var(--text-0);
}
.ga-ai-pill {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.06em;
  padding: 1.5px 6px;
  border-radius: 999px;
  background: linear-gradient(135deg, #4f46e5, #06b6d4);
  color: #ffffff;
  box-shadow: 0 1px 6px rgba(79, 70, 229, 0.32);
}
.ga-status-badge {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
}
.ga-status-badge.running {
  background: var(--accent-bg);
  color: var(--accent-text);
}
.ga-status-badge.checkpoint {
  background: var(--warning-bg);
  color: var(--warn-text);
}

.ga-header-actions {
  display: flex;
  align-items: center;
  gap: 3px;
}
.ga-icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: all 0.14s;
}
.ga-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-0);
}
.ga-icon-btn.active {
  background: var(--accent-bg);
  color: var(--accent-text);
  border-color: var(--accent-border);
}

/* 会话下拉菜单（挂在根层 fixed 浮出，避免被面板 overflow: hidden 裁切） */
.ga-session-picker { position: relative; }
.ga-session-menu {
  position: fixed;
  pointer-events: auto;
  width: 300px;
  background: var(--surface-raised);
  border: 1px solid var(--accent-border);
  border-radius: 12px;
  box-shadow: 0 18px 46px rgba(15, 23, 42, 0.24), 0 0 0 1px rgba(79, 70, 229, 0.08);
  z-index: 10070;
  overflow: hidden;
  animation: gaHoverFade 0.13s var(--ease-out) both;
}
.ga-session-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-0);
}
.ga-session-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.ga-session-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--error-bg, rgba(239, 68, 68, 0.09));
  border-bottom: 1px solid rgba(239, 68, 68, 0.24);
  font-size: 11px;
  color: var(--error, #dc2626);
}
.ga-session-confirm-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.ga-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px 8px;
  font-size: 11px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  cursor: pointer;
}
.ga-mini-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ga-mini-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.ga-mini-btn.danger {
  color: var(--error, #dc2626);
  border-color: rgba(239, 68, 68, 0.3);
  background: transparent;
}
.ga-mini-btn.danger:hover:not(:disabled) {
  background: var(--error-bg, rgba(239, 68, 68, 0.1));
}
.ga-mini-btn.danger.solid {
  background: var(--error, #dc2626);
  border-color: var(--error, #dc2626);
  color: #fff;
}
.ga-session-list {
  max-height: 300px;
  overflow-y: auto;
  padding: 4px;
}
.ga-session-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  cursor: pointer;
}
.ga-session-item:hover { background: var(--bg-hover); }
.ga-session-item.active { background: var(--accent-bg); }
.ga-session-item-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ga-session-item-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-0);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-session-item-meta {
  font-size: 10.5px;
  color: var(--text-2);
}
.ga-session-del {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--text-2);
  opacity: 0.72;
  cursor: pointer;
  padding: 5px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all 0.14s;
}
.ga-session-item:hover .ga-session-del { opacity: 1; }
.ga-session-del:hover:not(:disabled) { color: var(--error, #dc2626); background: var(--error-bg, rgba(239, 68, 68, 0.1)); }
.ga-session-del:disabled { opacity: 0.45; cursor: not-allowed; }
.ga-session-empty {
  padding: 16px;
  text-align: center;
  font-size: 12px;
  color: var(--text-3);
}

/* 底部输入框上方：模式选择 + 文本模型选择紧凑工具条 */
.ga-composer-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 0 7px;
  min-width: 0;
}
.ga-picker-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.14s var(--ease-out);
  flex-shrink: 0;
  max-width: 50%;
}
.ga-picker-btn:hover,
.ga-picker-btn.open {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text-0);
}
.ga-picker-btn.is-advisor {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent-text);
}
.ga-picker-btn.is-co_producer {
  background: var(--warning-bg);
  border-color: var(--slate-amber-border);
  color: var(--warn-text);
}
.ga-picker-btn.is-autopilot {
  background: var(--success-bg);
  border-color: rgba(16, 185, 129, 0.36);
  color: var(--tag-success-text);
}
.ga-model-picker-btn {
  flex: 1;
  min-width: 0;
  max-width: none;
  justify-content: flex-start;
}
.ga-picker-emoji { font-size: 12px; flex-shrink: 0; }
.ga-picker-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-picker-text.mono {
  font-family: var(--font-mono);
  font-size: 11px;
}
.ga-picker-arrow {
  margin-left: auto;
  flex-shrink: 0;
  opacity: 0.7;
  transition: transform 0.15s;
}
.ga-picker-arrow.open {
  transform: rotate(180deg);
}
.ga-model-icon {
  width: 14px;
  height: 14px;
  border-radius: 3px;
  object-fit: contain;
  flex-shrink: 0;
}
.ga-model-fallback-icon {
  flex-shrink: 0;
  color: var(--text-2);
}
.ga-model-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex-shrink: 0;
  margin: 0 3px;
}

/* 顶层向上弹出菜单（模式选择 & 文本模型选择） */
.ga-dropdown-menu {
  position: fixed;
  pointer-events: auto;
  z-index: 10070;
  background: var(--surface-raised);
  border: 1px solid var(--accent-border);
  border-radius: 12px;
  box-shadow: 0 18px 46px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(79, 70, 229, 0.08);
  padding: 5px;
  overflow: hidden;
  animation: gaHoverFade 0.13s var(--ease-out) both;
}
.ga-dropdown-head {
  padding: 5px 8px 6px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-2);
  border-bottom: 1px solid var(--border-subtle);
  margin-bottom: 4px;
}
.ga-dropdown-scroll {
  max-height: 300px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ga-dropdown-group {
  padding: 6px 8px 3px;
  font-size: 10px;
  font-weight: 700;
  color: var(--text-3);
}
.ga-dropdown-item {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-0);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
}
.ga-dropdown-item.compact {
  align-items: center;
  padding: 6px 8px;
}
.ga-dropdown-item:hover {
  background: var(--bg-hover);
}
.ga-dropdown-item.active {
  background: var(--accent-bg);
  border-color: var(--accent-border);
}
.ga-dropdown-item.active.is-co_producer {
  background: var(--warning-bg);
  border-color: var(--slate-amber-border);
}
.ga-dropdown-item.active.is-autopilot {
  background: var(--success-bg);
  border-color: rgba(16, 185, 129, 0.36);
}
.ga-dropdown-emoji {
  font-size: 14px;
  line-height: 1.3;
  flex-shrink: 0;
}
.ga-dropdown-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ga-dropdown-title {
  font-size: 12px;
  font-weight: 650;
  color: var(--text-0);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-dropdown-title.mono {
  font-family: var(--font-mono);
  font-size: 11.5px;
}
.ga-dropdown-desc {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--text-2);
}
.ga-dropdown-sub {
  font-size: 10px;
  color: var(--text-3);
}
.ga-dropdown-price {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-2);
  background: var(--bg-2);
  padding: 1px 5px;
  border-radius: 4px;
}
.ga-dropdown-check {
  flex-shrink: 0;
  color: var(--accent);
  margin-top: 2px;
}
.ga-dropdown-item.compact .ga-dropdown-check {
  margin-top: 0;
}
.ga-dropdown-empty {
  padding: 14px 10px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-3);
}

/* 实时上下文感知胶囊 */
.ga-context-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--accent-bg);
  border-bottom: 1px solid var(--accent-border);
  font-size: 11.5px;
  color: var(--accent-text);
  flex-shrink: 0;
}
.ga-context-icon { flex-shrink: 0; }
.ga-context-text {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-focus-tag {
  margin-left: auto;
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
}

/* 对话内容区 */
.ga-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ga-empty {
  margin: auto 0;
  text-align: center;
  padding: 18px 8px;
}
.ga-empty-icon {
  width: 44px;
  height: 44px;
  margin: 0 auto 10px;
  border-radius: 12px;
  background: var(--accent-bg);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.ga-empty-title {
  font-size: 14px;
  font-weight: 700;
  margin-bottom: 6px;
}
.ga-empty-sub {
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.6;
  margin-bottom: 14px;
}
.ga-chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.ga-chip {
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  border-radius: 999px;
  padding: 5px 10px;
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.14s;
}
.ga-chip:hover {
  border-color: var(--accent-border);
  background: var(--accent-bg);
  color: var(--accent-text);
}
.ga-chip.sm {
  padding: 3px 9px;
  font-size: 11px;
  white-space: nowrap;
}

.ga-msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ga-msg.is-user { align-items: flex-end; }
.ga-msg.is-assistant { align-items: flex-start; }
.ga-msg-ctx {
  font-size: 10.5px;
  color: var(--text-3);
}
.ga-bubble {
  max-width: 96%;
  padding: 10px 13px;
  border-radius: 12px;
  font-size: 12.5px;
  line-height: 1.62;
  word-break: break-word;
}
.ga-msg.is-user .ga-bubble {
  max-width: 88%;
  background: var(--accent);
  color: #ffffff;
  border-bottom-right-radius: 4px;
}
.ga-msg.is-assistant .ga-bubble {
  width: 100%;
  background: var(--bg-0);
  border: 1px solid var(--border);
  color: var(--text-0);
  border-bottom-left-radius: 4px;
  box-shadow: var(--shadow-xs);
}
.ga-bubble-text {
  white-space: pre-wrap;
}

/* ========== 默认收起的深度思考折叠盒 ========== */
.ga-thinking-box {
  width: 100%;
  margin-bottom: 9px;
  border-radius: 9px;
  border: 1px solid var(--accent-border);
  background: linear-gradient(135deg, rgba(79, 70, 229, 0.05), rgba(6, 182, 212, 0.04));
  overflow: hidden;
}
.ga-thinking-box.is-live-thinking {
  border-style: dashed;
}
.ga-thinking-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent-text);
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.ga-thinking-summary::-webkit-details-marker { display: none; }
.ga-thinking-summary:hover {
  background: rgba(79, 70, 229, 0.07);
}
.ga-thinking-icon {
  flex-shrink: 0;
  color: var(--accent);
}
.ga-thinking-icon.is-pulsing {
  animation: gaThinkPulse 1.3s ease-in-out infinite;
}
.ga-thinking-hint {
  margin-left: auto;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--text-2);
}
.ga-thinking-body {
  padding: 8px 10px 10px;
  border-top: 1px dashed var(--accent-border);
  font-size: 11.5px;
  line-height: 1.62;
  color: var(--text-2);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
  background: var(--bg-1);
}

/* ========== Markdown 富文本排版样式 ========== */
.ga-md :deep(.ga-md-h1),
.ga-md :deep(.ga-md-h2),
.ga-md :deep(.ga-md-h3),
.ga-md :deep(.ga-md-h4) {
  margin: 12px 0 6px;
  font-weight: 700;
  color: var(--text-0);
  line-height: 1.38;
}
.ga-md :deep(.ga-md-h1:first-child),
.ga-md :deep(.ga-md-h2:first-child),
.ga-md :deep(.ga-md-h3:first-child) {
  margin-top: 0;
}
.ga-md :deep(.ga-md-h1) {
  font-size: 14.5px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--border);
}
.ga-md :deep(.ga-md-h2) {
  font-size: 13.5px;
  padding-left: 8px;
  border-left: 3px solid var(--accent);
}
.ga-md :deep(.ga-md-h3) {
  font-size: 12.5px;
  color: var(--accent-text);
}
.ga-md :deep(.ga-md-h4) {
  font-size: 12px;
}
.ga-md :deep(.ga-md-p) {
  margin: 0 0 8px;
  color: var(--text-1);
}
.ga-md :deep(.ga-md-p:last-child) {
  margin-bottom: 0;
}
.ga-md :deep(strong) {
  color: var(--text-0);
  font-weight: 680;
}
.ga-md :deep(.ga-md-inline-code) {
  display: inline-block;
  padding: 0 5px;
  margin: 0 1px;
  border-radius: 5px;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  background: var(--accent-bg);
  color: var(--accent-text);
  border: 1px solid var(--accent-border);
}
.ga-md :deep(.ga-md-codeblock) {
  margin: 8px 0;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  overflow: hidden;
}
.ga-md :deep(.ga-md-code-lang) {
  padding: 3px 9px;
  font-size: 10px;
  font-weight: 600;
  font-family: var(--font-mono);
  color: var(--text-2);
  background: var(--bg-2);
  border-bottom: 1px solid var(--border);
}
.ga-md :deep(.ga-md-codeblock pre) {
  margin: 0;
  padding: 8px 10px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-0);
}
.ga-md :deep(.ga-md-table-wrap) {
  margin: 9px 0;
  overflow-x: auto;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-0);
}
.ga-md :deep(.ga-md-table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
  line-height: 1.48;
}
.ga-md :deep(.ga-md-table th) {
  padding: 6px 8px;
  font-weight: 700;
  color: var(--text-0);
  background: var(--bg-2);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
.ga-md :deep(.ga-md-table td) {
  padding: 6px 8px;
  color: var(--text-1);
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: top;
}
.ga-md :deep(.ga-md-table tbody tr:last-child td) {
  border-bottom: none;
}
.ga-md :deep(.ga-md-table tbody tr:nth-child(even)) {
  background: var(--bg-1);
}
.ga-md :deep(.ga-md-ul),
.ga-md :deep(.ga-md-ol) {
  margin: 5px 0 8px;
  padding-left: 18px;
  color: var(--text-1);
}
.ga-md :deep(.ga-md-ul li),
.ga-md :deep(.ga-md-ol li) {
  margin: 3px 0;
}
.ga-md :deep(.ga-md-quote) {
  margin: 8px 0;
  padding: 6px 10px;
  border-left: 3px solid var(--accent-border);
  background: var(--bg-1);
  border-radius: 0 7px 7px 0;
  color: var(--text-2);
  font-size: 12px;
}
.ga-md :deep(.ga-md-hr) {
  border: none;
  border-top: 1px solid var(--border);
  margin: 10px 0;
}
.ga-md :deep(.ga-md-link) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

/* ========== 弹出式交互选择框 ========== */
.ga-choice-dock {
  padding: 6px 12px 0;
  background: var(--bg-1);
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}
.ga-choice-popover {
  background: var(--bg-0);
  border: 1px solid var(--accent-border);
  border-radius: 12px;
  box-shadow: 0 6px 20px rgba(79, 70, 229, 0.12);
  overflow: hidden;
  margin-bottom: 6px;
}
.ga-choice-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--accent-bg);
  border-bottom: 1px solid var(--accent-border);
}
.ga-choice-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ga-choice-head-icon {
  color: var(--accent);
  flex-shrink: 0;
}
.ga-choice-question {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--accent-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-choice-close {
  border: none;
  background: transparent;
  color: var(--accent-text);
  cursor: pointer;
  padding: 2px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
}
.ga-choice-close:hover { background: rgba(79, 70, 229, 0.12); }

.ga-choice-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  max-height: 175px;
  overflow-y: auto;
}
.ga-choice-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-1);
  color: var(--text-0);
  text-align: left;
  cursor: pointer;
  transition: all 0.14s var(--ease-out);
}
.ga-choice-item:hover,
.ga-choice-item.is-hovered {
  border-color: var(--accent);
  background: var(--accent-bg);
  transform: translateX(-1px);
}
.ga-choice-num {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: var(--accent);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ga-choice-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ga-choice-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-0);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-choice-summary {
  font-size: 11px;
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-choice-tag {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--bg-0);
  border: 1px solid var(--accent-border);
  color: var(--accent-text);
}
.ga-choice-tag.is-input {
  border-color: var(--slate-amber-border);
  background: var(--warning-bg);
  color: var(--warn-text);
}
.ga-choice-item.is-custom {
  border-style: dashed;
  border-color: var(--border);
  background: var(--bg-0);
}
.ga-choice-item.is-custom:hover,
.ga-choice-item.is-custom.is-hovered {
  border-style: solid;
  border-color: var(--warning);
  background: var(--warning-bg);
}
.ga-choice-num.is-custom {
  background: var(--warning);
  color: #ffffff;
}
.ga-choice-custom-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px;
  border-radius: 8px;
  border: 1px solid var(--accent);
  background: var(--bg-input);
  box-shadow: 0 0 0 2px var(--button-focus);
}
.ga-choice-custom-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-0);
  font-size: 12px;
  font-family: var(--font-body);
}
.ga-choice-custom-btn {
  flex-shrink: 0;
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--button-border);
  background: var(--button-bg);
  color: var(--button-text);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.ga-choice-custom-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}
.ga-choice-custom-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ga-choice-foot {
  padding: 4px 10px 6px;
  font-size: 10.5px;
  color: var(--text-3);
  text-align: right;
}
.ga-choice-reopen {
  width: 100%;
  margin-bottom: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--accent-border);
  background: var(--accent-bg);
  color: var(--accent-text);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

/* ========== 鼠标悬浮完整信息预览卡（顶层 fixed，不被裁切）========== */
.ga-hover-preview {
  position: fixed;
  pointer-events: auto;
  z-index: 10060;
  width: 340px;
  max-width: calc(100vw - 24px);
  max-height: 360px;
  display: flex;
  flex-direction: column;
  background: var(--surface-raised);
  border: 1px solid var(--accent-border);
  border-radius: 12px;
  box-shadow: 0 18px 44px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(79, 70, 229, 0.08);
  overflow: hidden;
  animation: gaHoverFade 0.14s var(--ease-out) both;
}
.ga-hover-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 9px 12px;
  background: var(--accent-bg);
  border-bottom: 1px solid var(--accent-border);
  flex-shrink: 0;
}
.ga-hover-num {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: var(--accent);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ga-hover-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-0);
}
.ga-hover-content {
  padding: 10px 12px;
  overflow-y: auto;
  font-size: 12px;
  line-height: 1.62;
  color: var(--text-1);
}
.ga-hover-foot {
  padding: 6px 12px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-1);
  font-size: 10.5px;
  color: var(--text-2);
  flex-shrink: 0;
}
@keyframes gaHoverFade {
  from { opacity: 0; transform: translateY(3px); }
  to { opacity: 1; transform: translateY(0); }
}

.ga-tools-trace {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
  font-size: 11px;
  color: var(--text-2);
}
.ga-tools-trace summary { cursor: pointer; font-weight: 600; }
.ga-tools-trace ul {
  margin: 5px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ga-tools-trace li {
  display: flex;
  align-items: center;
  gap: 5px;
}

/* 富媒体卡片 */
.ga-cards {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ga-card {
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 11px;
  padding: 10px;
  box-shadow: var(--shadow-xs);
}
.ga-card-checkpoint {
  border-color: var(--slate-amber-border);
  background: var(--bg-0);
}
.ga-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.ga-card-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--accent-bg);
  color: var(--accent-text);
}
.ga-card-badge.amber {
  background: var(--warning-bg);
  color: var(--warn-text);
}
.ga-card-badge.green {
  background: var(--success-bg);
  color: var(--tag-success-text);
}
.ga-card-title {
  font-size: 12px;
  font-weight: 700;
}
.ga-card-summary {
  font-size: 11.5px;
  color: var(--text-1);
  line-height: 1.55;
  white-space: pre-wrap;
  margin-bottom: 8px;
}

/* Prompt Diff */
.ga-review-issues {
  margin: 0 0 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(245, 158, 11, 0.09);
  border: 1px solid rgba(245, 158, 11, 0.3);
  font-size: 11px;
  line-height: 1.5;
}
.ga-review-issues-title {
  font-weight: 700;
  color: #b45309;
  margin-bottom: 4px;
}
.ga-review-issues-list {
  margin: 0;
  padding-left: 15px;
  color: var(--text-1);
}
.ga-review-issues-list li + li {
  margin-top: 2px;
}
.ga-diff-body summary {
  font-size: 11px;
  color: var(--text-2);
  cursor: pointer;
  margin-bottom: 6px;
}
.ga-diff-block {
  border-radius: 7px;
  padding: 6px 8px;
  margin-bottom: 6px;
  font-size: 11px;
}
.ga-diff-block.is-before {
  background: var(--error-bg);
  border: 1px solid rgba(239, 68, 68, 0.22);
}
.ga-diff-block.is-after {
  background: var(--success-bg);
  border: 1px solid rgba(16, 185, 129, 0.25);
}
.ga-diff-label {
  font-size: 10px;
  font-weight: 700;
  margin-bottom: 3px;
  opacity: 0.8;
}
.ga-diff-block pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono);
  font-size: 11px;
  max-height: 120px;
  overflow-y: auto;
}

.ga-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.ga-card-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--button-border);
  background: var(--button-bg);
  color: var(--button-text);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ga-card-btn:hover:not(:disabled) { background: var(--button-bg-hover); }
.ga-card-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}
.ga-card-btn.primary:hover:not(:disabled) { background: var(--accent-hover); }
.ga-card-btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* 联排图 & 音色 & 成片 */
.ga-sheet-wrap { margin: 6px 0; }
.ga-sheet-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 6px 0;
}
.ga-sheet-img {
  width: 100%;
  border-radius: 8px;
  border: 1px solid var(--border);
  cursor: zoom-in;
  display: block;
}
.ga-sheet-tip {
  display: block;
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--text-3);
}
.ga-voice-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 0;
}
.ga-voice-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 7px;
  background: var(--bg-1);
}
.ga-voice-name {
  font-size: 11.5px;
  font-weight: 600;
  min-width: 64px;
}
.ga-voice-audio {
  flex: 1;
  height: 26px;
  min-width: 0;
}
.ga-voice-missing {
  font-size: 11px;
  color: var(--error);
}
.ga-hook-box {
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 7px 9px;
  margin-top: 6px;
}
.ga-hook-title {
  font-size: 11px;
  font-weight: 700;
  margin-bottom: 4px;
}
.ga-hook-text {
  margin: 0;
  font-family: var(--font-body);
  font-size: 11.5px;
  white-space: pre-wrap;
  color: var(--text-1);
}
.ga-activation-link {
  display: inline-block;
  margin-top: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--accent);
}
.ga-final-video {
  width: 100%;
  max-height: 260px;
  border-radius: 8px;
  background: #000;
}
.ga-nav-pill {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--accent-border);
  background: var(--accent-bg);
  color: var(--accent-text);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ga-nav-pill:hover { filter: brightness(0.96); }

/* 流式实时状态 */
.ga-live-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent-text);
}
.ga-think-tag {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--text-2);
}
.ga-live-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.ga-live-tool-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  background: var(--bg-2);
  color: var(--text-1);
}
.ga-live-tool-pill.done {
  background: var(--success-bg);
  color: var(--tag-success-text);
}

/* 底部快捷条与输入框 */
.ga-quick-strip {
  display: flex;
  gap: 6px;
  padding: 6px 12px;
  overflow-x: auto;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-1);
  flex-shrink: 0;
}
.ga-footer {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border);
  background: var(--bg-0);
  flex-shrink: 0;
}
.ga-input-wrap {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-input);
}
.ga-input-wrap:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--button-focus);
}
.ga-input-wrap.mode-co_producer:focus-within {
  border-color: var(--warning);
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.2);
}
.ga-input-wrap.mode-autopilot:focus-within {
  border-color: var(--success);
  box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2);
}
.ga-textarea {
  flex: 1;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--text-0);
  font-size: 12.5px;
  line-height: 1.5;
  font-family: var(--font-body);
}
.ga-input-actions {
  display: flex;
  align-items: center;
}
.ga-send-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 11px;
  border-radius: 7px;
  border: none;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ga-send-btn.primary {
  background: var(--accent);
  color: #ffffff;
}
.ga-send-btn.primary:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ga-send-btn.danger {
  background: var(--error);
  color: #ffffff;
}

.ga-resize-handle {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
}

/* 灯箱 */
.ga-lightbox {
  position: fixed;
  inset: 0;
  pointer-events: auto;
  background: rgba(0, 0, 0, 0.78);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  z-index: 50;
}
.ga-lightbox-img {
  max-width: 94vw;
  max-height: 90vh;
  border-radius: 10px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}
.ga-lightbox-close {
  position: fixed;
  top: 18px;
  right: 18px;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: none;
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
:root[data-desktop] .ga-lightbox-close {
  top: max(18px, calc(var(--titlebar-h) + 12px));
  right: max(18px, calc(var(--safe-right) + 14px));
}

/* 拖拽文档遮罩 & 文档附件标签 */
.ga-drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  background: rgba(15, 23, 42, 0.72);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  border-radius: inherit;
}
.ga-drop-box {
  border: 2px dashed rgba(99, 102, 241, 0.85);
  background: rgba(30, 41, 59, 0.88);
  color: #f8fafc;
  border-radius: 14px;
  padding: 24px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-width: 300px;
  box-shadow: 0 12px 32px rgba(99, 102, 241, 0.3);
}
.ga-drop-title {
  font-size: 13.5px;
  font-weight: 600;
}
.ga-drop-sub {
  font-size: 11.5px;
  color: rgba(226, 232, 240, 0.82);
  line-height: 1.45;
}
.ga-doc-picker-btn {
  flex-shrink: 0;
}
.ga-pending-docs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.ga-doc-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 4px 8px;
  border-radius: 8px;
  font-size: 11.5px;
  background: rgba(99, 102, 241, 0.11);
  border: 1px solid rgba(99, 102, 241, 0.3);
  color: var(--text-primary, #1e293b);
}
.ga-doc-chip-icon {
  color: #6366f1;
  flex-shrink: 0;
}
.ga-doc-chip-name {
  font-weight: 600;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ga-doc-chip-meta {
  font-size: 10.5px;
  color: var(--text-secondary, #64748b);
  flex-shrink: 0;
}
.ga-doc-chip-remove {
  border: none;
  background: transparent;
  color: var(--text-secondary, #64748b);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 1px;
  border-radius: 4px;
  cursor: pointer;
}
.ga-doc-chip-remove:hover {
  color: #ef4444;
  background: rgba(239, 68, 68, 0.12);
}
.ga-msg-docs {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 5px;
  margin-bottom: 4px;
}
.ga-msg-doc-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(99, 102, 241, 0.12);
  border: 1px solid rgba(99, 102, 241, 0.28);
  color: var(--text-primary, #334155);
}
.ga-doc-meta {
  opacity: 0.72;
  font-size: 10px;
}
.ga-card-clay .ga-clay-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.ga-clay-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
  color: var(--text-primary, #334155);
}
.ga-clay-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  display: inline-block;
}
.ga-clay-qa-note {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary, #64748b);
}
.ga-clay-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.ga-clay-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 11px;
  text-decoration: none;
  background: rgba(47, 116, 224, 0.12);
  border: 1px solid rgba(47, 116, 224, 0.3);
  color: #2f74e0;
  cursor: pointer;
}
.ga-clay-link-btn:hover {
  background: rgba(47, 116, 224, 0.2);
}

@keyframes gaSpin {
  to { transform: rotate(360deg); }
}
@keyframes gaPulse {
  0% { transform: scale(1); opacity: 0.9; }
  100% { transform: scale(1.25); opacity: 0; }
}
@keyframes gaAuraFlow {
  0% { background-position: 0% 50%; }
  50% { background-position: 100% 50%; }
  100% { background-position: 0% 50%; }
}
@keyframes gaThinkPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.92); }
}
</style>
