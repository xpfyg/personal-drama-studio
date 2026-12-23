<template>
  <div class="translate-shell">
    <!-- 顶部栏 -->
    <header class="tr-topbar">
      <div class="tr-left">
        <button class="back-btn" @click="navigateTo('/replace')">
          <ArrowLeft :size="15" />
          <span>列表</span>
        </button>
        <div class="proj-meta">
          <div class="proj-title-row">
            <span class="proj-title">{{ project?.title || '视频翻译与字幕' }}</span>
            <span class="mode-pill">
              <Languages :size="12" />
              视频翻译与字幕 · {{ selectedEngineBadge }}
            </span>
          </div>
          <span v-if="activeEpisode?.duration_sec" class="proj-sub">
            {{ activeEpisode.title }} · {{ formatSec(activeEpisode.duration_sec) }} · {{ activeEpisode.width }}×{{ activeEpisode.height }} · {{ activeEpisode.fps }}fps
          </span>
        </div>
      </div>
      <div class="tr-right">
        <button class="ghost-btn" @click="showGlossaryModal = true">
          <BookOpen :size="14" />
          本集术语表 ({{ episodeGlossary.length }}/{{ MAX_EPISODE_GLOSSARY }})
        </button>
      </div>
    </header>

    <!-- 多集切换栏 -->
    <div v-if="episodes.length" class="episode-bar">
      <div class="ep-tabs">
        <span class="ep-bar-label">剧集：</span>
        <div
          v-for="ep in episodes"
          :key="ep.id"
          class="ep-tab"
          :class="{ active: ep.id === activeEpisode?.id }"
          @click="$emit('select-episode', ep.id)"
        >
          <span class="ep-title" @dblclick.stop="$emit('rename-episode', ep)">{{ ep.title }}</span>
          <span class="ep-meta">
            {{ ep.duration_sec ? formatSec(ep.duration_sec) : (ep.source_path ? '已传片' : '待传片') }}
          </span>
          <span v-if="ep.dub_languages?.length" class="ep-langs">{{ ep.dub_languages.join('/') }}</span>
          <button
            v-if="ep.id === activeEpisode?.id && episodes.length > 1"
            type="button"
            class="ep-del"
            title="删除本集"
            @click.stop="$emit('delete-episode', ep)"
          >
            ×
          </button>
        </div>
        <button type="button" class="ep-add-btn" :disabled="creatingEpisode" @click="$emit('create-episode')">
          <Plus :size="13" />
          {{ creatingEpisode ? '新建中…' : '新增一集' }}
        </button>
      </div>
      <div class="ep-hint">纯原片全自动多语种克隆译制（自动保留原片 BGM 与音效，无需传字幕）</div>
    </div>

    <!-- 后台任务进度横幅 -->
    <div v-if="project?.job && project.job.status === 'running'" class="job-banner">
      <Loader2 :size="14" class="spin" />
      <span>{{ project.job.message }}</span>
      <span class="job-pct">{{ project.job.progress }}%</span>
      <button type="button" class="banner-btn" @click="$emit('cancel-job')">取消 / 重置</button>
    </div>
    <div v-else-if="project?.job && project.job.status === 'failed'" class="job-banner err">
      <span>{{ project.job.message }}{{ project.job.error ? `：${project.job.error}` : '' }}</span>
      <button type="button" class="banner-btn" @click="$emit('cancel-job')">关闭</button>
    </div>

    <!-- 主工作区：左（音画同步实时字幕预览 + 自动字幕校对台） / 右（多语种自动翻配 + 样式 + 导出） -->
    <div class="tr-body">
      <section
        class="tr-main"
        :class="{
          'is-portrait-layout': Boolean(activeEpisode?.source_path && isPortraitVideo),
          'is-preview-expanded': expandedPreview,
        }"
      >
        <!-- 未上传原片：大上传区 -->
        <div v-if="!activeEpisode?.source_path" class="empty-upload-stage">
          <label class="upload-hero" :class="{ busy: uploading }">
            <UploadCloud :size="40" :stroke-width="1.6" />
            <h3>{{ uploading ? `正在流式上传原片… ${uploadPct}%` : `上传「${activeEpisode?.title || '第 1 集'}」原片视频` }}</h3>
            <p>支持 MP4 / MOV / M4V / WebM（单文件最大 2GB），上传后可自由选择 SeedAudio 1.5 或 DramaDub 4090D 译制线路，全自动识别原声、克隆多角色配音并生成字幕。</p>
            <span class="upload-cta">{{ uploading ? `上传进度 ${uploadPct}%` : '选择本地视频文件' }}</span>
            <input
              type="file"
              accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm"
              hidden
              :disabled="uploading"
              @change="onUploadSource"
            />
          </label>
        </div>

        <!-- 已上传原片：播放器 + 实时字幕叠层 + 字幕时间轴 -->
        <template v-else>
          <div class="player-card">
            <div class="player-toolbar">
              <div class="audio-switch">
                <button
                  v-if="activeDub?.dubbed_video_path"
                  type="button"
                  class="seg-btn"
                  :class="{ active: previewAudioSource === 'exported' }"
                  @click="setAudioSource('exported')"
                >
                  <Film :size="14" />
                  译制成片{{ activeDub ? `（${activeDub.short_label}）` : '' }}
                </button>
                <button
                  v-if="activeDub?.seed_video_path"
                  type="button"
                  class="seg-btn"
                  :class="{ active: previewAudioSource === 'seed_video' }"
                  title="查看 SeedAudio 1.5 通过 include: [video_url] 原生直出的配音成品视频"
                  @click="setAudioSource('seed_video')"
                >
                  <Film :size="14" />
                  SeedAudio 直出{{ activeDub ? `（${activeDub.short_label}）` : '' }}
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  :class="{ active: previewAudioSource === 'dub' && Boolean(activeDub?.dubbed_audio_path) }"
                  :disabled="!activeDub?.dubbed_audio_path"
                  @click="setAudioSource('dub')"
                >
                  <Volume2 :size="14" />
                  实时字幕预览{{ activeDub ? `（${activeDub.short_label}）` : '' }}
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  :class="{ active: previewAudioSource === 'original' || (!activeDub?.dubbed_audio_path && !activeDub?.dubbed_video_path && !activeDub?.seed_video_path) }"
                  @click="setAudioSource('original')"
                >
                  <Volume1 :size="14" />
                  原片原声
                </button>
              </div>
              <div class="toolbar-right">
                <span class="spec-chip">{{ activeEpisode.width }}×{{ activeEpisode.height }} · {{ activeEpisode.aspect_ratio }}</span>
                <button
                  type="button"
                  class="view-size-chip"
                  :class="{ active: expandedPreview }"
                  :title="expandedPreview ? '恢复标准分栏尺寸' : '放大视频预览画面'"
                  @click="expandedPreview = !expandedPreview"
                >
                  <Minimize2 v-if="expandedPreview" :size="13" />
                  <Maximize2 v-else :size="13" />
                  <span>{{ expandedPreview ? '标准视图' : '放大画面' }}</span>
                </button>
                <label class="reupload-chip" :class="{ busy: uploading }">
                  <UploadCloud :size="13" />
                  {{ uploading ? `${uploadPct}%` : '更换原片' }}
                  <input
                    type="file"
                    accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm"
                    hidden
                    :disabled="uploading"
                    @change="onUploadSource"
                  />
                </label>
              </div>
            </div>

            <div
              ref="videoStageRef"
              class="video-stage"
              :class="{ portrait: isPortraitVideo }"
            >
              <div
                ref="videoFrameRef"
                class="video-frame"
                :class="{ portrait: isPortraitVideo }"
                :style="videoFrameAspectStyle"
              >
                <video
                  ref="videoRef"
                  :key="stageVideoSrc"
                  :src="stageVideoSrc"
                  controls
                  playsinline
                  class="stage-video"
                  @play="onVideoPlay"
                  @pause="onVideoPause"
                  @seeking="onVideoSeek"
                  @ratechange="onVideoRateChange"
                  @timeupdate="onVideoTimeUpdate"
                  @loadedmetadata="onVideoLoadedMetadata"
                  @ended="onVideoPause"
                />
                <audio
                  v-if="activeDub?.dubbed_audio_path"
                  ref="dubAudioRef"
                  :src="mediaUrl(activeDub.dubbed_audio_path)"
                  preload="auto"
                />

                <!-- 原片硬字幕快速擦除实时预览框（支持开启辅助线时直接鼠标上下拖拽调整位置） -->
                <div
                  v-if="shouldRenderEraseOverlay"
                  class="erase-overlay"
                  :class="[
                    `erase-${localEraseMode}`,
                    { 'with-guide': showEraseGuide, dragging: draggingEraseBox },
                  ]"
                  :style="eraseOverlayStyle"
                  @mousedown="onEraseBoxMouseDown"
                >
                  <span v-if="showEraseGuide" class="erase-guide-label">
                    {{ eraseGuideLabel }} · 按住上下拖动
                  </span>
                </div>

                <!-- 所见即所得实时字幕预览叠层（查看已烧录的译制成片或 SeedAudio 原生直出视频时隐藏） -->
                <div
                  v-if="previewAudioSource !== 'exported' && previewAudioSource !== 'seed_video' && activeSubtitleCue && localSubtitleMode !== 'off'"
                  class="subtitle-overlay"
                  :style="subtitleOverlayStyle"
                >
                  <div class="sub-primary" :class="`preset-${localSubtitlePreset}`">
                    {{ activeSubtitleCue.targetText || activeSubtitleCue.sourceText }}
                  </div>
                  <div
                    v-if="localSubtitleMode === 'bilingual' && activeSubtitleCue.targetText && activeSubtitleCue.sourceText"
                    class="sub-secondary"
                  >
                    {{ activeSubtitleCue.sourceText }}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 下方：自动生成的双语字幕时间轴校对台 -->
          <div class="cue-panel">
            <div class="cue-header">
              <div class="cue-head-left">
                <h4>
                  自动识别与译文字幕
                  <span v-if="activeDub" class="cue-lang-tag">{{ activeDub.language_label }}</span>
                  <span class="cue-count">{{ editingCues.length }} 条</span>
                </h4>
                <span class="cue-tip">点击任意行跳转播放；修改文字后保存可零成本烧录新字幕</span>
              </div>
              <div class="cue-head-actions">
                <button
                  v-if="activeDub"
                  type="button"
                  class="mini-btn"
                  @click="addCueRow"
                >
                  <Plus :size="13" />
                  新增字幕行
                </button>
                <button
                  v-if="activeDub && cuesDirty"
                  type="button"
                  class="btn btn-primary btn-sm"
                  :disabled="savingCues"
                  @click="saveSubtitleChanges"
                >
                  <Save :size="13" />
                  {{ savingCues ? '保存中…' : '保存字幕修改' }}
                </button>
              </div>
            </div>

            <div v-if="!activeDub" class="cue-empty">
              请在右侧选择模型线路与目标语种并点击「✨ AI 自动翻译配音」，{{ selectedEngineBadge }} 将自动生成译制配音与对齐字幕。
            </div>
            <div v-else-if="activeDub.status === 'running' || activeDub.status === 'pending'" class="cue-empty">
              <Loader2 :size="16" class="spin" />
              正在由 {{ selectedEngineBadge }} 自动识别语音并翻译配音中，完成后字幕将自动载入…
            </div>
            <div v-else-if="!editingCues.length" class="cue-empty">
              当前译制轨暂无字幕条目（原片可能无对白或未返回字幕），可点击右上角「新增字幕行」手动补充。
            </div>
            <div v-else class="cue-list">
              <div
                v-for="(cue, idx) in editingCues"
                :key="idx"
                class="cue-row"
                :class="{ active: idx === activeCueIndex }"
                @click="seekToTime(cue.startSec)"
              >
                <div class="cue-idx">#{{ idx + 1 }}</div>
                <div class="cue-time" @click.stop>
                  <input
                    v-model.number="cue.startSec"
                    type="number"
                    step="0.1"
                    min="0"
                    class="time-input"
                    @change="markCuesDirty"
                  />
                  <span>→</span>
                  <input
                    v-model.number="cue.endSec"
                    type="number"
                    step="0.1"
                    min="0"
                    class="time-input"
                    @change="markCuesDirty"
                  />
                </div>
                <div class="cue-texts" @click.stop>
                  <input
                    v-model="cue.targetText"
                    class="cue-target-input"
                    placeholder="目标语种译文字幕"
                    @input="markCuesDirty"
                    @focus="seekToTime(cue.startSec)"
                  />
                  <input
                    v-model="cue.sourceText"
                    class="cue-source-input"
                    placeholder="识别原文（双语模式显示在下方）"
                    @input="markCuesDirty"
                  />
                </div>
                <button
                  type="button"
                  class="cue-del"
                  title="删除此条字幕"
                  @click.stop="removeCueRow(idx)"
                >
                  ×
                </button>
              </div>
            </div>
          </div>
        </template>
      </section>

      <!-- 右侧控制栏 -->
      <aside class="tr-inspector">
        <!-- 环境就绪检测提示 -->
        <div v-if="!seedAudioReady || (requiresMediaRelayForSelected && !mediaRelayReady)" class="warn-card">
          <div class="warn-title">
            <AlertTriangle :size="14" />
            前置配置提醒
          </div>
          <ul class="warn-list">
            <li v-if="!seedAudioReady">
              未检测到已启用的 <strong>SeedAudio 1.5 / DramaDub</strong> 视频译制线路，请前往「设置 → AI 服务」启用拓途办公（<code>doubao-seed-audio-1-5-261128</code> / <code>dramadub</code>）或火山方舟配置。
            </li>
            <li v-if="requiresMediaRelayForSelected && !mediaRelayReady">
              当前所选 SeedAudio 1.5 线路需要公网地址或云存储中转，请前往「设置 → 存储位置」配置云存储中转，或在下方「模型线路选择」切换为免中转直传的 <code>dramadub</code> 线路。
            </li>
          </ul>
        </div>

        <!-- 卡片 ①：多语种自动翻译配音 -->
        <div class="insp-card">
          <h4 class="insp-title">① 多语种自动翻译配音</h4>
          <p v-if="isSelectedDramaDub" class="insp-desc">
            调用中转站 DramaDub（4090D 工作流）英语视频配音译制：MelBand-RoFormer 人声伴奏分离、多模态台词精译、多角色音色克隆回听质检并输出中英对齐双语字幕（当前仅支持英语 EN）。
          </p>
          <p v-else class="insp-desc">
            调用 SeedAudio 1.5 原生视频翻配，无需上传字幕：自动翻译对白、克隆原说话人音色并保留原片 BGM 与音效。
          </p>

          <!-- 本集已有语种轨 -->
          <div v-if="dubs.length" class="dub-pills">
            <div
              v-for="d in dubs"
              :key="d.id"
              class="dub-pill"
              :class="{ active: d.id === activeDubId, failed: d.status === 'failed' }"
              @click="selectDub(d.id)"
            >
              <span class="pill-code">{{ d.short_label }}</span>
              <span class="pill-status">
                {{ dubStatusLabel(d.status) }}
              </span>
              <button
                type="button"
                class="pill-del"
                title="删除此语种译制轨"
                @click.stop="handleDeleteDub(d)"
              >
                ×
              </button>
            </div>
          </div>

          <div v-if="dubbingConfigs.length" class="field-group">
            <label>模型线路选择</label>
            <select
              v-model="selectedDubbingKey"
              class="field-select"
              @change="onChangeAudioConfig"
            >
              <option
                v-for="cfg in dubbingConfigs"
                :key="buildDubbingOptionKey(cfg)"
                :value="buildDubbingOptionKey(cfg)"
              >
                [{{ cfg.channel_label || (cfg.provider === 'volcengine' ? '官方直连' : '中转站') }}] {{ cfg.name }} · {{ cfg.model }}
              </option>
            </select>
          </div>

          <div class="field-group">
            <label>目标翻译语种</label>
            <select v-model="selectedTargetLang" class="field-select" :disabled="isSelectedDramaDub">
              <option
                v-for="opt in availableLanguageOptions"
                :key="opt.code"
                :value="opt.code"
                :disabled="opt.disabled"
              >
                {{ opt.disabled ? `${opt.label}（DramaDub 仅支持英语）` : opt.label }}
              </option>
            </select>
          </div>

          <div v-if="!isSelectedDramaDub" class="field-group">
            <label>人声清晰度增强</label>
            <select v-model="selectedEnhancement" class="field-select">
              <option value="medium">适中（推荐）</option>
              <option value="high">强增强（嘈杂原片）</option>
              <option value="low">轻微</option>
              <option value="off">关闭</option>
            </select>
          </div>
          <div v-else class="engine-feature-note">
            DramaDub 专线仅支持英语（EN）译制 · 已内置人声伴奏分离与多角色声纹克隆（≤300MB 免公网中转直传）
          </div>

          <button
            type="button"
            class="btn btn-primary full-btn"
            :disabled="!activeEpisode?.source_path || submittingDub || isJobRunning"
            @click="handleStartDub"
          >
            <Sparkles :size="15" />
            {{ submittingDub ? '提交中…' : (hasExistingForSelectedLang ? `重新译制 ${selectedLangShort}` : `AI 自动翻译配音（${selectedLangShort}）`) }}
          </button>

          <div v-if="activeDub?.status === 'failed' && activeDub.error_msg" class="err-box">
            {{ activeDub.error_msg }}
          </div>
        </div>

        <!-- 卡片 ②：原片硬字幕擦除（可选工作流） -->
        <div v-if="activeEpisode?.source_path" class="insp-card">
          <div class="insp-head-row">
            <h4 class="insp-title">② 原片硬字幕擦除（可选）</h4>
            <button
              type="button"
              class="mini-btn"
              :disabled="detectingSubtitles"
              @click="handleDetectHardSubtitles"
            >
              <Loader2 v-if="detectingSubtitles" :size="12" class="spin" />
              <ScanSearch v-else :size="12" />
              {{ detectingSubtitles ? '抽帧检测中…' : 'AI 抽帧检测' }}
            </button>
          </div>

          <div
            v-if="eraseDetectStatus === 'detected' || eraseDetectStatus === 'clean'"
            class="detect-status-box"
            :class="`st-${eraseDetectStatus}`"
          >
            <span class="detect-badge">
              {{ eraseDetectStatus === 'detected' ? '检测到原片硬字幕' : '未检测到原片硬字幕' }}
            </span>
            <div v-if="eraseSampledAtSecs.length" class="sampled-times">
              <button
                v-for="(sec, i) in eraseSampledAtSecs"
                :key="i"
                type="button"
                class="time-pill"
                title="点击跳到该说话帧验看原片字幕"
                @click="seekToTime(sec)"
              >
                {{ formatSec(sec) }}
              </button>
            </div>
          </div>

          <div class="field-group">
            <label>擦除方案</label>
            <div class="erase-route-grid">
              <button
                type="button"
                class="route-btn"
                :class="{ active: localEraseMode === 'off' }"
                @click="onChangeEraseMode('off')"
              >
                <span class="route-name">不擦除</span>
              </button>
              <button
                type="button"
                class="route-btn"
                :class="{ active: localEraseMode === 'smart_stroke' }"
                @click="onChangeEraseMode('smart_stroke')"
              >
                <span class="route-name">路线 A · 笔画无痕</span>
                <span class="route-tag tag-default">免安装</span>
              </button>
              <button
                type="button"
                class="route-btn"
                :class="{ active: localEraseMode === 'sttn_ai' }"
                @click="onChangeEraseMode('sttn_ai')"
              >
                <span class="route-name">路线 B · AI 高清</span>
                <span
                  class="route-tag"
                  :class="routeBInstalled ? 'tag-ready' : 'tag-install'"
                >
                  {{ routeBInstalled ? '已就绪' : '按需下载' }}
                </span>
              </button>
            </div>
            <button
              type="button"
              class="preview-erase-btn"
              :disabled="previewingErase || !activeEpisode?.source_path"
              @click="handlePreviewErase()"
            >
              <Loader2 v-if="previewingErase" :size="14" class="spin" />
              <Eye v-else :size="14" />
              <span v-if="previewingErase">正在生成 3 秒擦除对比预览…</span>
              <span v-else>
                一键擦除预览（{{ currentTimeSec > 0.15 ? `当前 ${formatSec(currentTimeSec)}` : '自动定位说话帧' }}）
              </span>
            </button>
          </div>

          <template v-if="localEraseMode !== 'off'">
            <label class="switch-inline">
              <input
                v-model="localEraseOnlyDuringCues"
                type="checkbox"
                @change="saveEraseConfig(false)"
              />
              <span>仅在有对白时间段擦除（无台词空镜保持原画）</span>
            </label>

            <div class="erase-tools-row">
              <button
                type="button"
                class="mini-btn"
                :class="{ 'btn-on': showEraseGuide }"
                @click="showEraseGuide = !showEraseGuide"
              >
                {{ showEraseGuide ? '隐藏擦除框辅助线' : '显示并拖动擦除框' }}
              </button>
            </div>

            <div class="field-group">
              <label>擦除框垂直位置（距顶）：<strong>{{ localEraseBox.yPct.toFixed(1) }}%</strong></label>
              <input
                v-model.number="localEraseBox.yPct"
                type="range"
                min="40"
                max="92"
                step="0.5"
                class="range-input"
                @input="showEraseGuide = true"
                @change="saveEraseConfig(true)"
              />
            </div>
            <div class="field-group">
              <label>擦除框高度：<strong>{{ localEraseBox.hPct.toFixed(1) }}%</strong></label>
              <input
                v-model.number="localEraseBox.hPct"
                type="range"
                min="4"
                max="24"
                step="0.5"
                class="range-input"
                @input="showEraseGuide = true"
                @change="saveEraseConfig(true)"
              />
            </div>
            <div class="field-group">
              <label>擦除框宽度（居中）：<strong>{{ localEraseBox.wPct.toFixed(0) }}%</strong></label>
              <input
                v-model.number="localEraseBox.wPct"
                type="range"
                min="24"
                max="96"
                step="1"
                class="range-input"
                @input="onEraseWidthInput"
                @change="saveEraseConfig(true)"
              />
            </div>
          </template>
        </div>

        <!-- 卡片 ③：短剧字幕样式与排版 -->
        <div v-if="activeDub" class="insp-card">
          <h4 class="insp-title">③ 短剧字幕样式（实时预览）</h4>

          <div class="field-group">
            <label>字幕内容模式</label>
            <div class="radio-row">
              <button
                type="button"
                class="chip-btn"
                :class="{ active: localSubtitleMode === 'target_only' }"
                @click="onChangeStyle({ subtitleMode: 'target_only' })"
              >仅译文</button>
              <button
                type="button"
                class="chip-btn"
                :class="{ active: localSubtitleMode === 'bilingual' }"
                @click="onChangeStyle({ subtitleMode: 'bilingual' })"
              >双语对照</button>
              <button
                type="button"
                class="chip-btn"
                :class="{ active: localSubtitleMode === 'off' }"
                @click="onChangeStyle({ subtitleMode: 'off' })"
              >不烧录字幕</button>
            </div>
          </div>

          <template v-if="localSubtitleMode !== 'off'">
            <div class="field-group">
              <label>字幕视觉预设</label>
              <select
                v-model="localSubtitlePreset"
                class="field-select"
                @change="onChangeStyle({})"
              >
                <option value="comic_cinema">短剧漫影厚描边（推荐）</option>
                <option value="drama_karaoke">海外短剧逐词高光卡拉OK</option>
                <option value="clean_minimal">极简影视白字</option>
              </select>
            </div>

            <div class="field-group">
              <label>字号倍率：<strong>{{ localSubtitleScale.toFixed(2) }}x</strong></label>
              <input
                v-model.number="localSubtitleScale"
                type="range"
                min="0.7"
                max="1.5"
                step="0.05"
                class="range-input"
                @change="onChangeStyle({})"
              />
            </div>

            <div class="field-group">
              <label>字幕位置（二选一）</label>
              <div class="radio-row pos-radio-row">
                <button
                  type="button"
                  class="chip-btn"
                  :class="{ active: !isUsingEraseBoxAlignment }"
                  @click="setAlignToEraseBox(false)"
                >自定义底部边距</button>
                <button
                  type="button"
                  class="chip-btn"
                  :class="{ active: isUsingEraseBoxAlignment }"
                  :disabled="localEraseMode === 'off'"
                  :title="localEraseMode === 'off' ? '请先在上方或导出选项中勾选「擦除原片硬字幕」' : '新字幕自动对齐擦除框位置'"
                  @click="setAlignToEraseBox(true)"
                >对齐擦除区域</button>
              </div>
            </div>

            <div v-if="!isUsingEraseBoxAlignment" class="field-group">
              <label>底部安全边距：<strong>{{ localMarginPct.toFixed(1) }}%</strong></label>
              <input
                v-model.number="localMarginPct"
                type="range"
                min="4"
                max="30"
                step="0.5"
                class="range-input"
                @change="onChangeStyle({})"
              />
            </div>
            <div v-else class="aligned-pos-pill">
              已锁定对齐擦除区域（距底 <strong>{{ eraseAlignedMarginPct.toFixed(1) }}%</strong>，随擦除框联动）
            </div>
          </template>
        </div>

        <!-- 卡片 ④：成片合成与导出 -->
        <div v-if="activeDub && activeDub.status === 'completed'" class="insp-card">
          <h4 class="insp-title">④ 合成导出（{{ activeDub.short_label }}）</h4>

          <div class="export-options-box">
            <div class="export-opt-row">
              <label class="export-opt-check">
                <input
                  type="checkbox"
                  :checked="localSubtitleMode !== 'off'"
                  @change="onToggleExportBurnSubtitles(($event.target as HTMLInputElement).checked)"
                />
                <span>烧录译制字幕</span>
              </label>
              <div v-if="localSubtitleMode !== 'off'" class="export-opt-pills">
                <button
                  type="button"
                  class="mini-chip"
                  :class="{ active: localSubtitleMode === 'target_only' }"
                  @click="onChangeStyle({ subtitleMode: 'target_only' })"
                >仅译文</button>
                <button
                  type="button"
                  class="mini-chip"
                  :class="{ active: localSubtitleMode === 'bilingual' }"
                  @click="onChangeStyle({ subtitleMode: 'bilingual' })"
                >双语</button>
              </div>
            </div>

            <div class="export-opt-row">
              <label class="export-opt-check">
                <input
                  type="checkbox"
                  :checked="localEraseMode !== 'off'"
                  @change="onToggleExportEraseSubtitles(($event.target as HTMLInputElement).checked)"
                />
                <span>擦除原片硬字幕</span>
              </label>
              <div v-if="localEraseMode !== 'off'" class="export-opt-pills">
                <button
                  type="button"
                  class="mini-chip"
                  :class="{ active: localEraseMode === 'smart_stroke' }"
                  @click="onChangeEraseMode('smart_stroke')"
                >路线 A</button>
                <button
                  type="button"
                  class="mini-chip"
                  :class="{ active: localEraseMode === 'sttn_ai' }"
                  @click="onChangeEraseMode('sttn_ai')"
                >路线 B</button>
              </div>
            </div>

            <div class="export-opt-row" :class="{ disabled: localSubtitleMode === 'off' || localEraseMode === 'off' }">
              <label class="export-opt-check">
                <input
                  type="checkbox"
                  :checked="isUsingEraseBoxAlignment"
                  :disabled="localSubtitleMode === 'off' || localEraseMode === 'off'"
                  @change="setAlignToEraseBox(($event.target as HTMLInputElement).checked)"
                />
                <span>新字幕对齐擦除区域</span>
              </label>
              <span v-if="localSubtitleMode !== 'off'" class="export-opt-meta">
                {{ isUsingEraseBoxAlignment ? `对齐 ${eraseAlignedMarginPct.toFixed(1)}%` : `自定义边距 ${localMarginPct.toFixed(1)}%` }}
              </span>
            </div>
          </div>

          <div class="export-action-stack">
            <div v-if="exportDirty && activeDub.dubbed_video_path" class="export-dirty-hint">
              配置已变更，点击下方重新合成以更新译制成片
            </div>
            <button
              type="button"
              class="btn btn-primary full-btn"
              :disabled="exportingDub || isJobRunning"
              @click="handleExportDub"
            >
              <Download :size="15" />
              {{ exportingDub ? '正在合成导出…' : exportButtonLabel }}
            </button>

            <a
              v-if="activeDub.dubbed_video_path"
              :href="mediaUrl(activeDub.dubbed_video_path)"
              download
              class="btn btn-outline-primary full-btn"
            >
              <Download :size="14" />
              下载译制成片 MP4
            </a>
          </div>

          <div class="download-grid">
            <a
              :href="replaceAPI.subtitleDownloadUrl(project.id, activeDub.id, 'srt', localSubtitleMode === 'bilingual' ? 'bilingual' : 'target')"
              download
              class="dl-link"
            >下载 .SRT</a>
            <a
              :href="replaceAPI.subtitleDownloadUrl(project.id, activeDub.id, 'ass', localSubtitleMode === 'bilingual' ? 'bilingual' : 'target')"
              download
              class="dl-link"
            >下载 .ASS</a>
            <a
              v-if="activeDub.seed_video_path"
              :href="mediaUrl(activeDub.seed_video_path)"
              download
              class="dl-link"
            >下载直出视频</a>
            <a
              v-if="activeDub.dubbed_audio_path"
              :href="mediaUrl(activeDub.dubbed_audio_path)"
              download
              class="dl-link"
            >下载纯音轨</a>
          </div>
        </div>
      </aside>
    </div>

    <!-- 本集术语表弹窗（单集独立，上限 20 词，默认复用上一集） -->
    <div v-if="showGlossaryModal" class="modal-mask" @click.self="showGlossaryModal = false">
      <div class="modal-box glossary-modal">
        <h3>本集人名 / 专有名词术语表（{{ activeEpisode?.title || '当前集' }} · {{ validDraftGlossaryCount }}/{{ MAX_EPISODE_GLOSSARY }}）</h3>
        <p class="modal-sub">
          按单集独立生效（SeedAudio 1.5 上限 {{ MAX_EPISODE_GLOSSARY }} 个词条）；新增下一集时默认自动复用上一集术语表，可按本集实际出场角色增删调整。
        </p>
        <div class="glossary-rows">
          <div v-for="(item, idx) in draftGlossary" :key="idx" class="glossary-row">
            <input v-model.trim="item.source" class="field-input" placeholder="原文（如：林渊）" />
            <span class="arrow">→</span>
            <input v-model.trim="item.target" class="field-input" placeholder="目标译名（如：Lin Yuan）" />
            <button type="button" class="cue-del" @click="draftGlossary.splice(idx, 1)">×</button>
          </div>
        </div>
        <div class="glossary-toolbar">
          <button
            type="button"
            class="mini-btn"
            :disabled="draftGlossary.length >= MAX_EPISODE_GLOSSARY"
            @click="addGlossaryRow"
          >
            <Plus :size="13" />
            {{ draftGlossary.length >= MAX_EPISODE_GLOSSARY ? `已达单集 ${MAX_EPISODE_GLOSSARY} 词上限` : '新增词条' }}
          </button>
          <button
            v-if="previousEpisode"
            type="button"
            class="mini-btn"
            @click="reusePrevEpisodeGlossary"
          >
            复用上一集（{{ previousEpisode.title }}）
          </button>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" @click="showGlossaryModal = false">取消</button>
          <button type="button" class="btn btn-primary" :disabled="savingGlossary" @click="saveEpisodeGlossary">
            {{ savingGlossary ? '保存中…' : '保存本集术语表' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 路线 B：AI 时序去字幕独立绿色插件包下载弹窗（免装 Python，国内高速源） -->
    <div v-if="showEraserInstallModal" class="modal-mask" @click.self="closeEraserInstallModal">
      <div class="modal-card eraser-modal-card">
        <div class="modal-head">
          <h3>下载路线 B · AI 高清去字幕独立引擎</h3>
          <button type="button" class="close-x" @click="closeEraserInstallModal">×</button>
        </div>
        <p class="modal-desc">
          路线 B 为<strong>免装 Python / 免装 PyTorch 的独立绿色插件包</strong>，内置 <strong>PP-OCRv4_det</strong> 神经网络文字定位 + <strong>1080p 稠密光流干净帧还原</strong> + <strong>STTN 静态 ONNX</strong> 时空修复引擎，专攻复杂条纹、布料纹理与大幅运镜短剧去字幕。
        </p>

        <div class="eraser-env-box">
          <div class="env-row">
            <span class="env-k">引擎形态</span>
            <span class="env-v ok">✓ 独立绿色二进制包（无需安装 Python / PyTorch，开箱即用）</span>
          </div>
          <div class="env-row">
            <span class="env-k">硬件加速</span>
            <span class="env-v">{{ eraserStatus?.route_b?.device_label || '自动启用 Apple CoreML / Windows DirectML GPU 加速' }}</span>
          </div>
          <div class="env-row">
            <span class="env-k">下载源</span>
            <span class="env-v">{{ eraserStatus?.route_b?.download_source_label || '国内高速 CDN 加速源（多节点自动切换 + SHA256 校验）' }}</span>
          </div>
          <div class="env-row">
            <span class="env-k">包体大小</span>
            <span class="env-v">约 {{ eraserStatus?.route_b?.download_size_mb || 95 }} MB（隔离保存在 ~/.tuotu-drama/subtitle-eraser）</span>
          </div>
        </div>

        <div v-if="eraserInstalling || eraserInstallError || routeBInstalled" class="install-progress-box">
          <div class="prog-top">
            <span class="prog-stage">{{ eraserStatus?.route_b?.stage || (eraserInstalling ? '正在从国内加速源高速下载…' : '') }}</span>
            <span class="prog-pct">{{ eraserStatus?.route_b?.progress ?? 0 }}%</span>
          </div>
          <div class="prog-bar-track">
            <div
              class="prog-bar-fill"
              :class="{ err: Boolean(eraserInstallError), done: routeBInstalled }"
              :style="{ width: `${eraserStatus?.route_b?.progress ?? 0}%` }"
            />
          </div>
          <p v-if="eraserInstallError" class="install-err-msg">{{ eraserInstallError }}</p>
          <pre v-if="eraserStatus?.route_b?.logs?.length" class="install-log-box">{{ eraserStatus.route_b.logs.slice(-8).join('\n') }}</pre>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" @click="closeEraserInstallModal">
            {{ eraserInstalling ? '后台继续下载' : '暂不下载（用默认路线 A）' }}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="eraserInstalling"
            @click="handleInstallRouteB"
          >
            <Loader2 v-if="eraserInstalling" :size="14" class="spin" />
            <Download v-else :size="14" />
            {{ eraserInstalling ? '正在高速下载并初始化…' : '一键高速下载并启用（免装 Python）' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 一键硬字幕擦除对比预览弹窗（3 秒动态视频同步对比 + 高清关键帧对比） -->
    <div v-if="showErasePreviewModal && erasePreviewResult" class="modal-mask" @click.self="showErasePreviewModal = false">
      <div class="modal-card preview-modal-card">
        <div class="modal-head">
          <div class="prev-head-left">
            <h3>原片硬字幕擦除效果预览</h3>
            <span class="prev-meta-pill">
              {{ formatSec(erasePreviewResult.start_sec) }} – {{ formatSec(erasePreviewResult.end_sec) }} · 耗时 {{ (erasePreviewResult.elapsed_ms / 1000).toFixed(1) }}s
            </span>
          </div>
          <button type="button" class="close-x" @click="showErasePreviewModal = false">×</button>
        </div>

        <div class="prev-toolbar">
          <div class="prev-mode-switch">
            <span class="prev-label">对比方案：</span>
            <button
              v-for="m in previewModeOptions"
              :key="m.id"
              type="button"
              class="mini-chip"
              :class="{ active: erasePreviewResult.mode === m.id }"
              :disabled="previewingErase"
              @click="handlePreviewErase(m.id, erasePreviewResult.focus_sec)"
            >
              {{ m.label }}
            </button>
          </div>
          <div class="prev-view-tabs">
            <button
              type="button"
              class="mini-chip"
              :class="{ active: erasePreviewTab === 'video' }"
              @click="erasePreviewTab = 'video'"
            >
              动态视频对比
            </button>
            <button
              type="button"
              class="mini-chip"
              :class="{ active: erasePreviewTab === 'frame' }"
              @click="erasePreviewTab = 'frame'"
            >
              高清定格帧对比
            </button>
          </div>
        </div>

        <div v-if="eraseSampledAtSecs.length > 1" class="prev-samples-row">
          <span class="prev-label">切换说话时刻重测：</span>
          <button
            v-for="(sec, i) in eraseSampledAtSecs"
            :key="i"
            type="button"
            class="time-pill"
            :class="{ active: Math.abs(sec - erasePreviewResult.focus_sec) < 0.3 }"
            :disabled="previewingErase"
            @click="handlePreviewErase(erasePreviewResult.mode, sec)"
          >
            {{ formatSec(sec) }}
          </button>
        </div>

        <div v-if="previewingErase" class="prev-loading-banner">
          <Loader2 :size="14" class="spin" />
          <span>正在重新渲染擦除对比片段…</span>
        </div>

        <!-- Tab 1：3 秒动态视频同步对比 -->
        <div v-if="erasePreviewTab === 'video'" class="prev-compare-grid" :class="{ portrait: isPortraitVideo }">
          <div class="prev-pane">
            <div class="prev-pane-badge before">擦除前 · 原片片段</div>
            <video
              ref="prevBeforeVideoRef"
              :key="erasePreviewResult.before_video_path"
              :src="mediaUrl(erasePreviewResult.before_video_path)"
              muted
              loop
              autoplay
              playsinline
              controls
              class="prev-media"
              @play="syncPreviewVideos('play', 'before')"
              @pause="syncPreviewVideos('pause', 'before')"
              @seeking="syncPreviewVideos('seek', 'before')"
            />
          </div>
          <div class="prev-pane">
            <div class="prev-pane-badge after">擦除后 · {{ previewModeLabel(erasePreviewResult.mode) }}</div>
            <video
              ref="prevAfterVideoRef"
              :key="erasePreviewResult.after_video_path"
              :src="mediaUrl(erasePreviewResult.after_video_path)"
              loop
              autoplay
              playsinline
              controls
              class="prev-media"
              @play="syncPreviewVideos('play', 'after')"
              @pause="syncPreviewVideos('pause', 'after')"
              @seeking="syncPreviewVideos('seek', 'after')"
            />
          </div>
        </div>

        <!-- Tab 2：中心说话帧高清静图对比 -->
        <div v-else class="prev-compare-grid" :class="{ portrait: isPortraitVideo }">
          <div class="prev-pane">
            <div class="prev-pane-badge before">擦除前 · {{ formatSec(erasePreviewResult.focus_sec) }} 原帧</div>
            <img :src="mediaUrl(erasePreviewResult.before_frame_path)" class="prev-media" alt="擦除前原帧" />
          </div>
          <div class="prev-pane">
            <div class="prev-pane-badge after">擦除后 · {{ previewModeLabel(erasePreviewResult.mode) }}</div>
            <img :src="mediaUrl(erasePreviewResult.after_frame_path)" class="prev-media" alt="擦除后帧" />
          </div>
        </div>

        <div class="modal-actions prev-modal-actions">
          <button type="button" class="btn btn-ghost" @click="adjustEraseBoxFromPreview">
            微调擦除框位置
          </button>
          <div class="prev-actions-right">
            <button
              v-if="localEraseMode !== erasePreviewResult.mode"
              type="button"
              class="btn btn-primary"
              @click="applyPreviewMode"
            >
              采用此方案（{{ previewModeLabel(erasePreviewResult.mode) }}）
            </button>
            <button type="button" class="btn btn-ghost" @click="showErasePreviewModal = false">关闭</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Download,
  Eye,
  Film,
  Languages,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Save,
  ScanSearch,
  Sparkles,
  UploadCloud,
  Volume1,
  Volume2,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import {
  DRAMADUB_SUPPORTED_LANGS,
  DUB_LANGUAGE_OPTIONS,
  formatSec,
  mediaUrl,
  replaceAPI,
} from '~/composables/useReplaceApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  project: any
  episodes: any[]
  activeEpisode: any
  dubs: any[]
  libraryAssets: any
  creatingEpisode?: boolean
}>()

const emit = defineEmits<{
  reload: [episodeId?: number | null]
  'select-episode': [episodeId: number]
  'create-episode': []
  'rename-episode': [ep: any]
  'delete-episode': [ep: any]
  'cancel-job': []
}>()

const uploading = ref(false)
const uploadPct = ref(0)
const submittingDub = ref(false)
const exportingDub = ref(false)
const savingCues = ref(false)
const savingGlossary = ref(false)

const activeDubId = ref<number | null>(null)
const selectedDubbingKey = ref<string>('')
const manualSelectedProjectId = ref<number | null>(null)
const manualSelectedKey = ref<string>('')
const selectedTargetLang = ref('en')
const selectedEnhancement = ref<'off' | 'low' | 'medium' | 'high'>('medium')

const previewAudioSource = ref<'exported' | 'seed_video' | 'dub' | 'original'>('dub')
let pendingRestoreTimeSec: number | null = null
const exportDirty = ref(false)
const expandedPreview = ref(false)
const videoStageRef = ref<HTMLElement | null>(null)
const videoFrameRef = ref<HTMLElement | null>(null)
const videoRef = ref<HTMLVideoElement | null>(null)
const dubAudioRef = ref<HTMLAudioElement | null>(null)
const currentTimeSec = ref(0)
const stageBoxSize = reactive({ width: 0, height: 0 })
const intrinsicVideoSize = reactive({ width: 0, height: 0 })
let stageResizeObserver: ResizeObserver | null = null

function measureVideoStage() {
  const el = videoStageRef.value
  if (!el || typeof window === 'undefined') return
  const cs = window.getComputedStyle(el)
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
  const innerW = Math.max(0, el.clientWidth - padX)
  const innerH = Math.max(0, el.clientHeight - padY)
  if (innerW > 0 && innerH > 0) {
    stageBoxSize.width = innerW
    stageBoxSize.height = innerH
  }
}

// 原片硬字幕检测与擦除状态
const detectingSubtitles = ref(false)
const showEraseGuide = ref(false)
const draggingEraseBox = ref(false)
const eraseDetectStatus = ref<'unchecked' | 'detected' | 'clean' | 'manual'>('unchecked')
const eraseReason = ref('')
const eraseSampleTexts = ref<string[]>([])
const eraseSampledAtSecs = ref<number[]>([])
const localEraseMode = ref<'off' | 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar'>('off')
const lastActiveEraseMode = ref<'smart_stroke' | 'sttn_ai'>('smart_stroke')
const localAlignToEraseBox = ref(false)
const localEraseOnlyDuringCues = ref(true)
const localEraseBox = reactive({ xPct: 6, yPct: 76, wPct: 88, hPct: 10 })

// 路线 B（AI 小模型）安装状态与弹窗
const eraserStatus = ref<any>(props.libraryAssets?.subtitle_eraser || null)
const showEraserInstallModal = ref(false)
let eraserPollTimer: ReturnType<typeof setInterval> | null = null

// 一键擦除预览状态
const previewingErase = ref(false)
const showErasePreviewModal = ref(false)
const erasePreviewTab = ref<'video' | 'frame'>('video')
const erasePreviewResult = ref<any>(null)
const prevBeforeVideoRef = ref<HTMLVideoElement | null>(null)
const prevAfterVideoRef = ref<HTMLVideoElement | null>(null)
let syncingPreview = false

const previewModeOptions = [
  { id: 'smart_stroke' as const, label: '路线 A · 笔画无痕' },
  { id: 'sttn_ai' as const, label: '路线 B · AI 高清' },
]

function previewModeLabel(mode: string): string {
  return previewModeOptions.find(m => m.id === mode)?.label || mode
}

const routeBInstalled = computed(() => Boolean(eraserStatus.value?.route_b?.installed))
const eraserInstalling = computed(() => eraserStatus.value?.route_b?.install_status === 'installing')
const eraserInstallError = computed(() =>
  eraserStatus.value?.route_b?.install_status === 'failed' ? (eraserStatus.value?.route_b?.error || '安装失败') : '',
)
const eraseGuideLabel = computed(() => {
  if (localEraseMode.value === 'sttn_ai') return '路线 B · AI 高清擦除区'
  return '路线 A · 笔画无痕擦除区'
})

const editingCues = ref<Array<{ index: number; startSec: number; endSec: number; sourceText: string; targetText: string }>>([])
const cuesDirty = ref(false)
const localSubtitleMode = ref<'target_only' | 'bilingual' | 'off'>('target_only')
const lastActiveSubtitleMode = ref<'target_only' | 'bilingual'>('target_only')
const localSubtitlePreset = ref<'comic_cinema' | 'drama_karaoke' | 'clean_minimal'>('comic_cinema')
const localSubtitleScale = ref(0.85)
const localMarginPct = ref(15.5)

const showGlossaryModal = ref(false)
const draftGlossary = ref<Array<{ source: string; target: string }>>([])

useDismissibleLayer({
  open: showGlossaryModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!savingGlossary.value) showGlossaryModal.value = false },
})
useDismissibleLayer({
  open: showEraserInstallModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => closeEraserInstallModal(),
})
useDismissibleLayer({
  open: () => Boolean(showErasePreviewModal.value && erasePreviewResult.value),
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { showErasePreviewModal.value = false },
})

const isJobRunning = computed(() => props.project?.job?.status === 'running')
const resolvedVideoDimensions = computed(() => {
  const w = Number(props.activeEpisode?.width || intrinsicVideoSize.width || props.project?.width || 1280)
  const h = Number(props.activeEpisode?.height || intrinsicVideoSize.height || props.project?.height || 720)
  return {
    width: w > 0 ? w : 1280,
    height: h > 0 ? h : 720,
  }
})
const isPortraitVideo = computed(() => resolvedVideoDimensions.value.height > resolvedVideoDimensions.value.width)
const defaultMarginPct = computed(() => 15.5)
const eraseAlignedMarginPct = computed(() => {
  const bottomFromEdge = 100 - (localEraseBox.yPct + localEraseBox.hPct)
  const lift = Math.max(0, (localEraseBox.hPct - 6) * 0.3)
  return Math.round(Math.min(32, Math.max(4, bottomFromEdge + lift)) * 10) / 10
})
const isUsingEraseBoxAlignment = computed(() => localEraseMode.value !== 'off' && localAlignToEraseBox.value)
const effectiveMarginPct = computed(() =>
  isUsingEraseBoxAlignment.value
    ? eraseAlignedMarginPct.value
    : Number(localMarginPct.value || defaultMarginPct.value),
)
const exportButtonLabel = computed(() => {
  const hasErase = localEraseMode.value !== 'off'
  const hasSub = localSubtitleMode.value !== 'off'
  if (hasErase && hasSub) return '擦除原字幕并烧录导出 MP4'
  if (hasErase && !hasSub) return '擦除原字幕并导出配音 MP4'
  if (!hasErase && hasSub) return '烧录字幕并导出 MP4'
  return '导出纯译制配音 MP4'
})

const MAX_EPISODE_GLOSSARY = 20
const activeDub = computed(() => props.dubs.find(d => d.id === activeDubId.value) || null)
const episodeGlossary = computed<Array<{ source: string; target: string }>>(() => {
  const list = Array.isArray(props.activeEpisode?.glossary)
    ? props.activeEpisode.glossary
    : (props.project?.settings?.translationGlossary || [])
  return list.slice(0, MAX_EPISODE_GLOSSARY)
})
const previousEpisode = computed<any | null>(() => {
  if (!props.activeEpisode || !props.episodes?.length) return null
  const idx = props.episodes.findIndex(e => e.id === props.activeEpisode.id)
  return idx > 0 ? props.episodes[idx - 1] : null
})
const validDraftGlossaryCount = computed(() =>
  draftGlossary.value.filter(g => g.source.trim()).length,
)

function buildDubbingOptionKey(cfg: any): string {
  if (!cfg) return ''
  return String(cfg.option_key || `${cfg.id}::${cfg.model || ''}`)
}

const dubbingConfigs = computed<any[]>(() => {
  const list = props.libraryAssets?.seed_audio_configs || []
  return list.filter((c: any) => c.supports_video_dubbing)
})
const selectedAudioConfig = computed(() =>
  dubbingConfigs.value.find(c => buildDubbingOptionKey(c) === selectedDubbingKey.value) || null,
)
const selectedAudioConfigId = computed<number | null>(() =>
  selectedAudioConfig.value ? Number(selectedAudioConfig.value.id) : null,
)
const selectedAudioModel = computed<string | null>(() => {
  const m = String(selectedAudioConfig.value?.model || '').trim()
  return m || null
})
const isSelectedDramaDub = computed(() => {
  if (selectedAudioConfig.value?.engine === 'dramadub') return true
  return /^dramadub(?:[-_:/].+)?$/i.test(String(selectedAudioModel.value || ''))
})
const selectedEngineBadge = computed(() => (isSelectedDramaDub.value ? 'DramaDub' : 'SeedAudio 1.5'))
const requiresMediaRelayForSelected = computed(() => {
  if (!selectedAudioConfig.value) return true
  if (typeof selectedAudioConfig.value.requires_media_relay === 'boolean') {
    return selectedAudioConfig.value.requires_media_relay
  }
  return !isSelectedDramaDub.value
})
const availableLanguageOptions = computed(() => {
  if (isSelectedDramaDub.value) {
    return DUB_LANGUAGE_OPTIONS.map(opt => ({
      ...opt,
      disabled: !DRAMADUB_SUPPORTED_LANGS.has(opt.code),
    }))
  }
  return DUB_LANGUAGE_OPTIONS.map(opt => ({ ...opt, disabled: false }))
})
const seedAudioReady = computed(() => dubbingConfigs.value.length > 0)
const mediaRelayReady = computed(() => props.libraryAssets?.media_relay_ready !== false)

function ensureValidLanguageForCurrentEngine() {
  if (isSelectedDramaDub.value && !DRAMADUB_SUPPORTED_LANGS.has(selectedTargetLang.value)) {
    selectedTargetLang.value = 'en'
  } else if (!isSelectedDramaDub.value && !DUB_LANGUAGE_OPTIONS.some(o => o.code === selectedTargetLang.value)) {
    selectedTargetLang.value = 'en'
  }
}

watch(
  [
    () => props.project?.id,
    () => props.project?.settings?.audioConfigId,
    () => props.project?.settings?.audioModel,
    dubbingConfigs,
  ],
  ([projId, savedId, savedModel, list]) => {
    if (!list.length) {
      selectedDubbingKey.value = ''
      return
    }
    if (manualSelectedProjectId.value !== (projId ?? null)) {
      manualSelectedProjectId.value = projId ?? null
      manualSelectedKey.value = ''
    }
    // 用户在当前项目中已手动切换过线路且该线路有效时，防止后台轮询/旧快照把选择冲回默认线路
    if (manualSelectedKey.value && list.some(c => buildDubbingOptionKey(c) === manualSelectedKey.value)) {
      if (selectedDubbingKey.value !== manualSelectedKey.value) {
        selectedDubbingKey.value = manualSelectedKey.value
      }
      ensureValidLanguageForCurrentEngine()
      return
    }
    const wantId = savedId ? Number(savedId) : null
    const wantModel = typeof savedModel === 'string' && savedModel.trim() ? savedModel.trim().toLowerCase() : null

    if (wantId && wantModel) {
      const exact = list.find(c => Number(c.id) === wantId && String(c.model || '').toLowerCase() === wantModel)
      if (exact) {
        selectedDubbingKey.value = buildDubbingOptionKey(exact)
        ensureValidLanguageForCurrentEngine()
        return
      }
    }
    if (wantModel) {
      const byModel = list.find(c => String(c.model || '').toLowerCase() === wantModel)
      if (byModel) {
        selectedDubbingKey.value = buildDubbingOptionKey(byModel)
        ensureValidLanguageForCurrentEngine()
        return
      }
    }
    if (wantId) {
      const byId = list.find(c => Number(c.id) === wantId && c.engine !== 'dramadub')
        || list.find(c => Number(c.id) === wantId)
      if (byId) {
        selectedDubbingKey.value = buildDubbingOptionKey(byId)
        ensureValidLanguageForCurrentEngine()
        return
      }
    }
    if (!selectedDubbingKey.value || !list.some(c => buildDubbingOptionKey(c) === selectedDubbingKey.value)) {
      const preferred = list.find(c => c.is_active && c.engine !== 'dramadub')
        || list.find(c => c.is_active)
        || list[0]
      selectedDubbingKey.value = buildDubbingOptionKey(preferred)
      ensureValidLanguageForCurrentEngine()
    }
  },
  { immediate: true },
)

async function onChangeAudioConfig() {
  manualSelectedProjectId.value = props.project?.id ?? null
  manualSelectedKey.value = selectedDubbingKey.value
  ensureValidLanguageForCurrentEngine()
  const nextId = selectedAudioConfigId.value
  const nextModel = selectedAudioModel.value
  if (!props.project?.id || !nextId) return
  if (props.project.settings && typeof props.project.settings === 'object') {
    props.project.settings.audioConfigId = nextId
    props.project.settings.audioModel = nextModel
  }
  try {
    await replaceAPI.patch(props.project.id, {
      settings: {
        audioConfigId: nextId,
        audioModel: nextModel,
      },
    })
  } catch {}
}

const selectedLangShort = computed(() => {
  return DUB_LANGUAGE_OPTIONS.find(o => o.code === selectedTargetLang.value)?.shortLabel || selectedTargetLang.value.toUpperCase()
})
const hasExistingForSelectedLang = computed(() =>
  props.dubs.some(d => d.target_language === selectedTargetLang.value),
)

const activeCueIndex = computed(() => {
  const t = currentTimeSec.value
  return editingCues.value.findIndex(c => t >= c.startSec && t <= c.endSec)
})
const activeSubtitleCue = computed(() =>
  activeCueIndex.value >= 0 ? editingCues.value[activeCueIndex.value] : null,
)

const computedFrameBox = computed(() => {
  const { width: vw, height: vh } = resolvedVideoDimensions.value
  const ratio = vw / vh
  const sw = stageBoxSize.width
  const sh = stageBoxSize.height
  if (sw > 40 && sh > 40) {
    let frameH = sh
    let frameW = frameH * ratio
    if (frameW > sw) {
      frameW = sw
      frameH = frameW / ratio
    }
    return {
      width: Math.max(120, Math.floor(frameW)),
      height: Math.max(120, Math.floor(frameH)),
      measured: true,
    }
  }
  const fallbackH = vh > vw ? 560 : 420
  return {
    width: Math.round(fallbackH * ratio),
    height: fallbackH,
    measured: false,
  }
})

const subtitleOverlayStyle = computed(() => {
  const frameH = computedFrameBox.value.height || (isPortraitVideo.value ? 560 : 420)
  const ratioFactor = isPortraitVideo.value ? 0.036 : 0.05
  const basePx = Math.min(30, Math.max(15, frameH * ratioFactor))
  return {
    bottom: `${effectiveMarginPct.value}%`,
    fontSize: `${Math.round(basePx * localSubtitleScale.value)}px`,
  }
})

const stageVideoSrc = computed(() => {
  if (previewAudioSource.value === 'exported' && activeDub.value?.dubbed_video_path) {
    return mediaUrl(activeDub.value.dubbed_video_path)
  }
  if (previewAudioSource.value === 'seed_video' && activeDub.value?.seed_video_path) {
    return mediaUrl(activeDub.value.seed_video_path)
  }
  return activeEpisodeSourceUrl.value
})

const videoFrameAspectStyle = computed(() => {
  const { width: vw, height: vh } = resolvedVideoDimensions.value
  const box = computedFrameBox.value
  if (box.measured) {
    return {
      width: `${box.width}px`,
      height: `${box.height}px`,
      aspectRatio: `${vw} / ${vh}`,
    }
  }
  return {
    aspectRatio: `${vw} / ${vh}`,
    maxWidth: '100%',
    maxHeight: '100%',
  }
})

const activeEpisodeSourceUrl = computed(() =>
  props.activeEpisode?.source_path ? mediaUrl(props.activeEpisode.source_path) : '',
)

const shouldRenderEraseOverlay = computed(() => {
  if (previewAudioSource.value === 'exported' || previewAudioSource.value === 'seed_video') return false
  if (localEraseMode.value === 'off') return false
  if (showEraseGuide.value || draggingEraseBox.value) return true
  if (!localEraseOnlyDuringCues.value) return true
  if (!editingCues.value.length) return true
  return Boolean(activeSubtitleCue.value)
})

const eraseOverlayStyle = computed(() => ({
  left: `${localEraseBox.xPct}%`,
  top: `${localEraseBox.yPct}%`,
  width: `${localEraseBox.wPct}%`,
  height: `${localEraseBox.hPct}%`,
}))

function syncEraseStateFromEpisode(ep: any | null) {
  const cfg = ep?.subtitle_erase
  if (!cfg) {
    eraseDetectStatus.value = 'unchecked'
    eraseReason.value = ''
    eraseSampleTexts.value = []
    eraseSampledAtSecs.value = []
    localEraseMode.value = 'off'
    lastActiveEraseMode.value = 'smart_stroke'
    localAlignToEraseBox.value = false
    localEraseOnlyDuringCues.value = true
    return
  }
  eraseDetectStatus.value = cfg.detectStatus || 'unchecked'
  eraseReason.value = cfg.reason || ''
  eraseSampleTexts.value = Array.isArray(cfg.sampleTexts) ? cfg.sampleTexts : []
  eraseSampledAtSecs.value = Array.isArray(cfg.sampledAtSecs) ? cfg.sampledAtSecs : []
  localEraseMode.value = cfg.mode || 'off'
  if (cfg.lastActiveMode === 'sttn_ai' || cfg.mode === 'sttn_ai') {
    lastActiveEraseMode.value = 'sttn_ai'
  } else if (cfg.lastActiveMode === 'smart_stroke' || cfg.mode === 'smart_stroke') {
    lastActiveEraseMode.value = 'smart_stroke'
  }
  localAlignToEraseBox.value = Boolean(cfg.alignNewSubtitle)
  localEraseOnlyDuringCues.value = cfg.onlyDuringCues !== false
  if (cfg.box) {
    localEraseBox.xPct = Number(cfg.box.xPct ?? 6)
    localEraseBox.yPct = Number(cfg.box.yPct ?? 76)
    localEraseBox.wPct = Number(cfg.box.wPct ?? 88)
    localEraseBox.hPct = Number(cfg.box.hPct ?? 10)
  }
}

watch(
  () => props.activeEpisode,
  (ep) => {
    syncEraseStateFromEpisode(ep)
  },
  { immediate: true, deep: true },
)

async function handleDetectHardSubtitles() {
  if (!props.project?.id || !props.activeEpisode?.id) return
  detectingSubtitles.value = true
  try {
    const res = await replaceAPI.detectEpisodeSubtitles(props.project.id, props.activeEpisode.id)
    const cfg = res.subtitle_erase
    syncEraseStateFromEpisode({ subtitle_erase: cfg })
    if (cfg?.hasHardSubtitles) {
      showEraseGuide.value = true
      toast.success('AI 检测到原片硬字幕，已自动开启擦除并定位擦除框')
      if (activeDub.value && activeDub.value.margin_v_pct == null && res.recommended_margin_v_pct) {
        localMarginPct.value = res.recommended_margin_v_pct
        await onChangeStyle({})
      }
    } else {
      showEraseGuide.value = false
      toast.success('AI 抽帧检测完成：原片无硬字幕，无需遮罩擦除')
    }
    emit('reload', props.activeEpisode.id)
  } catch (err: any) {
    toast.error(err?.message || '视觉检测原片字幕失败')
  } finally {
    detectingSubtitles.value = false
  }
}

function onEraseWidthInput() {
  showEraseGuide.value = true
  localEraseBox.xPct = Math.max(1, Math.round(((100 - localEraseBox.wPct) / 2) * 10) / 10)
}

async function refreshEraserStatus() {
  try {
    const st = await replaceAPI.getSubtitleEraserStatus()
    eraserStatus.value = st
    return st
  } catch {
    return eraserStatus.value
  }
}

function stopEraserPolling() {
  if (eraserPollTimer) {
    clearInterval(eraserPollTimer)
    eraserPollTimer = null
  }
}

function startEraserPolling() {
  stopEraserPolling()
  eraserPollTimer = setInterval(async () => {
    const st = await refreshEraserStatus()
    if (!st?.route_b) return
    if (st.route_b.installed && st.route_b.install_status !== 'installing') {
      stopEraserPolling()
      localEraseMode.value = 'sttn_ai'
      showEraseGuide.value = true
      await saveEraseConfig()
      toast.success('路线 B AI 去字幕小模型安装完成，已自动切换为路线 B！')
      showEraserInstallModal.value = false
    } else if (st.route_b.install_status === 'failed') {
      stopEraserPolling()
    }
  }, 1500)
}

function closeEraserInstallModal() {
  showEraserInstallModal.value = false
  if (!eraserInstalling.value) stopEraserPolling()
}

async function handleInstallRouteB() {
  try {
    const st = await replaceAPI.installSubtitleEraser(false)
    eraserStatus.value = st
    if (st?.route_b?.installed) {
      localEraseMode.value = 'sttn_ai'
      showEraseGuide.value = true
      await saveEraseConfig()
      toast.success('路线 B 已就绪并切换生效')
      showEraserInstallModal.value = false
      return
    }
    startEraserPolling()
  } catch (err: any) {
    toast.error(err?.message || '启动安装失败')
  }
}

watch(
  () => props.libraryAssets?.subtitle_eraser,
  (val) => {
    if (val) eraserStatus.value = val
  },
  { immediate: true },
)

watch(
  videoStageRef,
  (el) => {
    stageResizeObserver?.disconnect()
    stageResizeObserver = null
    if (el && typeof ResizeObserver !== 'undefined') {
      measureVideoStage()
      stageResizeObserver = new ResizeObserver(() => {
        measureVideoStage()
      })
      stageResizeObserver.observe(el)
    }
  },
  { flush: 'post' },
)

watch([isPortraitVideo, expandedPreview], () => {
  nextTick(() => measureVideoStage())
})

onMounted(() => {
  void refreshEraserStatus()
  nextTick(() => measureVideoStage())
})

onBeforeUnmount(() => {
  stopEraserPolling()
  stageResizeObserver?.disconnect()
  stageResizeObserver = null
})

function enterLivePreviewForEdit() {
  if (activeDub.value?.dubbed_video_path) {
    exportDirty.value = true
  }
  if (previewAudioSource.value === 'exported' || previewAudioSource.value === 'seed_video') {
    previewAudioSource.value = activeDub.value?.dubbed_audio_path ? 'dub' : 'original'
    nextTick(() => {
      applyMuteState()
      if (currentTimeSec.value < 0.2 && editingCues.value.length > 0) {
        const first = editingCues.value[0]
        const mid = (Number(first.startSec || 0) + Number(first.endSec || 1)) * 0.5
        if (mid > 0.1) seekToTime(mid)
      }
    })
  }
}

async function onChangeEraseMode(mode: 'off' | 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar') {
  if (mode === 'sttn_ai') {
    const st = await refreshEraserStatus()
    if (!st?.route_b?.installed) {
      showEraserInstallModal.value = true
      if (st?.route_b?.install_status === 'installing') {
        startEraserPolling()
      }
      return
    }
  }
  localEraseMode.value = mode
  if (mode === 'smart_stroke' || mode === 'sttn_ai') {
    lastActiveEraseMode.value = mode
  }
  enterLivePreviewForEdit()
  if (mode !== 'off') {
    showEraseGuide.value = true
  } else {
    showEraseGuide.value = false
  }
  // 切换路线/开关时不强制覆盖 box，允许后端自动校验并纠偏偏离字幕带的擦除框
  await saveEraseConfig(false)
}

async function handlePreviewErase(
  explicitMode?: 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar',
  explicitTimeSec?: number,
) {
  if (!props.project?.id || !props.activeEpisode?.id) return
  const targetMode: 'smart_stroke' | 'sttn_ai' | 'delogo' | 'frosted_bar' =
    explicitMode || (localEraseMode.value === 'off' ? 'smart_stroke' : localEraseMode.value)

  if (targetMode === 'sttn_ai') {
    const st = await refreshEraserStatus()
    if (!st?.route_b?.installed) {
      showErasePreviewModal.value = false
      showEraserInstallModal.value = true
      if (st?.route_b?.install_status === 'installing') startEraserPolling()
      return
    }
  }

  previewingErase.value = true
  try {
    const timeSec = explicitTimeSec !== undefined
      ? explicitTimeSec
      : (currentTimeSec.value > 0.15 ? Number(currentTimeSec.value.toFixed(2)) : undefined)
    const res = await replaceAPI.previewEpisodeSubtitleErase(props.project.id, props.activeEpisode.id, {
      mode: targetMode,
      box: { ...localEraseBox },
      ...(timeSec !== undefined ? { time_sec: timeSec } : {}),
    })
    erasePreviewResult.value = res
    showErasePreviewModal.value = true
  } catch (err: any) {
    toast.error(err?.message || '生成擦除预览失败')
  } finally {
    previewingErase.value = false
  }
}

function syncPreviewVideos(action: 'play' | 'pause' | 'seek', source: 'before' | 'after') {
  if (syncingPreview) return
  const src = source === 'before' ? prevBeforeVideoRef.value : prevAfterVideoRef.value
  const dst = source === 'before' ? prevAfterVideoRef.value : prevBeforeVideoRef.value
  if (!src || !dst) return
  syncingPreview = true
  try {
    if (Math.abs(dst.currentTime - src.currentTime) > 0.12) {
      dst.currentTime = src.currentTime
    }
    if (action === 'play' && dst.paused) {
      dst.play().catch(() => {})
    } else if (action === 'pause' && !dst.paused) {
      dst.pause()
    }
  } finally {
    setTimeout(() => { syncingPreview = false }, 40)
  }
}

async function applyPreviewMode() {
  const m = erasePreviewResult.value?.mode
  if (!m) return
  await onChangeEraseMode(m)
  toast.success(`已采用「${previewModeLabel(m)}」`)
  showErasePreviewModal.value = false
}

function adjustEraseBoxFromPreview() {
  const focus = erasePreviewResult.value?.focus_sec
  const m = erasePreviewResult.value?.mode
  showErasePreviewModal.value = false
  if (localEraseMode.value === 'off' && m) {
    void onChangeEraseMode(m)
  } else {
    showEraseGuide.value = true
  }
  if (typeof focus === 'number' && Number.isFinite(focus)) {
    seekToTime(focus)
  }
}

async function saveEraseConfig(includeBox = true) {
  if (!props.project?.id || !props.activeEpisode?.id) return
  if (activeDub.value?.dubbed_video_path) {
    exportDirty.value = true
  }
  try {
    const res = await replaceAPI.patchEpisodeSubtitleErase(props.project.id, props.activeEpisode.id, {
      mode: localEraseMode.value,
      only_during_cues: localEraseOnlyDuringCues.value,
      align_new_subtitle: localAlignToEraseBox.value,
      ...(includeBox ? { box: { ...localEraseBox } } : {}),
    })
    if (res?.subtitle_erase) {
      eraseDetectStatus.value = res.subtitle_erase.detectStatus
      if (res.subtitle_erase.box) {
        localEraseBox.xPct = Number(res.subtitle_erase.box.xPct ?? localEraseBox.xPct)
        localEraseBox.yPct = Number(res.subtitle_erase.box.yPct ?? localEraseBox.yPct)
        localEraseBox.wPct = Number(res.subtitle_erase.box.wPct ?? localEraseBox.wPct)
        localEraseBox.hPct = Number(res.subtitle_erase.box.hPct ?? localEraseBox.hPct)
      }
    }
  } catch (err: any) {
    toast.error(err?.message || '保存擦除配置失败')
  }
}

async function setAlignToEraseBox(align: boolean) {
  if (align && localEraseMode.value === 'off') {
    toast.info('请先勾选开启「擦除原片硬字幕」后再对齐擦除区域')
    return
  }
  localAlignToEraseBox.value = align
  enterLivePreviewForEdit()
  await saveEraseConfig(false)
}

async function onToggleExportBurnSubtitles(checked: boolean) {
  if (checked) {
    await onChangeStyle({ subtitleMode: lastActiveSubtitleMode.value || 'target_only' })
  } else {
    await onChangeStyle({ subtitleMode: 'off' })
  }
}

async function onToggleExportEraseSubtitles(checked: boolean) {
  if (checked) {
    const target = lastActiveEraseMode.value === 'sttn_ai' && routeBInstalled.value
      ? 'sttn_ai'
      : 'smart_stroke'
    await onChangeEraseMode(target)
  } else {
    await onChangeEraseMode('off')
  }
}

function onEraseBoxMouseDown(ev: MouseEvent) {
  if (!showEraseGuide.value || !videoFrameRef.value) return
  ev.preventDefault()
  draggingEraseBox.value = true
  const startClientY = ev.clientY
  const startYPct = localEraseBox.yPct
  const frameRect = videoFrameRef.value.getBoundingClientRect()

  const onMove = (moveEv: MouseEvent) => {
    const dy = moveEv.clientY - startClientY
    const dPct = (dy / Math.max(1, frameRect.height)) * 100
    localEraseBox.yPct = Math.round(Math.min(96 - localEraseBox.hPct, Math.max(35, startYPct + dPct)) * 10) / 10
  }
  const onUp = () => {
    draggingEraseBox.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    void saveEraseConfig()
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

function syncLocalStateFromDub(dub: any | null) {
  if (!dub) {
    editingCues.value = []
    cuesDirty.value = false
    return
  }
  if (!cuesDirty.value) {
    editingCues.value = (dub.cues || []).map((c: any, idx: number) => ({
      index: idx + 1,
      startSec: Number(c.startSec ?? 0),
      endSec: Number(c.endSec ?? 1),
      sourceText: String(c.sourceText || ''),
      targetText: String(c.targetText || ''),
    }))
  }
  localSubtitleMode.value = dub.subtitle_mode || 'target_only'
  if (localSubtitleMode.value === 'target_only' || localSubtitleMode.value === 'bilingual') {
    lastActiveSubtitleMode.value = localSubtitleMode.value
  }
  localSubtitlePreset.value = dub.subtitle_preset || 'comic_cinema'
  localSubtitleScale.value = Number(dub.subtitle_scale || 0.85)
  localMarginPct.value = dub.margin_v_pct != null ? Number(dub.margin_v_pct) : 15.5
}

watch(
  () => props.dubs,
  (list) => {
    if (!list.length) {
      activeDubId.value = null
      syncLocalStateFromDub(null)
      return
    }
    if (!activeDubId.value || !list.some(d => d.id === activeDubId.value)) {
      const preferred = list.find(d => d.status === 'completed') || list[0]
      activeDubId.value = preferred.id
      cuesDirty.value = false
    }
    syncLocalStateFromDub(list.find(d => d.id === activeDubId.value) || null)
  },
  { immediate: true, deep: true },
)

watch(
  () => activeDub.value?.dubbed_video_path,
  (nextPath, prevPath) => {
    if (nextPath && nextPath !== prevPath) {
      previewAudioSource.value = 'exported'
      exportDirty.value = false
      showEraseGuide.value = false
      nextTick(() => applyMuteState())
    } else if (!nextPath && previewAudioSource.value === 'exported') {
      previewAudioSource.value = activeDub.value?.seed_video_path
        ? 'seed_video'
        : (activeDub.value?.dubbed_audio_path ? 'dub' : 'original')
      nextTick(() => applyMuteState())
    }
  },
  { immediate: true },
)

watch(
  () => activeDub.value?.seed_video_path,
  (nextSeedPath, prevSeedPath) => {
    if (nextSeedPath && nextSeedPath !== prevSeedPath && !activeDub.value?.dubbed_video_path) {
      previewAudioSource.value = 'seed_video'
      showEraseGuide.value = false
      nextTick(() => applyMuteState())
    } else if (!nextSeedPath && previewAudioSource.value === 'seed_video') {
      previewAudioSource.value = activeDub.value?.dubbed_audio_path ? 'dub' : 'original'
      nextTick(() => applyMuteState())
    }
  },
)

watch(
  () => props.activeEpisode?.id,
  () => {
    cuesDirty.value = false
    exportDirty.value = false
    currentTimeSec.value = 0
    intrinsicVideoSize.width = 0
    intrinsicVideoSize.height = 0
    nextTick(() => measureVideoStage())
  },
)

watch(showGlossaryModal, (open) => {
  if (open) {
    draftGlossary.value = episodeGlossary.value.length
      ? episodeGlossary.value.map(g => ({ source: g.source, target: g.target }))
      : [{ source: '', target: '' }]
  }
})

function selectDub(dubId: number) {
  if (activeDubId.value === dubId) return
  activeDubId.value = dubId
  cuesDirty.value = false
  const found = props.dubs.find(d => d.id === dubId) || null
  syncLocalStateFromDub(found)
  if (found?.target_language && (!isSelectedDramaDub.value || DRAMADUB_SUPPORTED_LANGS.has(found.target_language))) {
    selectedTargetLang.value = found.target_language
  }
  nextTick(() => applyMuteState())
}

function dubStatusLabel(status: string): string {
  if (status === 'completed') return '已完成'
  if (status === 'running' || status === 'pending') return '译制中…'
  if (status === 'failed') return '失败'
  return status
}

function applyMuteState() {
  const v = videoRef.value
  const a = dubAudioRef.value
  if (!v) return
  const useDub = previewAudioSource.value === 'dub' && Boolean(activeDub.value?.dubbed_audio_path)
  v.muted = useDub
  if (!useDub && a && !a.paused) {
    a.pause()
  } else if (useDub && a && !v.paused) {
    a.currentTime = v.currentTime
    a.playbackRate = v.playbackRate
    a.play().catch(() => {})
  }
}

function setAudioSource(mode: 'exported' | 'seed_video' | 'dub' | 'original') {
  const curT = videoRef.value?.currentTime ?? currentTimeSec.value
  if (Number.isFinite(curT) && curT > 0.1) {
    pendingRestoreTimeSec = curT
  }
  previewAudioSource.value = mode
  if (mode === 'exported' || mode === 'seed_video') {
    showEraseGuide.value = false
  }
  nextTick(() => applyMuteState())
}

function onVideoLoadedMetadata() {
  const v = videoRef.value
  if (!v) return
  if (v.videoWidth > 0 && v.videoHeight > 0) {
    intrinsicVideoSize.width = v.videoWidth
    intrinsicVideoSize.height = v.videoHeight
  }
  measureVideoStage()
  if (pendingRestoreTimeSec !== null && Number.isFinite(pendingRestoreTimeSec)) {
    const target = Math.min(pendingRestoreTimeSec, Math.max(0, (v.duration || pendingRestoreTimeSec) - 0.05))
    pendingRestoreTimeSec = null
    if (target > 0.1) {
      v.currentTime = target
      currentTimeSec.value = target
    }
  }
  applyMuteState()
}

function onVideoPlay() {
  const v = videoRef.value
  const a = dubAudioRef.value
  const useDub = previewAudioSource.value === 'dub' && Boolean(activeDub.value?.dubbed_audio_path)
  if (v) v.muted = useDub
  if (useDub && v && a) {
    a.currentTime = v.currentTime
    a.playbackRate = v.playbackRate
    a.play().catch(() => {})
  }
}

function onVideoPause() {
  const a = dubAudioRef.value
  if (a && !a.paused) a.pause()
}

function onVideoSeek() {
  const v = videoRef.value
  const a = dubAudioRef.value
  if (!v) return
  currentTimeSec.value = v.currentTime
  if (a && previewAudioSource.value === 'dub' && activeDub.value?.dubbed_audio_path) {
    a.currentTime = v.currentTime
  }
}

function onVideoRateChange() {
  const v = videoRef.value
  const a = dubAudioRef.value
  if (v && a) a.playbackRate = v.playbackRate
}

function onVideoTimeUpdate() {
  const v = videoRef.value
  const a = dubAudioRef.value
  if (!v) return
  currentTimeSec.value = v.currentTime
  if (a && previewAudioSource.value === 'dub' && activeDub.value?.dubbed_audio_path && !v.paused) {
    if (Math.abs(a.currentTime - v.currentTime) > 0.25) {
      a.currentTime = v.currentTime
    }
  }
}

function seekToTime(sec: number) {
  const v = videoRef.value
  if (!v) return
  v.currentTime = Math.max(0, Number(sec || 0))
  currentTimeSec.value = v.currentTime
  if (dubAudioRef.value && previewAudioSource.value === 'dub') {
    dubAudioRef.value.currentTime = v.currentTime
  }
}

async function onUploadSource(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !props.project?.id) return
  uploading.value = true
  uploadPct.value = 0
  try {
    await replaceAPI.uploadSourceWithProgress(
      props.project.id,
      file,
      (pct) => { uploadPct.value = pct },
      props.activeEpisode?.id,
    )
    toast.success('原片上传成功，现在可选择语种一键 AI 自动翻译配音')
    emit('reload', props.activeEpisode?.id)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  } finally {
    uploading.value = false
  }
}

async function handleStartDub() {
  if (!props.project?.id || !props.activeEpisode?.id) return
  submittingDub.value = true
  try {
    const res = await replaceAPI.createDub(props.project.id, {
      episode_id: props.activeEpisode.id,
      target_language: selectedTargetLang.value,
      dialogue_enhancement: selectedEnhancement.value,
      glossaries: episodeGlossary.value,
      audio_config_id: selectedAudioConfigId.value,
      audio_model: selectedAudioModel.value,
    })
    if (res?.dub?.id) {
      activeDubId.value = res.dub.id
    }
    cuesDirty.value = false
    toast.success(`已发起 ${selectedLangShort.value} 自动翻译配音，${selectedEngineBadge.value} 正在处理…`)
    emit('reload', props.activeEpisode.id)
  } catch (err: any) {
    toast.error(err?.message || '发起翻译配音失败')
  } finally {
    submittingDub.value = false
  }
}

async function handleDeleteDub(dub: any) {
  if (!window.confirm(`确定删除「${dub.language_label}」译制轨及其音频字幕吗？`)) return
  try {
    await replaceAPI.deleteDub(props.project.id, dub.id)
    toast.success('已删除译制轨')
    if (activeDubId.value === dub.id) {
      activeDubId.value = null
      cuesDirty.value = false
    }
    emit('reload', props.activeEpisode?.id)
  } catch (err: any) {
    toast.error(err?.message || '删除失败')
  }
}

function markCuesDirty() {
  cuesDirty.value = true
}

function addCueRow() {
  const last = editingCues.value[editingCues.value.length - 1]
  const start = last ? Number((last.endSec + 0.1).toFixed(2)) : Number(currentTimeSec.value.toFixed(2))
  editingCues.value.push({
    index: editingCues.value.length + 1,
    startSec: start,
    endSec: Number((start + 2.0).toFixed(2)),
    sourceText: '',
    targetText: '',
  })
  cuesDirty.value = true
}

function removeCueRow(idx: number) {
  editingCues.value.splice(idx, 1)
  cuesDirty.value = true
}

async function saveSubtitleChanges() {
  if (!activeDub.value) return
  savingCues.value = true
  try {
    await replaceAPI.patchDub(props.project.id, activeDub.value.id, {
      cues: editingCues.value,
      subtitle_mode: localSubtitleMode.value,
      subtitle_preset: localSubtitlePreset.value,
      subtitle_scale: localSubtitleScale.value,
      margin_v_pct: localMarginPct.value,
    })
    cuesDirty.value = false
    toast.success('字幕已保存（导出时将直接烧录最新字幕）')
    emit('reload', props.activeEpisode?.id)
  } catch (err: any) {
    toast.error(err?.message || '保存字幕失败')
  } finally {
    savingCues.value = false
  }
}

async function onChangeStyle(patch: { subtitleMode?: 'target_only' | 'bilingual' | 'off' }) {
  if (patch.subtitleMode) {
    localSubtitleMode.value = patch.subtitleMode
    if (patch.subtitleMode === 'target_only' || patch.subtitleMode === 'bilingual') {
      lastActiveSubtitleMode.value = patch.subtitleMode
    }
  }
  enterLivePreviewForEdit()
  if (!activeDub.value) return
  try {
    await replaceAPI.patchDub(props.project.id, activeDub.value.id, {
      subtitle_mode: localSubtitleMode.value,
      subtitle_preset: localSubtitlePreset.value,
      subtitle_scale: localSubtitleScale.value,
      margin_v_pct: localMarginPct.value,
    })
  } catch (err: any) {
    toast.error(err?.message || '保存样式失败')
  }
}

async function handleExportDub() {
  if (!activeDub.value) return
  if (cuesDirty.value) {
    await saveSubtitleChanges()
  }
  exportingDub.value = true
  try {
    await replaceAPI.exportDub(props.project.id, activeDub.value.id, false, {
      subtitle_mode: localSubtitleMode.value,
      erase_mode: localEraseMode.value,
      align_new_subtitle: localAlignToEraseBox.value,
      margin_v_pct: localMarginPct.value,
    })
    exportDirty.value = false
    toast.success('已开始合成导出译制成片 MP4…')
    emit('reload', props.activeEpisode?.id)
  } catch (err: any) {
    toast.error(err?.message || '导出失败')
  } finally {
    exportingDub.value = false
  }
}

function addGlossaryRow() {
  if (draftGlossary.value.length >= MAX_EPISODE_GLOSSARY) {
    toast.info(`单集术语表最多支持 ${MAX_EPISODE_GLOSSARY} 个词条`)
    return
  }
  draftGlossary.value.push({ source: '', target: '' })
}

function reusePrevEpisodeGlossary() {
  const prev = previousEpisode.value
  if (!prev) return
  const prevList = Array.isArray(prev.glossary) ? prev.glossary.slice(0, MAX_EPISODE_GLOSSARY) : []
  draftGlossary.value = prevList.length
    ? prevList.map((g: any) => ({ source: String(g?.source || ''), target: String(g?.target || '') }))
    : [{ source: '', target: '' }]
  toast.info(`已载入 ${prev.title} 的 ${prevList.length} 条术语，请按本集需要调整后保存`)
}

async function saveEpisodeGlossary() {
  if (!props.project?.id || !props.activeEpisode?.id) return
  const cleaned = draftGlossary.value
    .filter(g => g.source.trim())
    .map(g => ({ source: g.source.trim(), target: g.target.trim() }))
  if (cleaned.length > MAX_EPISODE_GLOSSARY) {
    toast.error(`本集术语表最多支持 ${MAX_EPISODE_GLOSSARY} 个词条（当前 ${cleaned.length} 条），请删减后再保存`)
    return
  }
  savingGlossary.value = true
  try {
    await replaceAPI.patchEpisode(props.project.id, props.activeEpisode.id, {
      glossary: cleaned,
    })
    showGlossaryModal.value = false
    toast.success(`已保存${props.activeEpisode.title || '本集'}术语表（${cleaned.length}/${MAX_EPISODE_GLOSSARY} 条）`)
    emit('reload', props.activeEpisode.id)
  } catch (err: any) {
    toast.error(err?.message || '保存本集术语表失败')
  } finally {
    savingGlossary.value = false
  }
}
</script>

<style scoped>
.translate-shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-1);
  overflow: hidden;
}
.tr-topbar {
  height: 52px;
  padding: 0 16px;
  background: var(--bg-0);
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}
.tr-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.back-btn, .ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12.5px;
  cursor: pointer;
}
.back-btn:hover, .ghost-btn:hover {
  border-color: var(--accent);
}
.proj-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.proj-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.proj-title {
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-1);
}
.mode-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(14, 116, 144, 0.14);
  color: #0e7490;
}
.proj-sub {
  font-size: 11.5px;
  color: var(--text-3);
}
.episode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 16px;
  background: var(--bg-0);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.ep-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
}
.ep-bar-label {
  font-size: 12px;
  color: var(--text-3);
}
.ep-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
  white-space: nowrap;
}
.ep-tab.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.1);
  color: var(--text-1);
  font-weight: 600;
}
.ep-meta {
  font-size: 11px;
  color: var(--text-3);
}
.ep-langs {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  background: rgba(14, 116, 144, 0.16);
  color: #0e7490;
}
.ep-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 0 2px;
}
.ep-del:hover {
  color: #ef4444;
}
.ep-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.ep-add-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.ep-hint {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
}
.job-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 16px;
  background: rgba(79, 70, 229, 0.1);
  color: var(--accent);
  font-size: 12.5px;
  flex-shrink: 0;
}
.job-banner.err {
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
}
.job-pct {
  font-weight: 700;
  margin-left: auto;
}
.banner-btn {
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.tr-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 350px;
  gap: 14px;
  padding: 14px 16px;
  overflow: hidden;
}
.tr-main {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
}
.empty-upload-stage {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}
.upload-hero {
  width: 100%;
  max-width: 560px;
  padding: 48px 32px;
  border-radius: 16px;
  border: 2px dashed var(--border);
  background: var(--bg-0);
  text-align: center;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--text-2);
  transition: border-color 0.16s ease;
}
.upload-hero:hover {
  border-color: var(--accent);
}
.upload-hero h3 {
  margin: 4px 0 0;
  font-size: 17px;
  color: var(--text-1);
}
.upload-hero p {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  max-width: 420px;
}
.upload-cta {
  margin-top: 8px;
  padding: 8px 18px;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
}
.player-card {
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  height: clamp(340px, 47vh, 540px);
  transition: height 0.18s var(--ease-standard, ease);
}
.tr-main.is-preview-expanded:not(.is-portrait-layout) .player-card {
  height: clamp(440px, 64vh, 720px);
}
.player-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
  flex-shrink: 0;
}
.audio-switch {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 2px;
  border-radius: 8px;
  background: var(--bg-1);
}
.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.seg-btn.active {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.seg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.spec-chip {
  font-size: 11.5px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.view-size-chip,
.reupload-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}
.view-size-chip:hover,
.reupload-chip:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.view-size-chip.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.1);
  color: var(--accent);
  font-weight: 600;
}
.video-stage {
  flex: 1;
  min-height: 0;
  background: radial-gradient(circle at 50% 50%, #161b26 0%, #090b10 100%);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 10px;
  overflow: hidden;
}
.video-frame {
  position: relative;
  max-height: 100%;
  max-width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 8px;
  background: #000;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(255, 255, 255, 0.08);
}

/* 竖屏剧自适应布局：宽屏下左播放器全高 + 右字幕时间轴并排，彻底消除竖屏小画面与两侧大黑边 */
@media (min-width: 1120px) {
  .tr-main.is-portrait-layout {
    display: grid;
    grid-template-columns: clamp(340px, 31vw, 470px) minmax(330px, 1fr);
    gap: 14px;
    align-items: stretch;
  }
  .tr-main.is-portrait-layout.is-preview-expanded {
    grid-template-columns: clamp(420px, 40vw, 580px) minmax(290px, 1fr);
  }
  .tr-main.is-portrait-layout .player-card {
    height: 100%;
    min-height: 0;
  }
  .tr-main.is-portrait-layout .player-toolbar {
    padding: 7px 10px;
  }
  .tr-main.is-portrait-layout .seg-btn {
    padding: 4px 8px;
    font-size: 11.5px;
  }
  .tr-main.is-portrait-layout .cue-panel {
    height: 100%;
    min-height: 0;
  }
}
@media (max-width: 1119px) {
  .tr-main.is-portrait-layout .player-card {
    height: clamp(420px, 56vh, 600px);
  }
}
.stage-video {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: fill;
  background: #000;
}
.subtitle-overlay {
  position: absolute;
  left: 6%;
  right: 6%;
  text-align: center;
  pointer-events: none;
  z-index: 4;
  line-height: 1.3;
}
.erase-overlay {
  position: absolute;
  z-index: 3;
  border-radius: 6px;
  pointer-events: none;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  transition: background-color 0.15s ease;
}
.erase-overlay.erase-delogo {
  backdrop-filter: blur(7px);
  -webkit-backdrop-filter: blur(7px);
  background: rgba(15, 23, 42, 0.12);
}
.erase-overlay.erase-smart_stroke,
.erase-overlay.erase-sttn_ai {
  background: rgba(14, 165, 233, 0.12);
  border: 1.5px dashed rgba(56, 189, 248, 0.78);
}
.export-dirty-hint {
  font-size: 11px;
  line-height: 1.4;
  color: #b45309;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 6px;
  padding: 5px 8px;
  text-align: center;
}
.erase-overlay.erase-frosted_bar {
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  background: rgba(15, 23, 42, 0.34);
}
.erase-route-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
.route-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  cursor: pointer;
  text-align: left;
  transition: all 0.15s ease;
}
.route-btn:hover {
  border-color: var(--accent);
}
.route-btn.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.1);
}
.route-name {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.25;
}
.route-sub,
.route-tag {
  font-size: 10px;
  line-height: 1.2;
  color: var(--text-3);
}
.route-tag {
  padding: 1px 5px;
  border-radius: 4px;
}
.route-tag.tag-default {
  background: rgba(79, 70, 229, 0.12);
  color: var(--accent);
}
.route-tag.tag-ready {
  background: rgba(22, 163, 74, 0.14);
  color: #15803d;
}
.route-tag.tag-install {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}
.erase-legacy-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  flex-wrap: wrap;
}
.legacy-label {
  font-size: 11px;
  color: var(--text-3);
}
.mini-chip {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 11px;
  cursor: pointer;
}
.mini-chip.active {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(79, 70, 229, 0.08);
}
.erase-mode-hint {
  margin: 6px 0 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-3);
}
.eraser-modal-card {
  max-width: 520px;
}
.eraser-env-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  font-size: 12px;
}
.env-row {
  display: flex;
  gap: 10px;
  line-height: 1.45;
}
.env-k {
  flex: 0 0 74px;
  color: var(--text-3);
  font-weight: 500;
}
.env-v {
  color: var(--text-1);
  word-break: break-word;
}
.env-v.ok {
  color: #15803d;
  font-weight: 500;
}
.env-v.warn {
  color: #b45309;
  font-weight: 500;
}
.py-hint-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(217, 119, 6, 0.35);
  background: rgba(217, 119, 6, 0.08);
}
.py-hint-title {
  font-size: 12px;
  font-weight: 600;
  color: #92400e;
}
.py-hint-cmd {
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.07);
  font-size: 12px;
  user-select: all;
}
.install-progress-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.prog-top {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-2);
}
.prog-bar-track {
  height: 7px;
  border-radius: 999px;
  background: var(--bg-2, #e5e7eb);
  overflow: hidden;
}
.prog-bar-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.25s ease;
}
.prog-bar-fill.done {
  background: #16a34a;
}
.prog-bar-fill.err {
  background: #dc2626;
}
.install-err-msg {
  margin: 0;
  font-size: 12px;
  color: #dc2626;
}
.install-log-box {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: #0f172a;
  color: #cbd5e1;
  font-size: 11px;
  line-height: 1.45;
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
.preview-erase-btn {
  margin-top: 8px;
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(79, 70, 229, 0.38);
  background: rgba(79, 70, 229, 0.09);
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}
.preview-erase-btn:hover:not(:disabled) {
  background: rgba(79, 70, 229, 0.16);
  border-color: var(--accent);
}
.preview-erase-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.preview-modal-card {
  width: min(920px, 94vw);
  max-width: 920px;
}
.prev-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.prev-meta-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.prev-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.prev-mode-switch,
.prev-view-tabs,
.prev-samples-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.prev-label {
  font-size: 11.5px;
  color: var(--text-3);
}
.time-pill.active {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(79, 70, 229, 0.1);
}
.prev-loading-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(79, 70, 229, 0.08);
  color: var(--accent);
  font-size: 12px;
}
.prev-compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.prev-pane {
  position: relative;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: #0b0f19;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.prev-pane-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  color: #fff;
  pointer-events: none;
}
.prev-pane-badge.before {
  background: rgba(15, 23, 42, 0.8);
}
.prev-pane-badge.after {
  background: rgba(79, 70, 229, 0.9);
}
.prev-media {
  width: 100%;
  max-height: 54vh;
  object-fit: contain;
  display: block;
}
.prev-compare-grid.portrait .prev-media {
  max-height: 68vh;
}
.prev-modal-actions {
  justify-content: space-between;
}
.prev-actions-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.erase-overlay.with-guide {
  pointer-events: auto;
  cursor: ns-resize;
  border: 1.5px dashed #38bdf8;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
}
.erase-overlay.dragging {
  border-style: solid;
  border-color: #facc15;
}
.erase-guide-label {
  margin-top: -18px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(14, 116, 144, 0.9);
  color: #fff;
  font-size: 10.5px;
  white-space: nowrap;
}
.insp-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.detect-status-box {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  font-size: 12px;
}
.detect-status-box.st-clean {
  border-color: rgba(22, 163, 74, 0.35);
  background: rgba(22, 163, 74, 0.08);
  color: #15803d;
}
.detect-status-box.st-detected {
  border-color: rgba(14, 116, 144, 0.4);
  background: rgba(14, 116, 144, 0.09);
  color: #0e7490;
}
.detect-badge {
  font-weight: 600;
  display: block;
}
.detect-reason {
  margin: 4px 0 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-2);
}
.detect-samples {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-3);
}
.sampled-times {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.sampled-label {
  font-size: 11px;
  color: var(--text-3);
}
.time-pill {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.time-pill:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.switch-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
}
.erase-tools-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.mini-btn.btn-on {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(79, 70, 229, 0.08);
}
.sub-primary {
  font-weight: 800;
  color: #ffffff;
  word-break: break-word;
}
.sub-primary.preset-comic_cinema {
  text-shadow:
    -2px -2px 0 #0d0d0d,
    2px -2px 0 #0d0d0d,
    -2px 2px 0 #0d0d0d,
    2px 2px 0 #0d0d0d,
    0 3px 6px rgba(0, 0, 0, 0.85);
}
.sub-primary.preset-drama_karaoke {
  color: #ffd938;
  text-shadow:
    -2px -2px 0 #101010,
    2px -2px 0 #101010,
    -2px 2px 0 #101010,
    2px 2px 0 #101010,
    0 3px 8px rgba(0, 0, 0, 0.9);
}
.sub-primary.preset-clean_minimal {
  font-weight: 600;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.92);
}
.sub-secondary {
  margin-top: 3px;
  font-size: 0.76em;
  color: #e2e8f0;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.95);
}
.cue-panel {
  flex: 1;
  min-height: 180px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.cue-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cue-head-left h4 {
  margin: 0;
  font-size: 13.5px;
  color: var(--text-1);
  display: flex;
  align-items: center;
  gap: 8px;
}
.cue-lang-tag {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(14, 116, 144, 0.14);
  color: #0e7490;
}
.cue-count {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-3);
}
.cue-tip {
  font-size: 11.5px;
  color: var(--text-3);
}
.cue-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cue-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  font-size: 13px;
  color: var(--text-3);
  text-align: center;
}
.cue-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cue-row {
  display: grid;
  grid-template-columns: 28px 126px minmax(0, 1fr) 22px;
  gap: 8px;
  align-items: center;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  cursor: pointer;
}
.cue-row.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.08);
}
.cue-idx {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-3);
}
.cue-time {
  display: flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-3);
}
.time-input {
  width: 54px;
  padding: 3px 5px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 11.5px;
}
.cue-texts {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cue-target-input, .cue-source-input {
  width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 12.5px;
}
.cue-source-input {
  font-size: 11.5px;
  color: var(--text-2);
}
.cue-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  font-size: 16px;
  cursor: pointer;
}
.cue-del:hover {
  color: #ef4444;
}
.tr-inspector {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.warn-card {
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.09);
  color: #b45309;
  font-size: 12px;
}
.warn-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 700;
  margin-bottom: 6px;
}
.warn-list {
  margin: 0;
  padding-left: 16px;
  line-height: 1.5;
}
.insp-card {
  padding: 14px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.insp-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text-1);
}
.insp-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-2);
}
.dub-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dub-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  font-size: 12px;
  cursor: pointer;
}
.dub-pill.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.12);
}
.dub-pill.failed {
  border-color: rgba(239, 68, 68, 0.45);
}
.pill-code {
  font-weight: 700;
  color: var(--text-1);
}
.pill-status {
  font-size: 11px;
  color: var(--text-3);
}
.pill-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 0 2px;
}
.pill-del:hover {
  color: #ef4444;
}
.field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field-group label {
  font-size: 12px;
  color: var(--text-2);
}
.field-select, .field-input {
  width: 100%;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12.5px;
}
.engine-feature-note {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px dashed rgba(79, 70, 229, 0.32);
  background: rgba(79, 70, 229, 0.06);
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.45;
}
.radio-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.chip-btn {
  padding: 6px 6px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.chip-btn.active {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.range-input {
  width: 100%;
}
.full-btn {
  width: 100%;
  justify-content: center;
}
.err-box {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
  font-size: 12px;
  line-height: 1.45;
}
.export-preview {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}
.sub-head {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.export-video {
  width: 100%;
  max-height: 200px;
  border-radius: 8px;
  background: #000;
}
.download-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.dl-link {
  text-align: center;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12px;
  text-decoration: none;
}
.dl-link:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12px;
  cursor: pointer;
}
.modal-mask {
  position: fixed;
  inset: 0;
  padding: 16px;
  background: rgba(15, 23, 42, 0.62);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 80;
}
.modal-card {
  width: 520px;
  max-width: 94vw;
  max-height: 92vh;
  overflow-y: auto;
  background: var(--bg-0, #ffffff);
  color: var(--text-1, #0f172a);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 16px;
  padding: 18px 20px;
  box-shadow: 0 24px 64px rgba(15, 23, 42, 0.35);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.modal-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--text-1, #0f172a);
}
.modal-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-2, #475569);
}
.close-x {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid var(--border, #e2e8f0);
  background: var(--bg-1, #f8fafc);
  color: var(--text-2, #475569);
  font-size: 18px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.close-x:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.glossary-modal {
  width: 500px;
  max-width: 92vw;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
}
.glossary-modal h3 {
  margin: 0 0 6px;
  font-size: 16px;
  color: var(--text-1);
}
.modal-sub {
  margin: 0 0 12px;
  font-size: 12.5px;
  color: var(--text-2);
}
.glossary-rows {
  max-height: 260px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}
.glossary-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.glossary-row {
  display: grid;
  grid-template-columns: 1fr auto 1fr auto;
  gap: 8px;
  align-items: center;
}
.arrow {
  color: var(--text-3);
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.pos-radio-row {
  grid-template-columns: repeat(2, 1fr);
}
.chip-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.aligned-pos-pill {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px dashed rgba(79, 70, 229, 0.35);
  background: rgba(79, 70, 229, 0.06);
  color: var(--text-2);
  font-size: 12px;
}
.aligned-pos-pill strong {
  color: var(--accent);
}
.export-options-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  margin-bottom: 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-1);
}
.export-opt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 24px;
}
.export-opt-row.disabled {
  opacity: 0.48;
}
.export-opt-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-1);
  cursor: pointer;
  user-select: none;
}
.export-opt-row.disabled .export-opt-check {
  cursor: not-allowed;
}
.export-opt-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.export-opt-meta {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
}
.export-action-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.btn-outline-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid rgba(79, 70, 229, 0.38);
  background: rgba(79, 70, 229, 0.08);
  color: var(--accent);
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}
.btn-outline-primary:hover {
  background: rgba(79, 70, 229, 0.14);
}
</style>
