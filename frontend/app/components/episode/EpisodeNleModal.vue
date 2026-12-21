<template>
  <Teleport to="body">
    <div v-if="open" ref="studioRootEl" class="jy-studio" tabindex="-1">
      <!-- ==================== 顶栏 ==================== -->
      <header class="jy-header app-drag">
        <div class="jy-header-left">
          <button type="button" class="jy-btn jy-btn-ghost" @click="requestClose">
            <ArrowLeft :size="14" />
            <span>{{ isZh ? '退出剪辑台' : 'Exit' }}</span>
          </button>
          <span class="jy-divider" />
          <div class="jy-brand">
            <Scissors :size="14" class="jy-accent" />
            <strong>{{ isZh ? '拓途短剧在线剪辑台' : 'Tuotu Drama NLE' }}</strong>
            <span v-if="dirty" class="jy-dirty-dot" :title="isZh ? '有未保存的更改' : 'Unsaved changes'" />
          </div>
          <div class="jy-history-btns">
            <button type="button" class="jy-icon-btn" :disabled="!canUndo" :title="undoTooltip" @click="undo">
              <Undo2 :size="14" />
            </button>
            <button type="button" class="jy-icon-btn" :disabled="!canRedo" :title="redoTooltip" @click="redo">
              <Redo2 :size="14" />
            </button>
          </div>
        </div>

        <div class="jy-header-center">
          <span v-if="timeline" class="jy-stat-chip mono">
            {{ timeline.videoClips.length }} {{ isZh ? '段' : 'clips' }}
            · {{ formatTimecode(timeline.totalDurationSec, false) }}
            <template v-if="savedPct > 0">
              <span class="jy-stat-saved">✂ -{{ savedPct }}%</span>
            </template>
          </span>
          <span v-if="isEditorRunning && agentStepLabel" class="jy-agent-pill">
            <Loader2 :size="12" class="animate-spin" />
            {{ agentStepLabel }}
          </span>
        </div>

        <div class="jy-header-right">
          <button
            type="button"
            class="jy-btn"
            :disabled="busy || running"
            @click="$emit('autoEdit')"
          >
            <Loader2 v-if="isEditorRunning" :size="13" class="animate-spin" />
            <Sparkles v-else :size="13" />
            <span>{{ isZh ? 'AI 智能重剪' : 'AI Auto-Edit' }}</span>
          </button>
          <button
            type="button"
            class="jy-btn"
            :disabled="busy || running"
            @click="onAnalyze"
          >
            <Loader2 v-if="analyzing" :size="13" class="animate-spin" />
            <Wand2 v-else :size="13" />
            <span>{{ isZh ? '探针初剪' : 'Probe' }}</span>
          </button>
          <button
            type="button"
            class="jy-icon-btn"
            :title="isStudioFullscreen ? (isZh ? '退出沉浸全屏' : 'Exit Fullscreen') : (isZh ? '沉浸全屏' : 'Fullscreen Studio')"
            @click="toggleStudioFullscreen"
          >
            <Minimize2 v-if="isStudioFullscreen" :size="14" />
            <Maximize2 v-else :size="14" />
          </button>
          <button
            type="button"
            class="jy-btn"
            :disabled="!timeline || saving || running"
            @click="saveDraft"
          >
            <Save :size="13" />
            <span>{{ saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存' : 'Save') }}</span>
          </button>
          <button
            type="button"
            class="jy-btn jy-btn-primary"
            :disabled="!timeline || rendering || running"
            @click="exportFinalVideo"
          >
            <Loader2 v-if="rendering" :size="13" class="animate-spin" />
            <Download v-else :size="13" />
            <span>{{ rendering ? (isZh ? '导出中…' : 'Exporting…') : (isZh ? '导出成片' : 'Export MP4') }}</span>
          </button>
        </div>
      </header>

      <!-- ==================== 上半区：三栏剪映工作台 ==================== -->
      <div class="jy-upper">
        <!-- 左栏：素材 / 配乐 / 字幕 / 成片 -->
        <aside class="jy-left">
          <div class="jy-tabs">
            <button type="button" :class="['jy-tab', leftTab === 'shots' && 'on']" @click="leftTab = 'shots'">
              <Film :size="12" /> {{ isZh ? '镜头' : 'Shots' }}
            </button>
            <button type="button" :class="['jy-tab', leftTab === 'bgm' && 'on']" @click="leftTab = 'bgm'">
              <Music :size="12" /> {{ isZh ? '配乐' : 'BGM' }}
            </button>
            <button type="button" :class="['jy-tab', leftTab === 'sfx' && 'on']" @click="leftTab = 'sfx'">
              <Zap :size="12" /> {{ isZh ? '音效' : 'SFX' }}
            </button>
            <button type="button" :class="['jy-tab', leftTab === 'subs' && 'on']" @click="leftTab = 'subs'">
              <Type :size="12" /> {{ isZh ? '字幕' : 'Subs' }}
            </button>
            <button type="button" :class="['jy-tab', leftTab === 'exports' && 'on']" @click="leftTab = 'exports'">
              <Clapperboard :size="12" /> {{ isZh ? '成片' : 'Exports' }}
            </button>
          </div>

          <div class="jy-left-body">
            <!-- Tab 1: 分镜素材 -->
            <div v-if="leftTab === 'shots'" class="jy-shot-grid">
              <div v-for="(sb, idx) in readyStoryboards" :key="sb.id" class="jy-media-card">
                <div class="jy-media-thumb" @click="jumpToStoryboard(sb.id)">
                  <img
                    v-if="posterOf(mediaUrl(sbVideoUrl(sb)))"
                    :src="posterOf(mediaUrl(sbVideoUrl(sb))) || undefined"
                    alt=""
                  />
                  <span class="jy-media-badge">#{{ String(sb.storyboardNumber || sb.storyboard_number || idx + 1).padStart(2, '0') }}</span>
                  <span class="jy-media-dur mono">{{ sb.duration || 12 }}s</span>
                </div>
                <div class="jy-media-foot">
                  <span class="truncate">{{ sb.location || sb.title || `镜头 ${idx + 1}` }}</span>
                  <button type="button" class="jy-mini-add" :title="isZh ? '追加到时间轴末尾' : 'Append clip'" @click="appendStoryboardClip(sb)">
                    <Plus :size="11" />
                  </button>
                </div>
              </div>
            </div>

            <!-- Tab 2: 情绪配乐库 -->
            <div v-else-if="leftTab === 'bgm'" class="jy-bgm-drawer">
              <div class="jy-bgm-gen-box">
                <div class="jy-bgm-gen-row">
                  <select v-model="newBgmMood" class="jy-input">
                    <option value="warm_healing">温情治愈</option>
                    <option value="conflict_tension">冲突压迫</option>
                    <option value="dark_suspense">霓虹悬疑</option>
                    <option value="sad_destiny">悲伤宿命</option>
                    <option value="quirky_irony">荒诞黑色幽默</option>
                    <option value="climax_epic">高燃决战</option>
                  </select>
                  <button type="button" class="jy-btn jy-btn-xs" :disabled="generatingBgm" @click="handleGenerateBgm">
                    <Loader2 v-if="generatingBgm" :size="11" class="animate-spin" />
                    <Sparkles v-else :size="11" />
                    {{ isZh ? 'AI 生成' : 'AI Gen' }}
                  </button>
                  <button type="button" class="jy-btn jy-btn-xs" @click="bgmUploadInput?.click()">
                    <Upload :size="11" />
                  </button>
                  <input ref="bgmUploadInput" type="file" multiple accept=".mp3,.wav,.m4a,.aac" class="jy-hidden" @change="handleUploadBgm" />
                </div>
                <input
                  v-model="newBgmPrompt"
                  type="text"
                  class="jy-input"
                  :placeholder="isZh ? '可选：输入定制配乐氛围描述…' : 'Optional mood prompt…'"
                />
              </div>

              <div class="jy-bgm-list">
                <div v-for="track in bgmTracks" :key="track.id" class="jy-bgm-item">
                  <button type="button" class="jy-icon-btn sm" @click="togglePreviewTrack(track)">
                    <Pause v-if="previewingBgmId === track.id" :size="12" />
                    <Play v-else :size="12" />
                  </button>
                  <div class="jy-bgm-info">
                    <div class="jy-bgm-title truncate" :title="track.tags || track.title">{{ track.title }}</div>
                    <div class="jy-bgm-meta mono truncate">{{ track.mood }} · {{ track.bpm || 90 }} BPM · {{ Math.round(track.durationSec || track.duration_sec || 36) }}s</div>
                    <div v-if="track.tags" class="jy-bgm-tags truncate" :title="track.tags">{{ track.tags }}</div>
                  </div>
                  <button type="button" class="jy-mini-add" :title="isZh ? '添加到配乐轨' : 'Add to BGM track'" @click="addBgmToTrack(track)">
                    <Plus :size="12" />
                  </button>
                </div>
              </div>
              <audio ref="previewTrackAudioEl" class="jy-hidden" @ended="previewingBgmId = null" />
            </div>

            <!-- Tab 2.5: 短剧音效库（智能打标 + 一键插入红针处） -->
            <div v-else-if="leftTab === 'sfx'" class="jy-bgm-drawer">
              <div class="jy-bgm-gen-box">
                <div class="jy-bgm-gen-row">
                  <select v-model="sfxFilterCat" class="jy-input">
                    <option value="all">{{ isZh ? '全部分类' : 'All SFX' }}</option>
                    <option value="action_impact">{{ isZh ? '动作打击' : 'Action' }}</option>
                    <option value="foley_life">{{ isZh ? '门窗脚步' : 'Foley' }}</option>
                    <option value="digital_office">{{ isZh ? '数码职场' : 'Digital' }}</option>
                    <option value="weather_env">{{ isZh ? '天气环境' : 'Weather' }}</option>
                    <option value="human_crowd">{{ isZh ? '人群生理' : 'Crowd' }}</option>
                    <option value="cinematic_transition">{{ isZh ? '悬疑转场' : 'Transition' }}</option>
                  </select>
                  <button type="button" class="jy-btn jy-btn-xs" :title="isZh ? '上传本地音效（自动打标）' : 'Upload SFX'" @click="sfxUploadInput?.click()">
                    <Upload :size="11" />
                  </button>
                  <input ref="sfxUploadInput" type="file" multiple accept=".mp3,.wav,.m4a,.aac" class="jy-hidden" @change="handleUploadSfx" />
                </div>
                <input
                  v-model.trim="sfxSearchKw"
                  type="text"
                  class="jy-input"
                  :placeholder="isZh ? '搜音效 / 触发词：巴掌、摔门、震动…' : 'Search SFX…'"
                />
              </div>

              <div class="jy-bgm-list">
                <div v-for="s in filteredSfxTracks" :key="s.id" class="jy-bgm-item">
                  <button type="button" class="jy-icon-btn sm" @click="togglePreviewSfx(s)">
                    <Pause v-if="previewingSfxId === s.id" :size="12" />
                    <Play v-else :size="12" />
                  </button>
                  <div class="jy-bgm-info">
                    <div class="jy-bgm-title truncate" :title="s.tags || s.title">{{ s.title }}</div>
                    <div class="jy-bgm-meta mono truncate">{{ s.category }} · {{ Number(s.durationSec || s.duration_sec || 1.5).toFixed(1) }}s</div>
                    <div v-if="s.tags" class="jy-bgm-tags truncate" :title="s.tags">{{ s.tags }}</div>
                  </div>
                  <button type="button" class="jy-mini-add" :title="isZh ? '插入到当前红针位置' : 'Insert SFX at playhead'" @click="addSfxToTrack(s)">
                    <Plus :size="12" />
                  </button>
                </div>
              </div>
              <audio ref="previewSfxAudioEl" class="jy-hidden" @ended="previewingSfxId = null" />
            </div>

            <!-- Tab 3: 字幕列表 -->
            <div v-else-if="leftTab === 'subs'" class="jy-subs-drawer">
              <div class="jy-subs-top">
                <button type="button" class="jy-btn jy-btn-xs" @click="addSubtitleAtPlayhead">
                  <Plus :size="11" /> {{ isZh ? '在当前指针添加字幕' : 'Add at Playhead' }}
                </button>
              </div>
              <div class="jy-subs-list">
                <div
                  v-for="sub in timeline?.subtitles || []"
                  :key="sub.id"
                  :class="['jy-sub-row', selectedKind === 'subtitle' && selectedId === sub.id && 'on']"
                  @click="selectAndSeek('subtitle', sub.id, sub.startSec)"
                >
                  <span class="jy-sub-time mono">{{ formatTimecode(sub.startSec, false) }}</span>
                  <span class="jy-sub-text truncate">{{ sub.text }}</span>
                </div>
              </div>
            </div>

            <!-- Tab 4: 历史成片 -->
            <div v-else class="jy-exports-list">
              <div v-for="m in exportMerges" :key="m.id" class="jy-export-item">
                <div class="jy-export-meta">
                  <strong class="mono">{{ m.duration || 0 }}s</strong>
                  <span class="jy-dim">{{ m.model === 'timeline-editor-v1' ? (isZh ? 'AI 精剪' : 'Smart Cut') : (isZh ? '原片拼接' : 'Concat') }}</span>
                </div>
                <div v-if="m.merged_url || m.mergedUrl" class="jy-export-actions">
                  <a :href="mediaUrl(m.merged_url || m.mergedUrl)" target="_blank" rel="noopener" class="jy-btn jy-btn-xs">
                    <Play :size="10" /> {{ isZh ? '打开' : 'Open' }}
                  </a>
                  <a :href="mediaUrl(m.merged_url || m.mergedUrl)" download class="jy-btn jy-btn-xs">
                    <Download :size="10" />
                  </a>
                </div>
              </div>
              <p v-if="!exportMerges.length" class="jy-dim jy-empty-hint">{{ isZh ? '暂无导出成片' : 'No exports yet' }}</p>
            </div>
          </div>
        </aside>

        <!-- 中栏：实时所见即所得监视器 (Monitor) -->
        <main class="jy-center">
          <div ref="monitorStageWrapEl" class="jy-monitor-wrap">
            <div class="jy-monitor-canvas" :style="{ aspectRatio: monitorCssRatio }">
              <!-- 双缓冲无缝视频层（实时响应镜像/关键帧缩放平移/透明度/动态微特效/调色） -->
              <video
                ref="videoAEl"
                class="jy-video-layer"
                :class="{ visible: activeSlot === 'A' }"
                :style="activeSlot === 'A' ? activeVideoVisualStyle : undefined"
                playsinline
                preload="auto"
                @ended="onActiveVideoEnded('A')"
              />
              <video
                ref="videoBEl"
                class="jy-video-layer"
                :class="{ visible: activeSlot === 'B' }"
                :style="activeSlot === 'B' ? activeVideoVisualStyle : undefined"
                playsinline
                preload="auto"
                @ended="onActiveVideoEnded('B')"
              />

              <!-- 实时淡黑 / 闪白 / 悬疑暗角叠加层（匹配 FFmpeg 转场与特效） -->
              <div class="jy-fade-layer" :style="{ opacity: fadeBlackOpacity }" />
              <div v-if="flashWhiteOpacity > 0.01" class="jy-flash-layer" :style="{ opacity: flashWhiteOpacity }" />
              <div v-if="vignetteOpacity > 0.01" class="jy-vignette-layer" :style="{ opacity: vignetteOpacity }" />

              <!-- 1:1 实时动态字幕叠加层（支持画面上双击直接改台词） -->
              <div
                v-if="timeline?.burnSubtitles && activeSubtitle"
                class="jy-sub-overlay"
                :class="[`preset-${timeline.subtitlePreset || 'comic_cinema'}`, isPortraitRatio ? 'is-portrait' : 'is-landscape']"
              >
                <input
                  v-if="inlineEditingSubId === activeSubtitle.id"
                  ref="inlineSubInputEl"
                  v-model="inlineSubDraft"
                  type="text"
                  class="jy-inline-sub-input"
                  @keydown.enter.prevent="commitInlineSubEdit"
                  @keydown.escape.prevent="inlineEditingSubId = null"
                  @blur="commitInlineSubEdit"
                />
                <div
                  v-else
                  class="jy-sub-caption"
                  :title="isZh ? '双击直接在画面上修改台词' : 'Double-click to edit subtitle'"
                  @dblclick="startInlineSubEdit(activeSubtitle)"
                >
                  <template v-if="timeline.subtitlePreset === 'drama_karaoke'">
                    <span
                      v-for="(ch, ci) in activeSubtitleChars"
                      :key="ci"
                      :class="['jy-k-char', ci < activeKaraokeCharIndex && 'lit']"
                    >{{ ch }}</span>
                  </template>
                  <template v-else>{{ activeSubtitle.text }}</template>
                </div>
              </div>

              <!-- 监视器右上角状态浮标 -->
              <div class="jy-monitor-hud">
                <span v-if="activeClipInfo" class="jy-hud-pill mono">
                  #{{ String(activeClipInfo.clip.storyboardNumber).padStart(2, '0') }}
                  · {{ activeClipInfo.clip.speed }}x
                  <template v-if="activeClipInfo.clip.reverse"> · 倒放</template>
                  <template v-if="activeClipInfo.clip.mirror"> · 镜像</template>
                  <template v-if="activeClipInfo.isFrozenTail"> · 定格</template>
                </span>
                <span v-if="isLiveDucking" class="jy-hud-pill is-duck">
                  {{ isZh ? 'BGM 闪避中' : 'Ducking' }}
                </span>
                <button
                  type="button"
                  class="jy-hud-fs-btn"
                  :title="isMonitorFullscreen ? (isZh ? '退出画面全屏' : 'Exit Fullscreen') : (isZh ? '放大画面全屏预监' : 'Fullscreen Preview')"
                  @click="toggleMonitorFullscreen"
                >
                  <Minimize2 v-if="isMonitorFullscreen" :size="13" />
                  <Maximize2 v-else :size="13" />
                </button>
              </div>
            </div>

            <!-- 隐藏的实时同步配乐与音效播放器 -->
            <audio ref="bgmAudioEl" loop preload="auto" class="jy-hidden" />
            <audio ref="sfxAudioEl" preload="auto" class="jy-hidden" />
          </div>

          <!-- 监视器播控栏 -->
          <div class="jy-transport">
            <div class="jy-transport-left mono">
              <span class="jy-tc-now">{{ formatTimecode(playheadSec, true) }}</span>
              <span class="jy-tc-sep">/</span>
              <span class="jy-tc-total">{{ formatTimecode(totalDur, true) }}</span>
            </div>

            <div class="jy-transport-center">
              <button type="button" class="jy-icon-btn" :title="isZh ? '回到开头' : 'Start'" @click="seekTo(0)">
                <SkipBack :size="14" />
              </button>
              <button type="button" class="jy-icon-btn" :title="isZh ? '后退 0.1s (←)' : '-0.1s'" @click="nudgePlayhead(-0.1)">
                <ChevronLeft :size="15" />
              </button>
              <button type="button" class="jy-play-btn" :title="isZh ? '播放 / 暂停 (Space)' : 'Play / Pause'" @click="togglePlay">
                <Pause v-if="isPlaying" :size="16" />
                <Play v-else :size="16" />
              </button>
              <button type="button" class="jy-icon-btn" :title="isZh ? '前进 0.1s (→)' : '+0.1s'" @click="nudgePlayhead(0.1)">
                <ChevronRight :size="15" />
              </button>
              <button type="button" class="jy-icon-btn" :title="isZh ? '跳到下一镜' : 'Next Clip'" @click="jumpAdjacentClip(1)">
                <SkipForward :size="14" />
              </button>
            </div>

            <div class="jy-transport-right">
              <button type="button" class="jy-icon-btn" :title="muted ? (isZh ? '取消静音' : 'Unmute') : (isZh ? '静音' : 'Mute')" @click="toggleMute">
                <VolumeX v-if="muted" :size="14" />
                <Volume2 v-else :size="14" />
              </button>
              <button type="button" class="jy-btn jy-btn-xs" @click="toggleMonitorFullscreen">
                <Maximize2 :size="11" /> {{ isZh ? '全屏预监' : 'Fullscreen' }}
              </button>
            </div>
          </div>
        </main>

        <!-- 右栏：属性检查器 (Inspector) -->
        <aside class="jy-right">
          <!-- 选中视频片段属性 -->
          <div v-if="selectedVideo" class="jy-insp">
            <div class="jy-insp-title">
              <span>{{ isZh ? `视频片段 #${String(selectedVideo.storyboardNumber).padStart(2, '0')}` : `Clip #${selectedVideo.storyboardNumber}` }}</span>
              <span :class="['jy-verdict-tag', `v-${selectedVideo.qaVerdict || 'usable'}`]">
                {{ selectedVideo.qaVerdict === 'trimmed_rescued' ? '已智能裁切' : selectedVideo.qaVerdict === 'bad_take' ? '疑似废片' : '可用' }}
              </span>
            </div>

            <div v-if="selectedVideo.qaNote" class="jy-qa-box">
              {{ selectedVideo.qaNote }}
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '源片裁切区间' : 'Source Range' }}</span>
                <span class="mono jy-dim">{{ selectedVideo.inSec.toFixed(2) }}s – {{ selectedVideo.outSec.toFixed(2) }}s / {{ selectedVideo.sourceDurationSec.toFixed(1) }}s</span>
              </div>
              <div class="jy-source-bar">
                <div
                  class="jy-source-active"
                  :style="{
                    left: `${(selectedVideo.inSec / selectedVideo.sourceDurationSec) * 100}%`,
                    width: `${((selectedVideo.outSec - selectedVideo.inSec) / selectedVideo.sourceDurationSec) * 100}%`,
                  }"
                />
              </div>
              <div class="jy-grid-2">
                <label class="jy-num-field">
                  <span>{{ isZh ? '入点(s)' : 'In' }}</span>
                  <input type="number" step="0.1" min="0" :max="selectedVideo.outSec - 0.3" :value="selectedVideo.inSec" @change="updateSelectedVideoField('inSec', Number(($event.target as HTMLInputElement).value))" />
                </label>
                <label class="jy-num-field">
                  <span>{{ isZh ? '出点(s)' : 'Out' }}</span>
                  <input type="number" step="0.1" :min="selectedVideo.inSec + 0.3" :max="selectedVideo.sourceDurationSec" :value="selectedVideo.outSec" @change="updateSelectedVideoField('outSec', Number(($event.target as HTMLInputElement).value))" />
                </label>
              </div>
              <div class="jy-grid-2">
                <button type="button" class="jy-btn jy-btn-xs" @click="setInOutFromPlayhead('in')">[ {{ isZh ? '指针设入点' : 'Set In' }}</button>
                <button type="button" class="jy-btn jy-btn-xs" @click="setInOutFromPlayhead('out')">{{ isZh ? '指针设出点' : 'Set Out' }} ]</button>
              </div>
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '播放倍速与方向' : 'Speed & Direction' }}</span>
                <span class="mono">{{ selectedVideo.speed.toFixed(2) }}x</span>
              </div>
              <input type="range" min="0.5" max="2.0" step="0.05" :value="selectedVideo.speed" @input="updateSelectedVideoField('speed', Number(($event.target as HTMLInputElement).value))" />
              <div class="jy-preset-chips">
                <button v-for="sp in [0.75, 1.0, 1.15, 1.25, 1.5]" :key="sp" type="button" :class="['jy-chip', Math.abs(selectedVideo.speed - sp) < 0.01 && 'on']" @click="updateSelectedVideoField('speed', sp)">
                  {{ sp }}x
                </button>
              </div>
              <div class="jy-grid-2" style="margin-top:6px">
                <button
                  type="button"
                  :class="['jy-btn jy-btn-xs', selectedVideo.reverse && 'is-active']"
                  :title="isZh ? '将本镜视频与原声倒放' : 'Reverse video & audio'"
                  @click="toggleSelectedVideoBool('reverse')"
                >
                  ⇄ {{ isZh ? '视频倒放' : 'Reverse' }}
                </button>
                <button
                  type="button"
                  :class="['jy-btn jy-btn-xs', selectedVideo.mirror && 'is-active']"
                  :title="isZh ? '水平镜像翻转画面（专治左右跳轴）' : 'Horizontal mirror flip'"
                  @click="toggleSelectedVideoBool('mirror')"
                >
                  ⇋ {{ isZh ? '水平镜像' : 'Mirror' }}
                </button>
              </div>
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '片尾定格延长 (Freeze)' : 'Freeze Tail' }}</span>
                <span class="mono">+{{ (selectedVideo.freezeTailSec || 0).toFixed(1) }}s</span>
              </div>
              <input type="range" min="0" max="5.0" step="0.1" :value="selectedVideo.freezeTailSec || 0" @input="updateSelectedVideoField('freezeTailSec', Number(($event.target as HTMLInputElement).value))" />
              <div class="jy-preset-chips">
                <button v-for="fz in [0, 0.8, 1.5, 2.5]" :key="fz" type="button" :class="['jy-chip', Math.abs((selectedVideo.freezeTailSec || 0) - fz) < 0.05 && 'on']" @click="updateSelectedVideoField('freezeTailSec', fz)">
                  {{ fz === 0 ? (isZh ? '关闭' : 'Off') : `+${fz}s` }}
                </button>
              </div>
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '原声音量' : 'Clip Volume' }}</span>
                <span class="mono">{{ Math.round((selectedVideo.volume ?? 1) * 100) }}%</span>
              </div>
              <input type="range" min="0" max="1.5" step="0.05" :value="selectedVideo.volume ?? 1" @input="updateSelectedVideoField('volume', Number(($event.target as HTMLInputElement).value))" />
              <div class="jy-grid-2" style="margin-top:4px">
                <label class="jy-num-field">
                  <span>{{ isZh ? 'J-Cut 提前(s)' : 'J-Cut(s)' }}</span>
                  <input type="number" step="0.05" min="0" max="1.5" :value="selectedVideo.audioLeadInSec || 0" @change="updateSelectedVideoField('audioLeadInSec', Number(($event.target as HTMLInputElement).value))" />
                </label>
                <label class="jy-num-field">
                  <span>{{ isZh ? 'L-Cut 延后(s)' : 'L-Cut(s)' }}</span>
                  <input type="number" step="0.05" min="0" max="2.0" :value="selectedVideo.audioTailOutSec || 0" @change="updateSelectedVideoField('audioTailOutSec', Number(($event.target as HTMLInputElement).value))" />
                </label>
              </div>
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '入场转场 (11 种)' : 'Transition In' }}</span>
                <span v-if="selectedVideo.transitionIn !== 'cut'" class="mono">{{ (selectedVideo.transitionSec || 0.28).toFixed(2) }}s</span>
              </div>
              <select class="jy-input" :value="selectedVideo.transitionIn" @change="updateSelectedVideoTransition(($event.target as HTMLSelectElement).value)">
                <option value="cut">{{ isZh ? '硬切 (Hard Cut)' : 'Hard Cut' }}</option>
                <option value="fade_black">{{ isZh ? '淡黑呼吸 (Fade Black)' : 'Fade Black' }}</option>
                <option value="flash_white">{{ isZh ? '闪白冲击 (Flash White)' : 'Flash White' }}</option>
                <option value="blur_in">{{ isZh ? '模糊渐清 (Blur In)' : 'Blur In' }}</option>
                <option value="zoom_in">{{ isZh ? '推镜冲入 (Zoom In)' : 'Zoom In' }}</option>
                <option value="dissolve">{{ isZh ? '交叉叠化 (Cross Dissolve)' : 'Cross Dissolve' }}</option>
                <option value="wipe_left">{{ isZh ? '向左擦除 (Wipe Left)' : 'Wipe Left' }}</option>
                <option value="wipe_right">{{ isZh ? '向右擦除 (Wipe Right)' : 'Wipe Right' }}</option>
                <option value="slide_left">{{ isZh ? '左侧滑入 (Slide Left)' : 'Slide Left' }}</option>
                <option value="slide_right">{{ isZh ? '右侧滑入 (Slide Right)' : 'Slide Right' }}</option>
                <option value="circle_open">{{ isZh ? '圆形展开 (Circle Open)' : 'Circle Open' }}</option>
              </select>
              <input
                v-if="selectedVideo.transitionIn !== 'cut'"
                type="range"
                min="0.1"
                max="0.6"
                step="0.05"
                :value="selectedVideo.transitionSec || 0.28"
                @input="updateSelectedVideoField('transitionSec', Number(($event.target as HTMLInputElement).value))"
              />
            </div>

            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '画面动态微特效' : 'Video Effect' }}</span>
                <span v-if="selectedVideo.videoEffect && selectedVideo.videoEffect !== 'none'" class="mono">{{ (selectedVideo.effectIntensity ?? 1).toFixed(1) }}</span>
              </div>
              <select class="jy-input" :value="selectedVideo.videoEffect || 'none'" @change="updateSelectedVideoEffect(($event.target as HTMLSelectElement).value)">
                <option value="none">{{ isZh ? '无特效' : 'None' }}</option>
                <option value="shake">{{ isZh ? '撞击震动 (Shake)' : 'Shake' }}</option>
                <option value="pulse_zoom">{{ isZh ? '心跳脉冲 (Pulse Zoom)' : 'Pulse Zoom' }}</option>
                <option value="slow_push">{{ isZh ? '缓慢推近 (Slow Push)' : 'Slow Push' }}</option>
                <option value="vignette_dark">{{ isZh ? '悬疑暗角 (Vignette)' : 'Dark Vignette' }}</option>
              </select>
              <input
                v-if="selectedVideo.videoEffect && selectedVideo.videoEffect !== 'none'"
                type="range"
                min="0.2"
                max="1.5"
                step="0.1"
                :value="selectedVideo.effectIntensity ?? 1"
                @input="updateSelectedVideoField('effectIntensity', Number(($event.target as HTMLInputElement).value))"
              />
            </div>

            <!-- 关键帧运镜动画 -->
            <div class="jy-field jy-kf-box">
              <div class="jy-field-row">
                <span>{{ isZh ? '关键帧运镜 (Keyframes)' : 'Keyframes' }}</span>
                <button type="button" class="jy-btn jy-btn-xs is-kf-add" @click="addOrUpdateKeyframeAtPlayhead">
                  ◆ {{ isZh ? '指针打帧' : '+ Keyframe' }}
                </button>
              </div>
              <div class="jy-preset-chips">
                <button type="button" class="jy-chip" @click="applyKeyframePreset('push_in')">{{ isZh ? '特写推近' : 'Push In' }}</button>
                <button type="button" class="jy-chip" @click="applyKeyframePreset('pull_out')">{{ isZh ? '悬念拉远' : 'Pull Out' }}</button>
                <button type="button" class="jy-chip" @click="applyKeyframePreset('pan_lr')">{{ isZh ? '横摇扫视' : 'Pan L→R' }}</button>
                <button type="button" class="jy-chip" @click="applyKeyframePreset('snap_zoom')">{{ isZh ? '急推震惊' : 'Snap Zoom' }}</button>
                <button type="button" class="jy-chip" @click="applyKeyframePreset('fade_in')">{{ isZh ? '渐显入场' : 'Fade In' }}</button>
                <button v-if="selectedVideo.keyframes?.length" type="button" class="jy-chip is-danger" @click="clearClipKeyframes">{{ isZh ? '清空' : 'Clear' }}</button>
              </div>

              <div v-if="selectedVideo.keyframes?.length" class="jy-kf-list">
                <button
                  v-for="(kf, ki) in selectedVideo.keyframes"
                  :key="ki"
                  type="button"
                  :class="['jy-kf-pill mono', selectedKfIndex === ki && 'on']"
                  @click="selectKeyframeAt(ki)"
                >
                  ◆ {{ (kf.offset * (selectedVideo.timelineEndSec - selectedVideo.timelineStartSec)).toFixed(1) }}s
                  <span>{{ kf.scale.toFixed(2) }}x</span>
                </button>
              </div>

              <div v-if="activeSelectedKeyframe" class="jy-kf-editor">
                <div class="jy-field-row">
                  <span class="jy-dim">{{ isZh ? `编辑第 ${selectedKfIndex + 1} 关键帧` : `KF #${selectedKfIndex + 1}` }}</span>
                  <button type="button" class="jy-chip is-danger" @click="removeKeyframeAt(selectedKfIndex)">{{ isZh ? '删此帧' : 'Del' }}</button>
                </div>
                <div class="jy-kf-slider">
                  <span>{{ isZh ? '缩放' : 'Scale' }}</span>
                  <input type="range" min="1.0" max="2.4" step="0.02" :value="activeSelectedKeyframe.scale" @input="updateSelectedKeyframe('scale', Number(($event.target as HTMLInputElement).value))" />
                  <span class="mono">{{ activeSelectedKeyframe.scale.toFixed(2) }}x</span>
                </div>
                <div class="jy-kf-slider">
                  <span>{{ isZh ? '水平 X' : 'Pan X' }}</span>
                  <input type="range" min="-50" max="50" step="1" :value="activeSelectedKeyframe.x" @input="updateSelectedKeyframe('x', Number(($event.target as HTMLInputElement).value))" />
                  <span class="mono">{{ Math.round(activeSelectedKeyframe.x) }}%</span>
                </div>
                <div class="jy-kf-slider">
                  <span>{{ isZh ? '垂直 Y' : 'Pan Y' }}</span>
                  <input type="range" min="-50" max="50" step="1" :value="activeSelectedKeyframe.y" @input="updateSelectedKeyframe('y', Number(($event.target as HTMLInputElement).value))" />
                  <span class="mono">{{ Math.round(activeSelectedKeyframe.y) }}%</span>
                </div>
                <div class="jy-kf-slider">
                  <span>{{ isZh ? '不透明' : 'Alpha' }}</span>
                  <input type="range" min="0" max="1" step="0.05" :value="activeSelectedKeyframe.opacity ?? 1" @input="updateSelectedKeyframe('opacity', Number(($event.target as HTMLInputElement).value))" />
                  <span class="mono">{{ Math.round((activeSelectedKeyframe.opacity ?? 1) * 100) }}%</span>
                </div>
              </div>
            </div>

            <!-- 单镜调色与 AIGC 去频闪 -->
            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '画面调色与质感' : 'Color & Polish' }}</span>
                <button type="button" class="jy-chip" @click="resetSelectedVideoColor">{{ isZh ? '重置' : 'Reset' }}</button>
              </div>
              <div class="jy-kf-slider">
                <span>{{ isZh ? '亮度' : 'Bright' }}</span>
                <input type="range" min="-0.3" max="0.3" step="0.02" :value="selectedVideo.brightness ?? 0" @input="updateSelectedVideoField('brightness', Number(($event.target as HTMLInputElement).value))" />
                <span class="mono">{{ ((selectedVideo.brightness ?? 0) * 100).toFixed(0) }}</span>
              </div>
              <div class="jy-kf-slider">
                <span>{{ isZh ? '对比' : 'Contr' }}</span>
                <input type="range" min="0.6" max="1.5" step="0.02" :value="selectedVideo.contrast ?? 1" @input="updateSelectedVideoField('contrast', Number(($event.target as HTMLInputElement).value))" />
                <span class="mono">{{ (selectedVideo.contrast ?? 1).toFixed(2) }}</span>
              </div>
              <div class="jy-kf-slider">
                <span>{{ isZh ? '饱和' : 'Sat' }}</span>
                <input type="range" min="0" max="1.8" step="0.05" :value="selectedVideo.saturation ?? 1" @input="updateSelectedVideoField('saturation', Number(($event.target as HTMLInputElement).value))" />
                <span class="mono">{{ (selectedVideo.saturation ?? 1).toFixed(2) }}</span>
              </div>
              <div class="jy-kf-slider">
                <span>{{ isZh ? '色温' : 'Temp' }}</span>
                <input type="range" min="3500" max="9500" step="100" :value="selectedVideo.temperature ?? 6500" @input="updateSelectedVideoField('temperature', Number(($event.target as HTMLInputElement).value))" />
                <span class="mono">{{ Math.round(selectedVideo.temperature ?? 6500) }}K</span>
              </div>
              <label class="jy-check" style="margin-top:4px">
                <input type="checkbox" :checked="Boolean(selectedVideo.deflicker)" @change="toggleSelectedVideoBool('deflicker')" />
                <span>{{ isZh ? 'AIGC 帧间去频闪稳光 (Deflicker)' : 'Deflicker' }}</span>
              </label>
            </div>

            <div class="jy-field">
              <span>{{ isZh ? '片段操作' : 'Clip Actions' }}</span>
              <div class="jy-grid-2">
                <button type="button" class="jy-btn jy-btn-xs" @click="moveSelectedClip(-1)">← {{ isZh ? '前移' : 'Left' }}</button>
                <button type="button" class="jy-btn jy-btn-xs" @click="moveSelectedClip(1)">{{ isZh ? '后移' : 'Right' }} →</button>
                <button type="button" class="jy-btn jy-btn-xs" @click="splitAtPlayhead"><Scissors :size="11" /> {{ isZh ? '指针分割' : 'Split' }}</button>
                <button type="button" class="jy-btn jy-btn-xs jy-btn-danger" @click="deleteSelected"><Trash2 :size="11" /> {{ isZh ? '删除' : 'Delete' }}</button>
              </div>
            </div>
          </div>

          <!-- 选中字幕属性 -->
          <div v-else-if="selectedSubtitle" class="jy-insp">
            <div class="jy-insp-title">
              <span>{{ isZh ? '字幕块属性' : 'Subtitle' }}</span>
              <button type="button" class="jy-btn jy-btn-xs jy-btn-danger" @click="deleteSelected"><Trash2 :size="11" /></button>
            </div>
            <div class="jy-field">
              <span>{{ isZh ? '台词内容' : 'Text' }}</span>
              <textarea v-model="selectedSubtitle.text" rows="3" class="jy-textarea" @change="markDirty" />
            </div>
            <div class="jy-grid-2">
              <label class="jy-num-field">
                <span>{{ isZh ? '开始(s)' : 'Start' }}</span>
                <input type="number" step="0.05" min="0" :value="selectedSubtitle.startSec" @change="updateSubtitleTiming(selectedSubtitle, Number(($event.target as HTMLInputElement).value), selectedSubtitle.endSec)" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '结束(s)' : 'End' }}</span>
                <input type="number" step="0.05" min="0.2" :value="selectedSubtitle.endSec" @change="updateSubtitleTiming(selectedSubtitle, selectedSubtitle.startSec, Number(($event.target as HTMLInputElement).value))" />
              </label>
            </div>
            <div class="jy-field">
              <span>{{ isZh ? '全局字幕样式' : 'Subtitle Style' }}</span>
              <select v-if="timeline" v-model="timeline.subtitlePreset" class="jy-input" @change="markDirty">
                <option value="comic_cinema">{{ isZh ? '美漫/电影厚黑描边' : 'Comic / Cinema Outline' }}</option>
                <option value="drama_karaoke">{{ isZh ? '短剧逐词高光卡拉OK' : 'Short Drama Karaoke' }}</option>
                <option value="clean_minimal">{{ isZh ? '极简影视白字' : 'Clean Minimal' }}</option>
              </select>
              <label v-if="timeline" class="jy-check">
                <input type="checkbox" v-model="timeline.burnSubtitles" @change="markDirty" />
                <span>{{ isZh ? '导出时烧录硬字幕' : 'Burn Subtitles' }}</span>
              </label>
            </div>
          </div>

          <!-- 选中 BGM 属性 -->
          <div v-else-if="selectedBgm" class="jy-insp">
            <div class="jy-insp-title">
              <span>{{ isZh ? '配乐段属性' : 'BGM Segment' }}</span>
              <button type="button" class="jy-btn jy-btn-xs jy-btn-danger" @click="deleteSelected"><Trash2 :size="11" /></button>
            </div>
            <div class="jy-field">
              <span>{{ isZh ? '选择曲目' : 'Track' }}</span>
              <select class="jy-input" :value="selectedBgm.bgmId" @change="changeSelectedBgmTrack(Number(($event.target as HTMLSelectElement).value))">
                <option v-for="t in bgmTracks" :key="t.id" :value="t.id">{{ t.title }} ({{ t.mood }})</option>
              </select>
            </div>
            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '配乐音量' : 'Volume' }}</span>
                <span class="mono">{{ Math.round((selectedBgm.volume ?? 0.3) * 100) }}%</span>
              </div>
              <input type="range" min="0" max="1" step="0.02" v-model.number="selectedBgm.volume" @change="markDirty" />
            </div>
            <div class="jy-grid-2">
              <label class="jy-num-field">
                <span>{{ isZh ? '起点(s)' : 'Start' }}</span>
                <input type="number" step="0.2" min="0" v-model.number="selectedBgm.timelineStartSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '终点(s)' : 'End' }}</span>
                <input type="number" step="0.2" min="0.5" v-model.number="selectedBgm.timelineEndSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '淡入(s)' : 'Fade In' }}</span>
                <input type="number" step="0.2" min="0" max="5" v-model.number="selectedBgm.fadeInSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '淡出(s)' : 'Fade Out' }}</span>
                <input type="number" step="0.2" min="0" max="5" v-model.number="selectedBgm.fadeOutSec" @change="markDirty" />
              </label>
            </div>
            <label v-if="timeline" class="jy-check">
              <input type="checkbox" v-model="timeline.ducking.enabled" @change="markDirty" />
              <span>{{ isZh ? '人声自动闪避 (Ducking)' : 'Voice Ducking' }}</span>
            </label>
          </div>

          <!-- 选中 SFX 音效属性 -->
          <div v-else-if="selectedSfx" class="jy-insp">
            <div class="jy-insp-title">
              <span>{{ isZh ? '音效段属性' : 'SFX Clip' }}</span>
              <button type="button" class="jy-btn jy-btn-xs jy-btn-danger" @click="deleteSelected"><Trash2 :size="11" /></button>
            </div>
            <div class="jy-field">
              <span>{{ isZh ? '选择音效' : 'Sound Effect' }}</span>
              <select class="jy-input" :value="selectedSfx.sfxId" @change="changeSelectedSfxTrack(Number(($event.target as HTMLSelectElement).value))">
                <option v-for="t in sfxTracks" :key="t.id" :value="t.id">{{ t.title }}</option>
              </select>
            </div>
            <div class="jy-field">
              <div class="jy-field-row">
                <span>{{ isZh ? '音效音量' : 'Volume' }}</span>
                <span class="mono">{{ Math.round((selectedSfx.volume ?? 0.38) * 100) }}%</span>
              </div>
              <input type="range" min="0" max="1.2" step="0.02" v-model.number="selectedSfx.volume" @change="markDirty" />
            </div>
            <div class="jy-grid-2">
              <label class="jy-num-field">
                <span>{{ isZh ? '起点(s)' : 'Start' }}</span>
                <input type="number" step="0.1" min="0" v-model.number="selectedSfx.timelineStartSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '终点(s)' : 'End' }}</span>
                <input type="number" step="0.1" min="0.2" v-model.number="selectedSfx.timelineEndSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '淡入(s)' : 'Fade In' }}</span>
                <input type="number" step="0.05" min="0" max="2" v-model.number="selectedSfx.fadeInSec" @change="markDirty" />
              </label>
              <label class="jy-num-field">
                <span>{{ isZh ? '淡出(s)' : 'Fade Out' }}</span>
                <input type="number" step="0.05" min="0" max="2" v-model.number="selectedSfx.fadeOutSec" @change="markDirty" />
              </label>
            </div>
          </div>

          <!-- 默认全局面板 -->
          <div v-else class="jy-insp">
            <div class="jy-insp-title"><span>{{ isZh ? '全局精剪参数' : 'Global Settings' }}</span></div>
            <template v-if="timeline">
              <div class="jy-field">
                <span>{{ isZh ? '字幕样式预设' : 'Subtitle Style' }}</span>
                <select v-model="timeline.subtitlePreset" class="jy-input" @change="markDirty">
                  <option value="comic_cinema">{{ isZh ? '美漫/电影厚黑描边' : 'Comic / Cinema Outline' }}</option>
                  <option value="drama_karaoke">{{ isZh ? '短剧逐词高光卡拉OK' : 'Short Drama Karaoke' }}</option>
                  <option value="clean_minimal">{{ isZh ? '极简影视白字' : 'Clean Minimal' }}</option>
                </select>
                <label class="jy-check">
                  <input type="checkbox" v-model="timeline.burnSubtitles" @change="markDirty" />
                  <span>{{ isZh ? '导出时烧录硬字幕' : 'Burn Subtitles' }}</span>
                </label>
              </div>
              <div class="jy-field">
                <label class="jy-check">
                  <input type="checkbox" v-model="timeline.ducking.enabled" @change="markDirty" />
                  <span>{{ isZh ? '开启人声侧链闪避 (Ducking)' : 'Enable Voice Ducking' }}</span>
                </label>
                <label class="jy-check">
                  <input type="checkbox" :checked="timeline.loudnorm !== false" @change="timeline.loudnorm = ($event.target as HTMLInputElement).checked; markDirty()" />
                  <span>{{ isZh ? '成片响度标准化 (-16 LUFS 防忽大忽小)' : 'Loudness Normalize (-16 LUFS)' }}</span>
                </label>
              </div>
              <div class="jy-field">
                <div class="jy-field-row">
                  <span>{{ isZh ? '全局清晰度微锐化 (Unsharp)' : 'Global Sharpen' }}</span>
                  <span class="mono">{{ (timeline.sharpen || 0).toFixed(1) }}</span>
                </div>
                <div class="jy-preset-chips">
                  <button v-for="sh in [{ v: 0, l: '关闭' }, { v: 0.5, l: '适中' }, { v: 0.9, l: '清晰' }]" :key="sh.v" type="button" :class="['jy-chip', Math.abs((timeline.sharpen || 0) - sh.v) < 0.05 && 'on']" @click="timeline.sharpen = sh.v; markDirty()">
                    {{ sh.l }}
                  </button>
                </div>
                <p class="jy-dim jy-hint-sm">
                  {{ isZh
                    ? '点击下方时间轴任意视频、字幕或配乐块即可精调属性；支持拖拽红针预监、拖边缘裁切、按 B 分割、指针一键打关键帧、视频倒放、水平镜像救跳轴与 11 种转场。'
                    : 'Click any track item to inspect. Drag playhead to scrub, drag edges to trim, press B to split, add keyframes, reverse or mirror.' }}
                </p>
              </div>
            </template>
          </div>
        </aside>
      </div>

      <!-- ==================== 下半区：多轨交互时间轴 ==================== -->
      <section class="jy-timeline-deck">
        <div class="jy-tl-tools">
          <div class="jy-tl-tools-left">
            <button type="button" class="jy-btn jy-btn-xs" :disabled="!timeline" :title="isZh ? '在播放指针处分割视频片段 (B)' : 'Split at Playhead (B)'" @click="splitAtPlayhead">
              <Scissors :size="12" /> {{ isZh ? '分割 (B)' : 'Split' }}
            </button>
            <button type="button" class="jy-btn jy-btn-xs" :disabled="!selectedId" :title="isZh ? '删除选中项 (Delete)' : 'Delete'" @click="deleteSelected">
              <Trash2 :size="12" /> {{ isZh ? '删除' : 'Delete' }}
            </button>
            <button type="button" :class="['jy-btn jy-btn-xs', snapEnabled && 'is-active']" @click="snapEnabled = !snapEnabled">
              <Magnet :size="12" /> {{ isZh ? '磁吸' : 'Snap' }}
            </button>
            <button type="button" class="jy-btn jy-btn-xs" :disabled="!timeline" @click="addSubtitleAtPlayhead">
              <Plus :size="11" /> {{ isZh ? '加字幕' : '+ Sub' }}
            </button>
          </div>

          <div class="jy-tl-tools-right">
            <button type="button" class="jy-btn jy-btn-xs" @click="fitTimelineToWidth">
              {{ isZh ? '适应窗口' : 'Fit' }}
            </button>
            <ZoomOut :size="12" class="jy-dim" />
            <input type="range" min="6" max="56" step="2" v-model.number="pxPerSec" class="jy-zoom-range" />
            <ZoomIn :size="12" class="jy-dim" />
          </div>
        </div>

        <div ref="timelineScrollEl" class="jy-tl-scroll" @wheel="onTimelineWheel">
          <div v-if="timeline" class="jy-tl-canvas" :style="{ width: `${canvasWidthPx + TRACK_LABEL_W}px` }">
            <!-- 时间标尺（点击/拖动直接跟帧 Scrubbing） -->
            <div class="jy-ruler-row">
              <div class="jy-lane-head jy-ruler-corner mono">TC</div>
              <div class="jy-ruler-track" @pointerdown="startPlayheadScrub">
                <div
                  v-for="tick in rulerTicks"
                  :key="tick"
                  class="jy-ruler-tick mono"
                  :style="{ left: `${tick * pxPerSec}px` }"
                >
                  <span>{{ formatTimecode(tick, false) }}</span>
                </div>
              </div>
            </div>

            <!-- 贯通全轨的红色可拖拽播放指针（Playhead） -->
            <div
              class="jy-playhead"
              :style="{ left: `${TRACK_LABEL_W + playheadSec * pxPerSec}px` }"
              @pointerdown.stop="startPlayheadScrub"
            >
              <div class="jy-playhead-cap" />
              <div class="jy-playhead-line" />
            </div>

            <!-- Track 1: V1 视频主轨（缩略图 + 真实 Web Audio 波形 + 左右拖拽裁切把手） -->
            <div class="jy-lane-row jy-lane-v1">
              <div class="jy-lane-head">
                <Film :size="12" />
                <span>V1</span>
              </div>
              <div class="jy-lane-track" @pointerdown="onTrackBgPointerDown">
                <div
                  v-for="clip in timeline.videoClips"
                  :key="clip.id"
                  :class="['jy-block jy-block-v1', { active: selectedKind === 'video' && selectedId === clip.id, 'is-bad': clip.qaVerdict === 'bad_take' }]"
                  :style="blockStyle(clip.timelineStartSec, clip.timelineEndSec)"
                  @pointerdown.stop="onVideoBlockClick($event, clip)"
                >
                  <!-- 缩略图铺底 -->
                  <div
                    v-if="posterOf(mediaUrl(clip.videoUrl))"
                    class="jy-v1-thumb-bg"
                    :style="{ backgroundImage: `url(${posterOf(mediaUrl(clip.videoUrl))})` }"
                  />
                  <!-- 真实 Web Audio 波形层 -->
                  <canvas
                    class="jy-v1-wave"
                    :ref="(el) => setWaveCanvasRef(clip.id, el as HTMLCanvasElement | null)"
                  />
                  <!-- 顶部信息标签 -->
                  <div class="jy-v1-meta">
                    <strong>#{{ String(clip.storyboardNumber).padStart(2, '0') }}</strong>
                    <span class="mono">{{ (clip.timelineEndSec - clip.timelineStartSec).toFixed(1) }}s</span>
                    <span v-if="clip.speed !== 1" class="jy-tag-mini">{{ clip.speed }}x</span>
                    <span v-if="clip.reverse" class="jy-tag-mini is-warn">⇄</span>
                    <span v-if="clip.mirror" class="jy-tag-mini">⇋</span>
                    <span v-if="clip.freezeTailSec > 0.05" class="jy-tag-mini">❄</span>
                    <span v-if="clip.transitionIn && clip.transitionIn !== 'cut'" class="jy-tag-mini">◐</span>
                    <span v-if="clip.keyframes?.length" class="jy-tag-mini is-kf">◆{{ clip.keyframes.length }}</span>
                  </div>
                  <!-- 关键帧菱形节点标记 -->
                  <button
                    v-for="(kf, ki) in (clip.keyframes || [])"
                    :key="`kf-${clip.id}-${ki}`"
                    type="button"
                    class="jy-v1-kf-dot"
                    :style="{ left: `${Math.max(4, Math.min(96, kf.offset * 100))}%` }"
                    :title="`关键帧 #${ki + 1} (${kf.scale.toFixed(2)}x)`"
                    @pointerdown.stop="jumpToClipKeyframe(clip, ki)"
                  />
                  <!-- 左右拖拽裁切把手 -->
                  <div
                    class="jy-trim-handle is-left"
                    :title="isZh ? '拖动调整入点' : 'Drag to trim in'"
                    @pointerdown.stop="startVideoTrim($event, clip, 'in')"
                  />
                  <div
                    class="jy-trim-handle is-right"
                    :title="isZh ? '拖动调整出点' : 'Drag to trim out'"
                    @pointerdown.stop="startVideoTrim($event, clip, 'out')"
                  />
                </div>
              </div>
            </div>

            <!-- Track 2: SUB 台词字幕轨（拖拽平移 + 边缘缩放 + 双击编辑） -->
            <div class="jy-lane-row jy-lane-sub">
              <div class="jy-lane-head">
                <Type :size="12" />
                <span>SUB</span>
              </div>
              <div class="jy-lane-track" @pointerdown="onTrackBgPointerDown">
                <div
                  v-for="sub in timeline.subtitles"
                  :key="sub.id"
                  :class="['jy-block jy-block-sub', { active: selectedKind === 'subtitle' && selectedId === sub.id }]"
                  :style="blockStyle(sub.startSec, sub.endSec)"
                  @pointerdown.stop="startSubtitleDrag($event, sub, 'move')"
                  @dblclick.stop="startInlineSubEdit(sub)"
                >
                  <span class="truncate">{{ sub.text }}</span>
                  <div class="jy-trim-handle is-left" @pointerdown.stop="startSubtitleDrag($event, sub, 'start')" />
                  <div class="jy-trim-handle is-right" @pointerdown.stop="startSubtitleDrag($event, sub, 'end')" />
                </div>
              </div>
            </div>

            <!-- Track 3: BGM 情绪配乐轨（拖拽平移 + 边缘缩放 + 淡入淡出视觉斜坡） -->
            <div class="jy-lane-row jy-lane-bgm">
              <div class="jy-lane-head">
                <Music :size="12" />
                <span>BGM</span>
              </div>
              <div class="jy-lane-track" @pointerdown="onTrackBgPointerDown">
                <div
                  v-for="bgm in timeline.bgmClips"
                  :key="bgm.id"
                  :class="['jy-block jy-block-bgm', { active: selectedKind === 'bgm' && selectedId === bgm.id }]"
                  :style="blockStyle(bgm.timelineStartSec, bgm.timelineEndSec)"
                  @pointerdown.stop="startBgmDrag($event, bgm, 'move')"
                >
                  <Music :size="10" />
                  <span class="truncate">{{ bgm.title }}</span>
                  <span class="jy-bgm-vol mono">{{ Math.round((bgm.volume ?? 0.3) * 100) }}%</span>
                  <div class="jy-trim-handle is-left" @pointerdown.stop="startBgmDrag($event, bgm, 'start')" />
                  <div class="jy-trim-handle is-right" @pointerdown.stop="startBgmDrag($event, bgm, 'end')" />
                </div>
              </div>
            </div>

            <!-- Track 4: SFX 拟音与转场音效轨（拖拽平移 + 边缘缩放 + 实时预览） -->
            <div class="jy-lane-row jy-lane-sfx">
              <div class="jy-lane-head">
                <Zap :size="12" />
                <span>SFX</span>
              </div>
              <div class="jy-lane-track" @pointerdown="onTrackBgPointerDown">
                <div
                  v-for="sfx in (timeline.sfxClips || [])"
                  :key="sfx.id"
                  :class="['jy-block jy-block-sfx', { active: selectedKind === 'sfx' && selectedId === sfx.id }]"
                  :style="blockStyle(sfx.timelineStartSec, sfx.timelineEndSec)"
                  @pointerdown.stop="startSfxDrag($event, sfx, 'move')"
                >
                  <Zap :size="10" />
                  <span class="truncate">{{ sfx.title }}</span>
                  <span class="jy-bgm-vol mono">{{ Math.round((sfx.volume ?? 0.38) * 100) }}%</span>
                  <div class="jy-trim-handle is-left" @pointerdown.stop="startSfxDrag($event, sfx, 'start')" />
                  <div class="jy-trim-handle is-right" @pointerdown.stop="startSfxDrag($event, sfx, 'end')" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ArrowLeft, ChevronLeft, ChevronRight, Clapperboard, Download, Film,
  Loader2, Magnet, Maximize2, Minimize2, Music, Pause, Play, Plus,
  Redo2, Save, Scissors, SkipBack, SkipForward, Sparkles, Trash2,
  Type, Undo2, Upload, Volume2, VolumeX, Wand2, Zap, ZoomIn, ZoomOut,
} from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { timelineAPI } from '~/composables/useApi'
import { posterOf } from '~/composables/useMedia'
import { toastError } from '~/composables/useToast'
import { drawClipWaveform, getCachedWaveformPeaks, loadWaveformPeaks } from '~/composables/useAudioWaveform'
import { useDesktopChromeTone } from '~/composables/useDesktopBridge'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'
import { formatShortcut, isImeComposing, isMacPlatform } from '~/utils/shortcut'

const TRACK_LABEL_W = 54

const props = defineProps<{
  open: boolean
  episodeId: number
  dramaStyle?: string
  aspectRatio?: string
  sbs: any[]
  exportMerges: any[]
  initialTimeline: any
  initialBgmTracks: any[]
  initialSfxTracks?: any[]
  running?: boolean
  runningType?: string | null
  agentStepLabel?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'updated', timeline: any): void
  (e: 'autoEdit'): void
  (e: 'rendered'): void
}>()

const { locale } = useI18n()
const isZh = computed(() => String(locale.value || 'zh').startsWith('zh'))
const isEditorRunning = computed(() => Boolean(props.running && props.runningType === 'video_editor'))
const undoTooltip = computed(() => `${isZh.value ? '撤销' : 'Undo'} (${formatShortcut('mod+z')})`)
const redoTooltip = computed(() => {
  const primary = formatShortcut('mod+shift+z')
  const extra = isMacPlatform() ? '' : ' / Ctrl+Y'
  return `${isZh.value ? '重做' : 'Redo'} (${primary}${extra})`
})

useDesktopChromeTone(
  computed(() => Boolean(props.open)),
  { tone: 'dark', color: '#141720' },
)

useDismissibleLayer({
  open: () => Boolean(props.open),
  priority: LAYER_PRIORITY.NLE,
  onDismiss: () => {
    if (!document.fullscreenElement) requestClose()
  },
})

const studioRootEl = ref<HTMLElement | null>(null)
const monitorStageWrapEl = ref<HTMLElement | null>(null)
const timelineScrollEl = ref<HTMLElement | null>(null)
const videoAEl = ref<HTMLVideoElement | null>(null)
const videoBEl = ref<HTMLVideoElement | null>(null)
const bgmAudioEl = ref<HTMLAudioElement | null>(null)
const sfxAudioEl = ref<HTMLAudioElement | null>(null)
const previewTrackAudioEl = ref<HTMLAudioElement | null>(null)
const previewSfxAudioEl = ref<HTMLAudioElement | null>(null)
const bgmUploadInput = ref<HTMLInputElement | null>(null)
const sfxUploadInput = ref<HTMLInputElement | null>(null)
const inlineSubInputEl = ref<HTMLInputElement | null>(null)

const timeline = ref<any>(null)
const bgmTracks = ref<any[]>([])
const sfxTracks = ref<any[]>([])
const leftTab = ref<'shots' | 'bgm' | 'sfx' | 'subs' | 'exports'>('shots')
const dirty = ref(false)
const analyzing = ref(false)
const saving = ref(false)
const rendering = ref(false)
const generatingBgm = ref(false)
const busy = computed(() => analyzing.value || saving.value || rendering.value || generatingBgm.value)

const newBgmMood = ref('dark_suspense')
const newBgmPrompt = ref('')
const previewingBgmId = ref<number | null>(null)
const sfxFilterCat = ref('all')
const sfxSearchKw = ref('')
const previewingSfxId = ref<number | null>(null)

const filteredSfxTracks = computed(() => {
  const kw = sfxSearchKw.value.trim().toLowerCase()
  return sfxTracks.value.filter((s) => {
    if (sfxFilterCat.value !== 'all' && s.category !== sfxFilterCat.value) return false
    if (!kw) return true
    return `${s.title || ''} ${s.tags || ''} ${s.category || ''}`.toLowerCase().includes(kw)
  })
})

// 撤销/重做栈（40 步）
const undoStack = ref<string[]>([])
const redoStack = ref<string[]>([])
const canUndo = computed(() => undoStack.value.length > 0)
const canRedo = computed(() => redoStack.value.length > 0)

// 选中状态
const selectedKind = ref<'video' | 'subtitle' | 'bgm' | 'sfx' | null>(null)
const selectedId = ref<string | null>(null)
const selectedKfIndex = ref<number>(0)

// 播放与时间轴状态
const playheadSec = ref(0)
const isPlaying = ref(false)
const muted = ref(false)
const pxPerSec = ref(16)
const snapEnabled = ref(true)
const activeSlot = ref<'A' | 'B'>('A')
const isStudioFullscreen = ref(false)
const isMonitorFullscreen = ref(false)

// 画面双击直接编辑字幕
const inlineEditingSubId = ref<string | null>(null)
const inlineSubDraft = ref('')

// 波形 Canvas 引用表
const waveCanvases = new Map<string, HTMLCanvasElement>()
function setWaveCanvasRef(id: string, el: HTMLCanvasElement | null) {
  if (el) {
    waveCanvases.set(id, el)
    const clip = timeline.value?.videoClips?.find((c: any) => c.id === id)
    if (clip) renderWaveForClip(clip)
  } else {
    waveCanvases.delete(id)
  }
}

function mediaUrl(raw?: string | null): string {
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) return raw
  return `/${raw}`
}

function sbVideoUrl(sb: any): string {
  return sb?.video_url || sb?.videoUrl || sb?.composed_video_url || sb?.composedVideoUrl || ''
}

const readyStoryboards = computed(() => (props.sbs || []).filter(sb => Boolean(sbVideoUrl(sb))))

const isPortraitRatio = computed(() => (props.aspectRatio || '9:16') === '9:16')
const monitorCssRatio = computed(() => (isPortraitRatio.value ? '9 / 16' : '16 / 9'))

const totalDur = computed(() => Math.max(0.5, Number(timeline.value?.totalDurationSec) || 0))
const savedPct = computed(() => {
  const raw = Number(timeline.value?.rawDurationSec) || 0
  const cut = Number(timeline.value?.totalDurationSec) || 0
  if (raw <= 0 || cut >= raw) return 0
  return Math.round(((raw - cut) / raw) * 100)
})

const canvasWidthPx = computed(() => Math.max(760, Math.ceil((totalDur.value + 5) * pxPerSec.value)))

const rulerTicks = computed(() => {
  const dur = Math.max(15, Math.ceil(totalDur.value + 2))
  const step = pxPerSec.value >= 36 ? 1 : pxPerSec.value >= 22 ? 2 : pxPerSec.value >= 12 ? 5 : 10
  const out: number[] = []
  for (let t = 0; t <= dur; t += step) out.push(t)
  return out
})

const selectedVideo = computed(() =>
  selectedKind.value === 'video' ? (timeline.value?.videoClips || []).find((c: any) => c.id === selectedId.value) : null,
)
const activeSelectedKeyframe = computed(() => {
  const kfs = selectedVideo.value?.keyframes
  if (!Array.isArray(kfs) || !kfs.length) return null
  const idx = Math.max(0, Math.min(kfs.length - 1, selectedKfIndex.value))
  return kfs[idx] || null
})
const selectedSubtitle = computed(() =>
  selectedKind.value === 'subtitle' ? (timeline.value?.subtitles || []).find((s: any) => s.id === selectedId.value) : null,
)
const selectedBgm = computed(() =>
  selectedKind.value === 'bgm' ? (timeline.value?.bgmClips || []).find((b: any) => b.id === selectedId.value) : null,
)
const selectedSfx = computed(() =>
  selectedKind.value === 'sfx' ? (timeline.value?.sfxClips || []).find((s: any) => s.id === selectedId.value) : null,
)

// 当前播放指针命中的视频片段、字幕与配乐
const activeClipInfo = computed(() => getClipInfoAt(playheadSec.value))

const activeSubtitle = computed(() => {
  const t = playheadSec.value
  return (timeline.value?.subtitles || []).find((s: any) => t >= s.startSec && t <= s.endSec) || null
})

const activeSubtitleChars = computed(() => (activeSubtitle.value ? Array.from(String(activeSubtitle.value.text || '')) : []))
const activeKaraokeCharIndex = computed(() => {
  const sub = activeSubtitle.value
  if (!sub) return 0
  const frac = Math.max(0, Math.min(1, (playheadSec.value - sub.startSec) / Math.max(0.1, sub.endSec - sub.startSec)))
  return Math.ceil(frac * activeSubtitleChars.value.length)
})

const activeBgmClip = computed(() => {
  const t = playheadSec.value
  return (timeline.value?.bgmClips || []).find((b: any) => t >= b.timelineStartSec && t <= b.timelineEndSec) || null
})

const activeSfxClip = computed(() => {
  const t = playheadSec.value
  return (timeline.value?.sfxClips || []).find((s: any) => t >= s.timelineStartSec && t <= s.timelineEndSec) || null
})

const isLiveDucking = computed(() => Boolean(timeline.value?.ducking?.enabled && activeBgmClip.value && activeSubtitle.value))

function interpolateClipKeyframes(keyframes: any[] | undefined, progress: number) {
  if (!Array.isArray(keyframes) || !keyframes.length) {
    return { scale: 1, x: 0, y: 0, opacity: 1 }
  }
  const p = Math.max(0, Math.min(1, progress))
  const sorted = [...keyframes].sort((a, b) => (a.offset || 0) - (b.offset || 0))
  if (p <= sorted[0].offset) {
    return { scale: sorted[0].scale ?? 1, x: sorted[0].x ?? 0, y: sorted[0].y ?? 0, opacity: sorted[0].opacity ?? 1 }
  }
  const last = sorted[sorted.length - 1]
  if (p >= last.offset) {
    return { scale: last.scale ?? 1, x: last.x ?? 0, y: last.y ?? 0, opacity: last.opacity ?? 1 }
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (p >= a.offset && p <= b.offset) {
      const t = (p - a.offset) / Math.max(0.0001, b.offset - a.offset)
      return {
        scale: (a.scale ?? 1) + ((b.scale ?? 1) - (a.scale ?? 1)) * t,
        x: (a.x ?? 0) + ((b.x ?? 0) - (a.x ?? 0)) * t,
        y: (a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * t,
        opacity: (a.opacity ?? 1) + ((b.opacity ?? 1) - (a.opacity ?? 1)) * t,
      }
    }
  }
  return { scale: 1, x: 0, y: 0, opacity: 1 }
}

const fadeBlackOpacity = computed(() => {
  const info = activeClipInfo.value
  if (!info || !timeline.value) return 0
  const { clip, index } = info
  const localT = playheadSec.value - clip.timelineStartSec
  const clipDur = Math.max(0.1, clip.timelineEndSec - clip.timelineStartSec)
  if (clip.transitionIn === 'fade_black' && clip.transitionSec > 0.05 && localT < clip.transitionSec) {
    return Math.max(0, Math.min(1, 1 - localT / clip.transitionSec))
  }
  if (index === timeline.value.videoClips.length - 1 && clipDur > 1.2 && clipDur - localT < 0.35) {
    return Math.max(0, Math.min(1, 1 - (clipDur - localT) / 0.35))
  }
  return 0
})

const flashWhiteOpacity = computed(() => {
  const info = activeClipInfo.value
  if (!info) return 0
  const { clip } = info
  const localT = playheadSec.value - clip.timelineStartSec
  if (clip.transitionIn === 'flash_white' && clip.transitionSec > 0.05 && localT < clip.transitionSec) {
    return Math.max(0, Math.min(1, 1 - localT / clip.transitionSec))
  }
  return 0
})

const vignetteOpacity = computed(() => {
  const clip = activeClipInfo.value?.clip
  if (!clip || clip.videoEffect !== 'vignette_dark') return 0
  return Math.max(0.2, Math.min(1, 0.55 * (clip.effectIntensity ?? 1)))
})

const activeVideoVisualStyle = computed(() => {
  const info = activeClipInfo.value
  if (!info) return {}
  const { clip } = info
  const clipDur = Math.max(0.1, clip.timelineEndSec - clip.timelineStartSec)
  const localT = Math.max(0, Math.min(clipDur, playheadSec.value - clip.timelineStartSec))
  const progress = localT / clipDur

  const kf = interpolateClipKeyframes(clip.keyframes, progress)
  let scale = kf.scale
  let txPct = kf.scale > 1.001 ? ((kf.scale - 1) / (2 * kf.scale)) * kf.x * 2 : 0
  let tyPct = kf.scale > 1.001 ? ((kf.scale - 1) / (2 * kf.scale)) * kf.y * 2 : 0
  let opacity = kf.opacity

  // 实时预览入场缩放/模糊/微特效
  const intensity = clip.effectIntensity ?? 1
  if (!clip.keyframes?.length) {
    if (clip.transitionIn === 'zoom_in' && clip.transitionSec > 0.05 && localT < clip.transitionSec) {
      scale *= 1.18 - 0.18 * (localT / clip.transitionSec)
    }
    if (clip.videoEffect === 'slow_push') {
      scale *= 1 + 0.08 * intensity * progress
    } else if (clip.videoEffect === 'pulse_zoom') {
      scale *= 1 + 0.045 * intensity * Math.abs(Math.sin(localT * 5.4))
    }
  }
  if (clip.videoEffect === 'shake') {
    scale *= 1.05
    txPct += 1.4 * intensity * Math.sin(localT * 36)
    tyPct += 1.4 * intensity * Math.cos(localT * 29)
  }

  const transforms: string[] = []
  if (clip.mirror) transforms.push('scaleX(-1)')
  if (Math.abs(scale - 1) > 0.002 || Math.abs(txPct) > 0.05 || Math.abs(tyPct) > 0.05) {
    transforms.push(`scale(${scale.toFixed(4)}) translate(${txPct.toFixed(2)}%, ${tyPct.toFixed(2)}%)`)
  }

  const filters: string[] = []
  const bright = clip.brightness ?? 0
  const cont = clip.contrast ?? 1
  const sat = clip.saturation ?? 1
  if (Math.abs(bright) >= 0.005) filters.push(`brightness(${(1 + bright).toFixed(2)})`)
  if (Math.abs(cont - 1) >= 0.005) filters.push(`contrast(${cont.toFixed(2)})`)
  if (Math.abs(sat - 1) >= 0.005) filters.push(`saturate(${sat.toFixed(2)})`)
  const tempK = clip.temperature ?? 6500
  if (tempK < 6400) {
    const warm = Math.min(0.45, ((6500 - tempK) / 3000) * 0.45)
    filters.push(`sepia(${warm.toFixed(2)})`)
  } else if (tempK > 6600) {
    const coolDeg = Math.min(24, ((tempK - 6500) / 3000) * 24)
    filters.push(`hue-rotate(${coolDeg.toFixed(1)}deg)`)
  }
  if (clip.transitionIn === 'blur_in' && clip.transitionSec > 0.05 && localT < clip.transitionSec) {
    const blurPx = (1 - localT / clip.transitionSec) * 8
    filters.push(`blur(${blurPx.toFixed(1)}px)`)
  }
  if (clip.transitionIn === 'dissolve' && clip.transitionSec > 0.05 && localT < clip.transitionSec) {
    opacity *= Math.max(0.15, localT / clip.transitionSec)
  }

  return {
    ...(transforms.length ? { transform: transforms.join(' ') } : {}),
    ...(filters.length ? { filter: filters.join(' ') } : {}),
    ...(opacity < 0.995 ? { opacity: opacity.toFixed(3) } : {}),
  }
})

function getClipInfoAt(t: number): { clip: any; index: number; sourceTime: number; isFrozenTail: boolean } | null {
  const clips = timeline.value?.videoClips || []
  if (!clips.length) return null
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i]
    if (t >= c.timelineStartSec - 0.001 && (t < c.timelineEndSec || i === clips.length - 1)) {
      const clampedLocal = Math.max(0, Math.min(c.timelineEndSec - c.timelineStartSec, t - c.timelineStartSec))
      const speed = c.speed || 1
      const playDur = Math.max(0.1, (c.outSec - c.inSec) / speed)
      const isFrozenTail = clampedLocal > playDur + 0.005
      const playLocal = Math.min(clampedLocal, playDur)
      const sourceTime = c.reverse
        ? Math.max(c.inSec, c.outSec - playLocal * speed)
        : Math.min(c.outSec, c.inSec + playLocal * speed)
      return { clip: c, index: i, sourceTime, isFrozenTail }
    }
  }
  const last = clips[clips.length - 1]
  return { clip: last, index: clips.length - 1, sourceTime: last.reverse ? last.inSec : last.outSec, isFrozenTail: false }
}

function formatTimecode(sec: number, withMs = false): string {
  const s = Math.max(0, Number(sec) || 0)
  const mm = Math.floor(s / 60)
  const ss = Math.floor(s % 60)
  if (!withMs) return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
  const cs = Math.floor((s % 1) * 100)
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

function blockStyle(startSec: number, endSec: number) {
  const left = Math.max(0, (Number(startSec) || 0) * pxPerSec.value)
  const width = Math.max(14, ((Number(endSec) || 0) - (Number(startSec) || 0)) * pxPerSec.value - 1.5)
  return { left: `${left}px`, width: `${width}px` }
}

// ==================== 本地主时钟重算 & 撤销栈 ====================
function pushHistory() {
  if (!timeline.value) return
  undoStack.value.push(JSON.stringify(timeline.value))
  if (undoStack.value.length > 40) undoStack.value.shift()
  redoStack.value = []
}

function undo() {
  if (!undoStack.value.length) return
  if (timeline.value) redoStack.value.push(JSON.stringify(timeline.value))
  timeline.value = JSON.parse(undoStack.value.pop()!)
  dirty.value = true
  redrawAllWaveforms()
  syncMonitorFrame(playheadSec.value)
}

function redo() {
  if (!redoStack.value.length) return
  if (timeline.value) undoStack.value.push(JSON.stringify(timeline.value))
  timeline.value = JSON.parse(redoStack.value.pop()!)
  dirty.value = true
  redrawAllWaveforms()
  syncMonitorFrame(playheadSec.value)
}

function markDirty() {
  dirty.value = true
}

function recomputeLocalClock() {
  if (!timeline.value) return
  let cursor = 0
  let rawTotal = 0
  const seen = new Set<string>()
  const clipsBySb = new Map<number, any[]>()

  for (const c of timeline.value.videoClips || []) {
    const srcDur = Math.max(0.5, Number(c.sourceDurationSec) || 5)
    const key = c.storyboardId ? `sb:${c.storyboardId}` : `url:${c.videoUrl}`
    if (!seen.has(key)) { seen.add(key); rawTotal += srcDur }
    c.inSec = Math.round(Math.max(0, Math.min(Number(c.inSec) || 0, srcDur - 0.3)) * 1000) / 1000
    c.outSec = Math.round(Math.max(c.inSec + 0.3, Math.min(Number(c.outSec) || srcDur, srcDur)) * 1000) / 1000
    c.speed = Math.round(Math.max(0.5, Math.min(2.0, Number(c.speed) || 1)) * 1000) / 1000
    const freezeTail = Math.round(Math.max(0, Math.min(5.0, Number(c.freezeTailSec) || 0)) * 1000) / 1000
    c.freezeTailSec = freezeTail > 0 ? freezeTail : undefined
    const effDur = (c.outSec - c.inSec) / c.speed + freezeTail
    c.timelineStartSec = Math.round(cursor * 1000) / 1000
    c.timelineEndSec = Math.round((cursor + effDur) * 1000) / 1000
    cursor = c.timelineEndSec
    const list = clipsBySb.get(c.storyboardId) || []
    list.push(c)
    clipsBySb.set(c.storyboardId, list)
  }

  timeline.value.rawDurationSec = Math.round(rawTotal * 1000) / 1000
  timeline.value.totalDurationSec = Math.round(cursor * 1000) / 1000

  // 重算未手工脱离的关联字幕位置
  const nextSubs: any[] = []
  for (const s of timeline.value.subtitles || []) {
    if (!s.detached && s.storyboardId && typeof s.clipSourceStartSec === 'number' && typeof s.clipSourceEndSec === 'number') {
      const list = clipsBySb.get(s.storyboardId) || []
      for (const c of list) {
        const oStart = Math.max(s.clipSourceStartSec, c.inSec)
        const oEnd = Math.min(s.clipSourceEndSec, c.outSec)
        if (oEnd - oStart < 0.12) continue
        nextSubs.push({
          ...s,
          startSec: Math.round((c.timelineStartSec + (oStart - c.inSec) / c.speed) * 1000) / 1000,
          endSec: Math.round((c.timelineStartSec + (oEnd - c.inSec) / c.speed) * 1000) / 1000,
        })
      }
    } else {
      nextSubs.push(s)
    }
  }
  timeline.value.subtitles = nextSubs.sort((a, b) => a.startSec - b.startSec)
  if (playheadSec.value > timeline.value.totalDurationSec) {
    playheadSec.value = Math.max(0, timeline.value.totalDurationSec - 0.05)
  }
  dirty.value = true
  nextTick(() => redrawAllWaveforms())
}

// ==================== 波形加载与重绘 ====================
async function renderWaveForClip(clip: any) {
  const canvas = waveCanvases.get(clip.id)
  if (!canvas) return
  let peaks = getCachedWaveformPeaks(clip.videoUrl)
  if (!peaks) {
    peaks = await loadWaveformPeaks(clip.videoUrl, 160)
  }
  const latestCanvas = waveCanvases.get(clip.id)
  if (latestCanvas) {
    drawClipWaveform(latestCanvas, peaks, clip.inSec, clip.outSec, clip.sourceDurationSec)
  }
}

function redrawAllWaveforms() {
  for (const clip of timeline.value?.videoClips || []) {
    void renderWaveForClip(clip)
  }
}

// ==================== 双缓冲视频监视器与 BGM 实时闪避引擎 ====================
let rafId: number | null = null
let lastFrameMs = 0
let currentClipIdInSlot: { A: string; B: string } = { A: '', B: '' }

function getActiveVideoEl(): HTMLVideoElement | null {
  return activeSlot.value === 'A' ? videoAEl.value : videoBEl.value
}
function getStandbyVideoEl(): HTMLVideoElement | null {
  return activeSlot.value === 'A' ? videoBEl.value : videoAEl.value
}

function ensureVideoSrc(el: HTMLVideoElement, slot: 'A' | 'B', clip: any) {
  const targetUrl = mediaUrl(clip.videoUrl)
  if (currentClipIdInSlot[slot] !== clip.videoUrl || !el.src.endsWith(targetUrl)) {
    currentClipIdInSlot[slot] = clip.videoUrl
    el.src = targetUrl
    el.load()
  }
}

function preloadNextClip(currentIndex: number) {
  const clips = timeline.value?.videoClips || []
  const next = clips[currentIndex + 1]
  const standby = getStandbyVideoEl()
  const standbySlot: 'A' | 'B' = activeSlot.value === 'A' ? 'B' : 'A'
  if (!next || !standby) return
  ensureVideoSrc(standby, standbySlot, next)
  if (Math.abs(standby.currentTime - next.inSec) > 0.15) {
    try { standby.currentTime = next.inSec } catch {}
  }
}

function syncBgmAudio(playing: boolean) {
  const el = bgmAudioEl.value
  if (!el) return
  const bgm = activeBgmClip.value
  if (!bgm || muted.value) {
    if (!el.paused) el.pause()
    return
  }
  const url = mediaUrl(bgm.audioUrl)
  if (!el.src.endsWith(url)) {
    el.src = url
    el.load()
  }
  const relT = Math.max(0, playheadSec.value - bgm.timelineStartSec)
  const segDur = Math.max(0.5, bgm.timelineEndSec - bgm.timelineStartSec)
  const fadeIn = bgm.fadeInSec > 0 ? Math.min(1, relT / bgm.fadeInSec) : 1
  const fadeOut = bgm.fadeOutSec > 0 ? Math.min(1, (segDur - relT) / bgm.fadeOutSec) : 1
  const duckMul = isLiveDucking.value ? 0.28 : 1.0
  el.volume = Math.max(0, Math.min(1, (bgm.volume ?? 0.3) * fadeIn * fadeOut * duckMul))

  if (playing) {
    const dur = Number.isFinite(el.duration) && el.duration > 1 ? el.duration : 36
    const desired = ((bgm.sourceOffsetSec || 0) + relT) % dur
    if (Math.abs(el.currentTime - desired) > 0.45) {
      try { el.currentTime = desired } catch {}
    }
    if (el.paused) void el.play().catch(() => {})
  } else if (!el.paused) {
    el.pause()
  }
}

function syncMonitorFrame(targetMasterSec: number, forcePlay = false) {
  const info = getClipInfoAt(targetMasterSec)
  if (!info) return
  const { clip, index, sourceTime } = info
  const activeEl = getActiveVideoEl()
  if (!activeEl) return

  ensureVideoSrc(activeEl, activeSlot.value, clip)
  activeEl.playbackRate = clip.speed || 1
  activeEl.muted = muted.value
  activeEl.volume = muted.value ? 0 : Math.max(0, Math.min(1, clip.volume ?? 1))

  const applySeek = () => {
    if (Math.abs(activeEl.currentTime - sourceTime) > 0.06) {
      try { activeEl.currentTime = sourceTime } catch {}
    }
    if ((forcePlay || isPlaying.value) && !clip.reverse && !info.isFrozenTail) {
      void activeEl.play().catch(() => {})
    } else if (!activeEl.paused) {
      activeEl.pause()
    }
  }

  if (activeEl.readyState >= 1) {
    applySeek()
  } else {
    activeEl.onloadedmetadata = () => {
      activeEl.onloadedmetadata = null
      applySeek()
    }
  }

  preloadNextClip(index)
  syncBgmAudio(forcePlay || isPlaying.value)
  syncSfxAudio(forcePlay || isPlaying.value)
}

function syncSfxAudio(playing: boolean) {
  const el = sfxAudioEl.value
  if (!el) return
  const sfx = activeSfxClip.value
  if (!sfx || muted.value) {
    if (!el.paused) el.pause()
    return
  }
  const url = mediaUrl(sfx.audioUrl)
  if (!el.src.endsWith(url)) {
    el.src = url
    el.load()
  }
  const relT = Math.max(0, playheadSec.value - sfx.timelineStartSec)
  const segDur = Math.max(0.2, sfx.timelineEndSec - sfx.timelineStartSec)
  const fadeIn = sfx.fadeInSec > 0 ? Math.min(1, relT / sfx.fadeInSec) : 1
  const fadeOut = sfx.fadeOutSec > 0 ? Math.min(1, (segDur - relT) / sfx.fadeOutSec) : 1
  el.volume = Math.max(0, Math.min(1, (sfx.volume ?? 0.38) * fadeIn * fadeOut))
  if (playing) {
    const dur = Number.isFinite(el.duration) && el.duration > 0.2 ? el.duration : segDur
    if (relT <= dur) {
      if (Math.abs(el.currentTime - relT) > 0.35) {
        try { el.currentTime = relT } catch {}
      }
      if (el.paused) void el.play().catch(() => {})
    }
  } else if (!el.paused) {
    el.pause()
  }
}

function stopPlayback() {
  isPlaying.value = false
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  videoAEl.value?.pause()
  videoBEl.value?.pause()
  bgmAudioEl.value?.pause()
  sfxAudioEl.value?.pause()
}

function startPlayback() {
  if (!timeline.value?.videoClips?.length) return
  if (playheadSec.value >= totalDur.value - 0.08) playheadSec.value = 0
  isPlaying.value = true
  lastFrameMs = performance.now()
  syncMonitorFrame(playheadSec.value, true)
  const step = (nowMs: number) => {
    if (!isPlaying.value) return
    const dt = Math.min(0.1, (nowMs - lastFrameMs) / 1000)
    lastFrameMs = nowMs

    const prevInfo = getClipInfoAt(playheadSec.value)
    const nextT = playheadSec.value + dt
    if (nextT >= totalDur.value) {
      playheadSec.value = totalDur.value
      stopPlayback()
      return
    }
    playheadSec.value = Math.round(nextT * 1000) / 1000
    const curInfo = getClipInfoAt(playheadSec.value)

    if (curInfo && prevInfo && curInfo.clip.id !== prevInfo.clip.id) {
      // 无缝切换到已预加载的备用槽位
      const oldEl = getActiveVideoEl()
      oldEl?.pause()
      activeSlot.value = activeSlot.value === 'A' ? 'B' : 'A'
      syncMonitorFrame(playheadSec.value, true)
    } else if (curInfo) {
      const el = getActiveVideoEl()
      if (el && el.readyState >= 2) {
        if (curInfo.clip.reverse || curInfo.isFrozenTail) {
          if (!el.paused) el.pause()
          if (Math.abs(el.currentTime - curInfo.sourceTime) > 0.03) {
            try { el.currentTime = curInfo.sourceTime } catch {}
          }
        } else {
          if (el.paused) void el.play().catch(() => {})
          // 若视频播放时钟偏移过大则温和校准
          if (Math.abs(el.currentTime - curInfo.sourceTime) > 0.25) {
            try { el.currentTime = curInfo.sourceTime } catch {}
          }
        }
      }
      syncBgmAudio(true)
      syncSfxAudio(true)
    }

    rafId = requestAnimationFrame(step)
  }
  rafId = requestAnimationFrame(step)
}

function togglePlay() {
  if (isPlaying.value) stopPlayback()
  else startPlayback()
}

function onActiveVideoEnded(slot: 'A' | 'B') {
  if (!isPlaying.value || activeSlot.value !== slot) return
  const cur = getClipInfoAt(playheadSec.value)
  if (!cur) return
  const nextClip = timeline.value?.videoClips?.[cur.index + 1]
  if (nextClip) {
    playheadSec.value = nextClip.timelineStartSec
    activeSlot.value = activeSlot.value === 'A' ? 'B' : 'A'
    syncMonitorFrame(playheadSec.value, true)
  } else {
    stopPlayback()
  }
}

function seekTo(sec: number) {
  playheadSec.value = Math.round(Math.max(0, Math.min(totalDur.value, sec)) * 1000) / 1000
  syncMonitorFrame(playheadSec.value, isPlaying.value)
}

function nudgePlayhead(delta: number) {
  stopPlayback()
  seekTo(playheadSec.value + delta)
}

function jumpAdjacentClip(dir: 1 | -1) {
  const clips = timeline.value?.videoClips || []
  if (!clips.length) return
  const cur = getClipInfoAt(playheadSec.value)
  const idx = Math.max(0, Math.min(clips.length - 1, (cur?.index ?? 0) + dir))
  seekTo(clips[idx].timelineStartSec + 0.01)
}

function toggleMute() {
  muted.value = !muted.value
  const el = getActiveVideoEl()
  if (el) el.muted = muted.value
  syncBgmAudio(isPlaying.value)
}

// ==================== 全屏切换（剪辑台沉浸全屏 + 画面单独全屏） ====================
async function toggleStudioFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
    } else if (studioRootEl.value) {
      await studioRootEl.value.requestFullscreen()
    }
  } catch {}
}

async function toggleMonitorFullscreen() {
  try {
    if (document.fullscreenElement === monitorStageWrapEl.value) {
      await document.exitFullscreen()
    } else if (monitorStageWrapEl.value) {
      await monitorStageWrapEl.value.requestFullscreen()
    }
  } catch {}
}

function onFullscreenChange() {
  isStudioFullscreen.value = document.fullscreenElement === studioRootEl.value
  isMonitorFullscreen.value = document.fullscreenElement === monitorStageWrapEl.value
}

// ==================== 时间轴指针拖拽（Scrubbing / Trim / Move） ====================
function clientXToSec(clientX: number): number {
  const scroller = timelineScrollEl.value
  if (!scroller) return 0
  const rect = scroller.getBoundingClientRect()
  const x = clientX - rect.left + scroller.scrollLeft - TRACK_LABEL_W
  return Math.max(0, Math.min(totalDur.value, x / pxPerSec.value))
}

function snapSec(rawSec: number, ignoreSec?: number): number {
  if (!snapEnabled.value || !timeline.value) return Math.round(rawSec * 100) / 100
  const thresholdSec = 7 / pxPerSec.value
  const anchors = [0, playheadSec.value, totalDur.value]
  for (const c of timeline.value.videoClips || []) {
    anchors.push(c.timelineStartSec, c.timelineEndSec)
  }
  for (const a of anchors) {
    if (ignoreSec !== undefined && Math.abs(a - ignoreSec) < 0.01) continue
    if (Math.abs(rawSec - a) <= thresholdSec) return Math.round(a * 1000) / 1000
  }
  return Math.round(rawSec * 100) / 100
}

function startPlayheadScrub(ev: PointerEvent) {
  stopPlayback()
  const update = (e: PointerEvent) => {
    const t = clientXToSec(e.clientX)
    playheadSec.value = Math.round(t * 1000) / 1000
    syncMonitorFrame(playheadSec.value, false)
  }
  update(ev)
  const onMove = (e: PointerEvent) => update(e)
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function onTrackBgPointerDown(ev: PointerEvent) {
  startPlayheadScrub(ev)
}

function onVideoBlockClick(ev: PointerEvent, clip: any) {
  selectedKind.value = 'video'
  selectedId.value = clip.id
  startPlayheadScrub(ev)
}

function startVideoTrim(ev: PointerEvent, clip: any, edge: 'in' | 'out') {
  stopPlayback()
  selectedKind.value = 'video'
  selectedId.value = clip.id
  pushHistory()
  const startX = ev.clientX
  const origIn = clip.inSec
  const origOut = clip.outSec
  const speed = clip.speed || 1

  const onMove = (e: PointerEvent) => {
    const deltaSourceSec = ((e.clientX - startX) / pxPerSec.value) * speed
    if (edge === 'in') {
      clip.inSec = Math.max(0, Math.min(origOut - 0.35, origIn + deltaSourceSec))
    } else {
      clip.outSec = Math.max(origIn + 0.35, Math.min(clip.sourceDurationSec, origOut + deltaSourceSec))
    }
    recomputeLocalClock()
    // 拖拽边缘时，上方监视器实时跟随显示被裁切的那一帧！
    const previewT = edge === 'in' ? clip.timelineStartSec + 0.01 : Math.max(clip.timelineStartSec, clip.timelineEndSec - 0.03)
    playheadSec.value = Math.round(previewT * 1000) / 1000
    syncMonitorFrame(playheadSec.value, false)
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function startSubtitleDrag(ev: PointerEvent, sub: any, mode: 'move' | 'start' | 'end') {
  stopPlayback()
  selectedKind.value = 'subtitle'
  selectedId.value = sub.id
  pushHistory()
  const startX = ev.clientX
  const origStart = sub.startSec
  const origEnd = sub.endSec
  const dur = origEnd - origStart

  const onMove = (e: PointerEvent) => {
    const dxSec = (e.clientX - startX) / pxPerSec.value
    sub.detached = true
    sub.clipSourceStartSec = undefined
    sub.clipSourceEndSec = undefined
    if (mode === 'move') {
      const nextS = snapSec(Math.max(0, Math.min(totalDur.value - dur, origStart + dxSec)))
      sub.startSec = nextS
      sub.endSec = Math.round((nextS + dur) * 1000) / 1000
    } else if (mode === 'start') {
      sub.startSec = snapSec(Math.max(0, Math.min(origEnd - 0.25, origStart + dxSec)))
    } else {
      sub.endSec = snapSec(Math.max(origStart + 0.25, Math.min(totalDur.value, origEnd + dxSec)))
    }
    dirty.value = true
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function startBgmDrag(ev: PointerEvent, bgm: any, mode: 'move' | 'start' | 'end') {
  stopPlayback()
  selectedKind.value = 'bgm'
  selectedId.value = bgm.id
  pushHistory()
  const startX = ev.clientX
  const origStart = bgm.timelineStartSec
  const origEnd = bgm.timelineEndSec
  const dur = origEnd - origStart

  const onMove = (e: PointerEvent) => {
    const dxSec = (e.clientX - startX) / pxPerSec.value
    if (mode === 'move') {
      const nextS = snapSec(Math.max(0, Math.min(totalDur.value - dur, origStart + dxSec)))
      bgm.timelineStartSec = nextS
      bgm.timelineEndSec = Math.round((nextS + dur) * 1000) / 1000
    } else if (mode === 'start') {
      bgm.timelineStartSec = snapSec(Math.max(0, Math.min(origEnd - 0.5, origStart + dxSec)))
    } else {
      bgm.timelineEndSec = snapSec(Math.max(origStart + 0.5, Math.min(totalDur.value, origEnd + dxSec)))
    }
    dirty.value = true
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function startSfxDrag(ev: PointerEvent, sfx: any, mode: 'move' | 'start' | 'end') {
  stopPlayback()
  selectedKind.value = 'sfx'
  selectedId.value = sfx.id
  pushHistory()
  const startX = ev.clientX
  const origStart = sfx.timelineStartSec
  const origEnd = sfx.timelineEndSec
  const dur = origEnd - origStart

  const onMove = (e: PointerEvent) => {
    const dxSec = (e.clientX - startX) / pxPerSec.value
    if (mode === 'move') {
      const nextS = snapSec(Math.max(0, Math.min(totalDur.value - dur, origStart + dxSec)))
      sfx.timelineStartSec = nextS
      sfx.timelineEndSec = Math.round((nextS + dur) * 1000) / 1000
    } else if (mode === 'start') {
      sfx.timelineStartSec = snapSec(Math.max(0, Math.min(origEnd - 0.2, origStart + dxSec)))
    } else {
      sfx.timelineEndSec = snapSec(Math.max(origStart + 0.2, Math.min(totalDur.value, origEnd + dxSec)))
    }
    dirty.value = true
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function onTimelineWheel(ev: WheelEvent) {
  if (ev.ctrlKey || ev.metaKey) {
    ev.preventDefault()
    pxPerSec.value = Math.max(6, Math.min(56, pxPerSec.value + (ev.deltaY < 0 ? 4 : -4)))
    nextTick(() => redrawAllWaveforms())
  }
}

function fitTimelineToWidth() {
  const scroller = timelineScrollEl.value
  if (!scroller || totalDur.value <= 0) return
  const avail = Math.max(400, scroller.clientWidth - TRACK_LABEL_W - 24)
  pxPerSec.value = Math.max(6, Math.min(56, Math.floor(avail / totalDur.value)))
  nextTick(() => redrawAllWaveforms())
}

// ==================== 分割 / 删除 / 调序 / 属性操作 ====================
function splitAtPlayhead() {
  if (!timeline.value) return
  const info = getClipInfoAt(playheadSec.value)
  if (!info) return
  const { clip, index, sourceTime } = info
  if (sourceTime - clip.inSec < 0.35 || clip.outSec - sourceTime < 0.35) {
    toast.warning(isZh.value ? '请把红针移到片段中间位置再分割' : 'Move playhead inside a clip to split')
    return
  }
  pushHistory()
  const splitPt = Math.round(sourceTime * 1000) / 1000
  const partA = { ...clip, id: `${clip.id}-a-${Date.now().toString(36).slice(-3)}`, outSec: splitPt, freezeTailSec: undefined, keyframes: undefined }
  const partB = {
    ...clip,
    id: `${clip.id}-b-${Date.now().toString(36).slice(-3)}`,
    inSec: splitPt,
    transitionIn: 'cut',
    transitionSec: 0,
    keyframes: undefined,
  }
  timeline.value.videoClips.splice(index, 1, partA, partB)
  recomputeLocalClock()
  selectedKind.value = 'video'
  selectedId.value = partB.id
  toast.success(isZh.value ? `已在 ${formatTimecode(playheadSec.value, true)} 分割为两段` : 'Split clip into 2 segments')
}

function deleteSelected() {
  if (!timeline.value || !selectedId.value) return
  pushHistory()
  if (selectedKind.value === 'video') {
    if (timeline.value.videoClips.length <= 1) {
      toast.warning(isZh.value ? '至少保留 1 段视频' : 'Keep at least 1 clip')
      undoStack.value.pop()
      return
    }
    timeline.value.videoClips = timeline.value.videoClips.filter((c: any) => c.id !== selectedId.value)
    recomputeLocalClock()
  } else if (selectedKind.value === 'subtitle') {
    timeline.value.subtitles = timeline.value.subtitles.filter((s: any) => s.id !== selectedId.value)
    dirty.value = true
  } else if (selectedKind.value === 'bgm') {
    timeline.value.bgmClips = timeline.value.bgmClips.filter((b: any) => b.id !== selectedId.value)
    dirty.value = true
  } else if (selectedKind.value === 'sfx') {
    timeline.value.sfxClips = (timeline.value.sfxClips || []).filter((s: any) => s.id !== selectedId.value)
    dirty.value = true
  }
  selectedKind.value = null
  selectedId.value = null
  syncMonitorFrame(playheadSec.value)
}

function moveSelectedClip(dir: -1 | 1) {
  if (!selectedVideo.value || !timeline.value) return
  const list = timeline.value.videoClips
  const idx = list.findIndex((c: any) => c.id === selectedVideo.value.id)
  const target = idx + dir
  if (idx < 0 || target < 0 || target >= list.length) return
  pushHistory()
  const [item] = list.splice(idx, 1)
  list.splice(target, 0, item)
  recomputeLocalClock()
  seekTo(item.timelineStartSec + 0.02)
}

function updateSelectedVideoField(
  field: 'inSec' | 'outSec' | 'speed' | 'volume' | 'freezeTailSec' | 'audioLeadInSec' | 'audioTailOutSec' | 'transitionSec' | 'effectIntensity' | 'brightness' | 'contrast' | 'saturation' | 'temperature',
  val: number,
) {
  if (!selectedVideo.value || !Number.isFinite(val)) return
  pushHistory()
  selectedVideo.value[field] = val
  if (field === 'inSec' || field === 'outSec' || field === 'speed' || field === 'freezeTailSec') {
    recomputeLocalClock()
  } else {
    dirty.value = true
  }
  syncMonitorFrame(playheadSec.value)
}

function toggleSelectedVideoBool(field: 'reverse' | 'mirror' | 'deflicker') {
  if (!selectedVideo.value) return
  pushHistory()
  selectedVideo.value[field] = !selectedVideo.value[field]
  dirty.value = true
  syncMonitorFrame(playheadSec.value)
}

function updateSelectedVideoTransition(val: string) {
  if (!selectedVideo.value) return
  pushHistory()
  selectedVideo.value.transitionIn = val || 'cut'
  selectedVideo.value.transitionSec = val === 'cut' ? 0 : (selectedVideo.value.transitionSec || 0.28)
  dirty.value = true
}

function updateSelectedVideoEffect(val: string) {
  if (!selectedVideo.value) return
  pushHistory()
  selectedVideo.value.videoEffect = val || 'none'
  if (val !== 'none' && !selectedVideo.value.effectIntensity) {
    selectedVideo.value.effectIntensity = 1.0
  }
  dirty.value = true
}

function resetSelectedVideoColor() {
  if (!selectedVideo.value) return
  pushHistory()
  selectedVideo.value.brightness = 0
  selectedVideo.value.contrast = 1
  selectedVideo.value.saturation = 1
  selectedVideo.value.temperature = 6500
  selectedVideo.value.deflicker = false
  dirty.value = true
}

function addOrUpdateKeyframeAtPlayhead() {
  const clip = selectedVideo.value
  if (!clip) return
  const clipDur = Math.max(0.1, clip.timelineEndSec - clip.timelineStartSec)
  const offset = Math.round(Math.max(0, Math.min(1, (playheadSec.value - clip.timelineStartSec) / clipDur)) * 1000) / 1000
  const interp = interpolateClipKeyframes(clip.keyframes, offset)
  pushHistory()
  const list = Array.isArray(clip.keyframes) ? [...clip.keyframes] : []
  const existingIdx = list.findIndex((k: any) => Math.abs((k.offset || 0) - offset) < 0.025)
  const kf = {
    offset,
    scale: Math.round(interp.scale * 100) / 100,
    x: Math.round(interp.x),
    y: Math.round(interp.y),
    opacity: Math.round(interp.opacity * 100) / 100,
  }
  if (existingIdx >= 0) {
    list[existingIdx] = kf
    selectedKfIndex.value = existingIdx
  } else {
    list.push(kf)
    list.sort((a: any, b: any) => a.offset - b.offset)
    selectedKfIndex.value = list.indexOf(kf)
  }
  clip.keyframes = list
  dirty.value = true
  toast.success(isZh.value ? `已在 ${(offset * clipDur).toFixed(1)}s 打上关键帧` : 'Keyframe added')
}

function applyKeyframePreset(preset: 'push_in' | 'pull_out' | 'pan_lr' | 'snap_zoom' | 'fade_in') {
  const clip = selectedVideo.value
  if (!clip) return
  pushHistory()
  const presets: Record<string, Array<{ offset: number; scale: number; x: number; y: number; opacity: number }>> = {
    push_in: [
      { offset: 0, scale: 1.0, x: 0, y: 0, opacity: 1 },
      { offset: 1, scale: 1.28, x: 0, y: 0, opacity: 1 },
    ],
    pull_out: [
      { offset: 0, scale: 1.28, x: 0, y: 0, opacity: 1 },
      { offset: 1, scale: 1.0, x: 0, y: 0, opacity: 1 },
    ],
    pan_lr: [
      { offset: 0, scale: 1.18, x: 35, y: 0, opacity: 1 },
      { offset: 1, scale: 1.18, x: -35, y: 0, opacity: 1 },
    ],
    snap_zoom: [
      { offset: 0, scale: 1.0, x: 0, y: 0, opacity: 1 },
      { offset: 0.35, scale: 1.36, x: 0, y: 0, opacity: 1 },
      { offset: 1, scale: 1.4, x: 0, y: 0, opacity: 1 },
    ],
    fade_in: [
      { offset: 0, scale: 1.08, x: 0, y: 0, opacity: 0 },
      { offset: 0.25, scale: 1.0, x: 0, y: 0, opacity: 1 },
      { offset: 1, scale: 1.0, x: 0, y: 0, opacity: 1 },
    ],
  }
  clip.keyframes = presets[preset]
  selectedKfIndex.value = 0
  dirty.value = true
}

function clearClipKeyframes() {
  if (!selectedVideo.value) return
  pushHistory()
  selectedVideo.value.keyframes = undefined
  selectedKfIndex.value = 0
  dirty.value = true
}

function selectKeyframeAt(index: number) {
  const clip = selectedVideo.value
  if (!clip || !Array.isArray(clip.keyframes) || !clip.keyframes[index]) return
  selectedKfIndex.value = index
  const clipDur = Math.max(0.1, clip.timelineEndSec - clip.timelineStartSec)
  seekTo(clip.timelineStartSec + clip.keyframes[index].offset * clipDur)
}

function jumpToClipKeyframe(clip: any, index: number) {
  selectedKind.value = 'video'
  selectedId.value = clip.id
  selectedKfIndex.value = index
  const kf = clip.keyframes?.[index]
  if (kf) {
    const clipDur = Math.max(0.1, clip.timelineEndSec - clip.timelineStartSec)
    seekTo(clip.timelineStartSec + kf.offset * clipDur)
  }
}

function removeKeyframeAt(index: number) {
  const clip = selectedVideo.value
  if (!clip || !Array.isArray(clip.keyframes)) return
  pushHistory()
  clip.keyframes.splice(index, 1)
  if (!clip.keyframes.length) clip.keyframes = undefined
  selectedKfIndex.value = Math.max(0, Math.min((clip.keyframes?.length || 1) - 1, index - 1))
  dirty.value = true
}

function updateSelectedKeyframe(field: 'scale' | 'x' | 'y' | 'opacity', val: number) {
  const kf = activeSelectedKeyframe.value
  if (!kf || !Number.isFinite(val)) return
  kf[field] = val
  dirty.value = true
}

function setInOutFromPlayhead(edge: 'in' | 'out') {
  if (!selectedVideo.value) return
  const info = getClipInfoAt(playheadSec.value)
  if (!info || info.clip.id !== selectedVideo.value.id) {
    toast.warning(isZh.value ? '请先将红针移到该片段范围内' : 'Move playhead inside selected clip')
    return
  }
  updateSelectedVideoField(edge === 'in' ? 'inSec' : 'outSec', Math.round(info.sourceTime * 100) / 100)
}

function updateSubtitleTiming(sub: any, start: number, end: number) {
  pushHistory()
  sub.detached = true
  sub.clipSourceStartSec = undefined
  sub.clipSourceEndSec = undefined
  sub.startSec = Math.max(0, start)
  sub.endSec = Math.max(sub.startSec + 0.2, end)
  dirty.value = true
}

function startInlineSubEdit(sub: any) {
  stopPlayback()
  selectedKind.value = 'subtitle'
  selectedId.value = sub.id
  inlineEditingSubId.value = sub.id
  inlineSubDraft.value = sub.text
  nextTick(() => inlineSubInputEl.value?.focus())
}

function commitInlineSubEdit() {
  if (!inlineEditingSubId.value || !timeline.value) return
  const sub = timeline.value.subtitles.find((s: any) => s.id === inlineEditingSubId.value)
  if (sub && inlineSubDraft.value.trim()) {
    pushHistory()
    sub.text = inlineSubDraft.value.trim()
    dirty.value = true
  }
  inlineEditingSubId.value = null
}

function addSubtitleAtPlayhead() {
  if (!timeline.value) return
  pushHistory()
  const id = `sub-custom-${Date.now().toString(36)}`
  const start = Math.round(playheadSec.value * 100) / 100
  const end = Math.min(totalDur.value, Math.round((start + 2.5) * 100) / 100)
  timeline.value.subtitles.push({
    id,
    text: isZh.value ? '双击输入台词字幕' : 'Double-click to edit',
    detached: true,
    startSec: start,
    endSec: end,
  })
  timeline.value.subtitles.sort((a: any, b: any) => a.startSec - b.startSec)
  selectedKind.value = 'subtitle'
  selectedId.value = id
  dirty.value = true
}

function appendStoryboardClip(sb: any) {
  if (!timeline.value) return
  pushHistory()
  const dur = Number(sb.duration) || 10
  timeline.value.videoClips.push({
    id: `clip-sb-${sb.id}-${Date.now().toString(36).slice(-3)}`,
    storyboardId: sb.id,
    storyboardNumber: sb.storyboardNumber || sb.storyboard_number || timeline.value.videoClips.length + 1,
    location: sb.location || '',
    videoUrl: sbVideoUrl(sb),
    sourceDurationSec: dur,
    inSec: 0,
    outSec: dur,
    speed: 1,
    volume: 1,
    transitionIn: 'cut',
    transitionSec: 0,
    timelineStartSec: 0,
    timelineEndSec: 0,
    qaVerdict: 'usable',
  })
  recomputeLocalClock()
  toast.success(isZh.value ? '已追加到 V1 轨道末尾' : 'Clip appended')
}

function jumpToStoryboard(sbId: number) {
  const clip = timeline.value?.videoClips?.find((c: any) => c.storyboardId === sbId)
  if (clip) {
    selectedKind.value = 'video'
    selectedId.value = clip.id
    seekTo(clip.timelineStartSec + 0.02)
  }
}

function selectAndSeek(kind: 'video' | 'subtitle' | 'bgm', id: string, sec: number) {
  selectedKind.value = kind
  selectedId.value = id
  seekTo(sec + 0.02)
}

// ==================== BGM 试听、添加、上传与 AI 生成 ====================
function togglePreviewTrack(track: any) {
  const el = previewTrackAudioEl.value
  if (!el) return
  if (previewingBgmId.value === track.id) {
    el.pause()
    previewingBgmId.value = null
    return
  }
  stopPlayback()
  el.src = mediaUrl(track.audioUrl || track.audio_url)
  void el.play().catch(() => {})
  previewingBgmId.value = track.id
}

function addBgmToTrack(track: any) {
  if (!timeline.value) return
  pushHistory()
  const start = Math.round(playheadSec.value * 100) / 100
  const end = Math.min(totalDur.value, Math.round((start + Math.min(30, totalDur.value - start)) * 100) / 100)
  const id = `bgm-${Date.now().toString(36)}`
  timeline.value.bgmClips.push({
    id,
    bgmId: track.id,
    title: track.title,
    mood: track.mood,
    audioUrl: track.audioUrl || track.audio_url,
    timelineStartSec: start,
    timelineEndSec: Math.max(start + 1, end),
    sourceOffsetSec: 0,
    volume: 0.3,
    fadeInSec: 1.2,
    fadeOutSec: 1.5,
  })
  selectedKind.value = 'bgm'
  selectedId.value = id
  dirty.value = true
}

function changeSelectedBgmTrack(bgmId: number) {
  const track = bgmTracks.value.find(t => t.id === bgmId)
  if (!track || !selectedBgm.value) return
  pushHistory()
  selectedBgm.value.bgmId = track.id
  selectedBgm.value.title = track.title
  selectedBgm.value.mood = track.mood
  selectedBgm.value.audioUrl = track.audioUrl || track.audio_url
  dirty.value = true
}

async function handleGenerateBgm() {
  generatingBgm.value = true
  try {
    const created = await timelineAPI.generateBgm({
      mood: newBgmMood.value,
      prompt: newBgmPrompt.value.trim() || `${newBgmMood.value} cinematic short drama BGM`,
    })
    bgmTracks.value = [created, ...bgmTracks.value]
    newBgmPrompt.value = ''
    toast.success(isZh.value ? `已生成并入库配乐「${created.title}」` : `Generated ${created.title}`)
  } catch (e) {
    toastError(e)
  } finally {
    generatingBgm.value = false
  }
}

async function handleUploadBgm(ev: Event) {
  const input = ev.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length) return
  let okCount = 0
  for (const file of files) {
    try {
      const created = await timelineAPI.uploadBgm(file, { mood: newBgmMood.value })
      bgmTracks.value = [created, ...bgmTracks.value]
      okCount++
    } catch (e) {
      toastError(e)
    }
  }
  if (okCount > 0) {
    toast.success(isZh.value ? `已上传 ${okCount} 首配乐到工作台曲库` : `Uploaded ${okCount} BGM track(s)`)
  }
}

function togglePreviewSfx(track: any) {
  const el = previewSfxAudioEl.value
  if (!el) return
  if (previewingSfxId.value === track.id) {
    el.pause()
    previewingSfxId.value = null
    return
  }
  stopPlayback()
  el.src = mediaUrl(track.audioUrl || track.audio_url)
  void el.play().catch(() => {})
  previewingSfxId.value = track.id
}

function addSfxToTrack(track: any) {
  if (!timeline.value) return
  pushHistory()
  if (!Array.isArray(timeline.value.sfxClips)) timeline.value.sfxClips = []
  const dur = Math.max(0.4, Math.min(Number(track.durationSec || track.duration_sec) || 2.0, 6.0))
  const start = Math.round(playheadSec.value * 100) / 100
  const end = Math.min(totalDur.value, Math.round((start + dur) * 100) / 100)
  const id = `sfx-${Date.now().toString(36)}`
  timeline.value.sfxClips.push({
    id,
    sfxId: track.id,
    title: track.title,
    category: track.category,
    audioUrl: track.audioUrl || track.audio_url,
    timelineStartSec: start,
    timelineEndSec: Math.max(start + 0.25, end),
    sourceOffsetSec: 0,
    volume: 0.38,
    fadeInSec: 0.04,
    fadeOutSec: 0.22,
  })
  selectedKind.value = 'sfx'
  selectedId.value = id
  dirty.value = true
}

function changeSelectedSfxTrack(sfxId: number) {
  const track = sfxTracks.value.find(t => t.id === sfxId)
  if (!track || !selectedSfx.value) return
  pushHistory()
  selectedSfx.value.sfxId = track.id
  selectedSfx.value.title = track.title
  selectedSfx.value.category = track.category
  selectedSfx.value.audioUrl = track.audioUrl || track.audio_url
  dirty.value = true
}

async function handleUploadSfx(ev: Event) {
  const input = ev.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length) return
  let okCount = 0
  for (const file of files) {
    try {
      const created = await timelineAPI.uploadSfx(file, {
        category: sfxFilterCat.value === 'all' ? 'auto' : sfxFilterCat.value,
      })
      sfxTracks.value = [created, ...sfxTracks.value]
      okCount++
    } catch (e) {
      toastError(e)
    }
  }
  if (okCount > 0) {
    toast.success(isZh.value ? `已上传 ${okCount} 条音效并自动打标` : `Uploaded ${okCount} SFX`)
  }
}

// ==================== API 保存、探针与最终导出 ====================
async function onAnalyze() {
  if (analyzing.value) return
  analyzing.value = true
  stopPlayback()
  try {
    const preset = props.dramaStyle === 'comic' || props.dramaStyle === 'noir' ? 'comic_cinema' : 'drama_karaoke'
    const res = await timelineAPI.analyze(props.episodeId, { subtitle_preset: preset })
    pushHistory()
    timeline.value = res.timeline
    bgmTracks.value = res.bgm_tracks || bgmTracks.value
    sfxTracks.value = res.sfx_tracks || sfxTracks.value
    dirty.value = false
    emit('updated', res.timeline)
    nextTick(() => {
      redrawAllWaveforms()
      seekTo(0)
    })
    toast.success(isZh.value ? '探针初剪完成' : 'Probe draft ready')
  } catch (e) {
    toastError(e)
  } finally {
    analyzing.value = false
  }
}

async function saveDraft() {
  if (!timeline.value || saving.value) return
  saving.value = true
  try {
    const res = await timelineAPI.save(props.episodeId, timeline.value)
    timeline.value = res.timeline
    dirty.value = false
    emit('updated', res.timeline)
    toast.success(isZh.value ? '精剪草稿已保存' : 'Saved')
  } catch (e) {
    toastError(e)
  } finally {
    saving.value = false
  }
}

async function exportFinalVideo() {
  if (!timeline.value || rendering.value) return
  rendering.value = true
  stopPlayback()
  try {
    await timelineAPI.render(props.episodeId, timeline.value)
    dirty.value = false
    emit('updated', timeline.value)
    emit('rendered')
    toast.success(isZh.value ? '已开始 FFmpeg 精剪渲染，完成后将出现在成片列表' : 'Exporting MP4…')
  } catch (e) {
    toastError(e)
  } finally {
    rendering.value = false
  }
}

function requestClose() {
  stopPlayback()
  previewTrackAudioEl.value?.pause()
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {})
  }
  emit('close')
}

// ==================== 全局键盘快捷键 ====================
function onKeyDown(ev: KeyboardEvent) {
  if (!props.open) return
  if (isImeComposing(ev)) return
  const tag = (ev.target as HTMLElement)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

  if (ev.code === 'Space') {
    ev.preventDefault()
    togglePlay()
  } else if (ev.key === 'ArrowLeft') {
    ev.preventDefault()
    nudgePlayhead(ev.shiftKey ? -1.0 : -0.1)
  } else if (ev.key === 'ArrowRight') {
    ev.preventDefault()
    nudgePlayhead(ev.shiftKey ? 1.0 : 0.1)
  } else if ((ev.key === 'b' || ev.key === 'B') && !ev.metaKey && !ev.ctrlKey) {
    ev.preventDefault()
    splitAtPlayhead()
  } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
    if (selectedId.value) {
      ev.preventDefault()
      deleteSelected()
    }
  } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
    ev.preventDefault()
    if (ev.shiftKey) redo()
    else undo()
  } else if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key.toLowerCase() === 'y') {
    ev.preventDefault()
    redo()
  }
}

watch(() => props.open, async (isOpen) => {
  if (isOpen) {
    timeline.value = props.initialTimeline ? JSON.parse(JSON.stringify(props.initialTimeline)) : null
    bgmTracks.value = [...(props.initialBgmTracks || [])]
    sfxTracks.value = [...(props.initialSfxTracks || [])]
    if (!sfxTracks.value.length) {
      timelineAPI.listSfx().then(list => { sfxTracks.value = list || [] }).catch(() => {})
    }
    dirty.value = false
    undoStack.value = []
    redoStack.value = []
    playheadSec.value = 0
    if (!timeline.value && readyStoryboards.value.length) {
      await onAnalyze()
    }
    await nextTick()
    fitTimelineToWidth()
    redrawAllWaveforms()
    syncMonitorFrame(0)
  } else {
    stopPlayback()
  }
})

watch(() => props.initialTimeline, (val) => {
  if (props.open && val && !dirty.value) {
    timeline.value = JSON.parse(JSON.stringify(val))
    nextTick(() => {
      redrawAllWaveforms()
      syncMonitorFrame(playheadSec.value)
    })
  }
})

watch(() => props.initialBgmTracks, (val) => {
  if (val) bgmTracks.value = [...val]
})

watch(() => props.initialSfxTracks, (val) => {
  if (val) sfxTracks.value = [...val]
})

onMounted(() => {
  window.addEventListener('keydown', onKeyDown)
  document.addEventListener('fullscreenchange', onFullscreenChange)
})
onBeforeUnmount(() => {
  stopPlayback()
  window.removeEventListener('keydown', onKeyDown)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
})
</script>

<style scoped>
.jy-studio {
  --jy-bg: #141720;
  --jy-line: #242938;
  --jy-divider: #2a3042;
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: #0d0f14;
  color: #e6e9f2;
  display: flex;
  flex-direction: column;
  font-family: var(--font-body);
  user-select: none;
  outline: none;
}
.jy-header {
  height: 48px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  background: var(--jy-bg);
  border-bottom: 1px solid var(--jy-line);
  gap: 12px;
  transition: padding-left var(--dur-3) var(--ease-standard), padding-right var(--dur-3) var(--ease-standard);
}
:root[data-desktop] .jy-header {
  padding-left: max(14px, calc(var(--safe-left) + var(--chrome-pad-x)));
  padding-right: max(14px, calc(var(--safe-right) + var(--chrome-pad-x)));
}
.jy-header-left, .jy-header-center, .jy-header-right, .jy-brand, .jy-history-btns {
  display: flex;
  align-items: center;
  gap: 8px;
}
.jy-divider { width: 1px; height: 18px; background: var(--jy-divider); }
.jy-accent { color: #22d3ee; }
.jy-dirty-dot { width: 7px; height: 7px; border-radius: 50%; background: #f59e0b; }
.jy-stat-chip {
  font-size: 11.5px;
  padding: 3px 10px;
  border-radius: 999px;
  background: #1d2230;
  border: 1px solid #2c3347;
  color: #cbd5e1;
}
.jy-stat-saved { color: #34d399; margin-left: 6px; font-weight: 600; }
.jy-agent-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(34, 211, 238, 0.14);
  color: #67e8f9;
}

/* 按钮体系 */
.jy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 500;
  border-radius: 7px;
  border: 1px solid #2d3448;
  background: #1b202e;
  color: #e2e8f0;
  cursor: pointer;
  transition: background 0.14s, border-color 0.14s;
  text-decoration: none;
}
.jy-btn:hover:not(:disabled) { background: #262d40; border-color: #3f4863; }
.jy-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.jy-btn-ghost { background: transparent; border-color: transparent; }
.jy-btn-primary { background: linear-gradient(135deg, #06b6d4, #2563eb); border-color: transparent; color: #fff; font-weight: 600; }
.jy-btn-primary:hover:not(:disabled) { filter: brightness(1.1); }
.jy-btn-xs { padding: 3px 8px; font-size: 11px; border-radius: 5px; }
.jy-btn-xs.is-active { background: rgba(34, 211, 238, 0.18); border-color: #22d3ee; color: #67e8f9; }
.jy-btn-danger { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
.jy-btn-danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.18); }
.jy-icon-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
}
.jy-icon-btn:hover:not(:disabled) { background: #232838; color: #fff; }
.jy-icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.jy-icon-btn.sm { width: 24px; height: 24px; }

/* 上半区三栏 */
.jy-upper {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}
.jy-left {
  width: 276px;
  flex-shrink: 0;
  background: #12151e;
  border-right: 1px solid #222736;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.jy-tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  border-bottom: 1px solid #222736;
  padding: 4px;
  gap: 4px;
}
.jy-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 6px 4px;
  font-size: 11px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
}
.jy-tab.on { background: #1e2436; color: #f8fafc; font-weight: 600; }
.jy-left-body { flex: 1; overflow-y: auto; padding: 10px; }

.jy-shot-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
.jy-media-card { background: #181c28; border: 1px solid #252b3d; border-radius: 8px; overflow: hidden; }
.jy-media-thumb { position: relative; aspect-ratio: 16/10; background: #0b0d12; cursor: pointer; overflow: hidden; }
.jy-media-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.jy-media-badge { position: absolute; top: 4px; left: 4px; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 4px; background: rgba(0, 0, 0, 0.72); color: #fff; }
.jy-media-dur { position: absolute; bottom: 4px; right: 4px; font-size: 10px; padding: 1px 4px; border-radius: 4px; background: rgba(0, 0, 0, 0.72); color: #cbd5e1; }
.jy-media-foot { display: flex; align-items: center; justify-content: space-between; padding: 4px 6px; font-size: 11px; color: #cbd5e1; gap: 4px; }
.jy-mini-add {
  width: 20px;
  height: 20px;
  border-radius: 4px;
  border: 1px solid #2f3850;
  background: #232a3d;
  color: #67e8f9;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.jy-mini-add:hover { background: #22d3ee; color: #0b0d12; }

.jy-bgm-drawer, .jy-subs-drawer, .jy-exports-list { display: flex; flex-direction: column; gap: 8px; }
.jy-bgm-gen-box { display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 8px; background: #181c28; border: 1px solid #252b3d; }
.jy-bgm-gen-row { display: flex; gap: 5px; align-items: center; }
.jy-bgm-list, .jy-subs-list { display: flex; flex-direction: column; gap: 5px; }
.jy-bgm-item { display: flex; align-items: center; gap: 7px; padding: 6px 8px; border-radius: 7px; background: #181c28; border: 1px solid #252b3d; }
.jy-bgm-info { flex: 1; min-width: 0; }
.jy-bgm-title { font-size: 11.5px; color: #f1f5f9; }
.jy-bgm-meta { font-size: 10px; color: #64748b; }
.jy-bgm-tags { font-size: 9.5px; color: #94a3b8; margin-top: 1px; }
.jy-sub-row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; background: #181c28; border: 1px solid transparent; cursor: pointer; font-size: 11.5px; }
.jy-sub-row:hover { background: #1f2536; }
.jy-sub-row.on { border-color: #f59e0b; background: rgba(245, 158, 11, 0.14); }
.jy-sub-time { font-size: 10px; color: #94a3b8; flex-shrink: 0; }
.jy-export-item { display: flex; align-items: center; justify-content: space-between; padding: 8px; border-radius: 7px; background: #181c28; border: 1px solid #252b3d; }
.jy-export-meta, .jy-export-actions { display: flex; align-items: center; gap: 6px; font-size: 12px; }

/* 中栏：实时预览监视器 */
.jy-center {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #0a0c10;
}
.jy-monitor-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 14px 18px 8px;
  position: relative;
  background: #0a0c10;
}
.jy-monitor-canvas {
  position: relative;
  height: 100%;
  max-width: 100%;
  background: #000;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.65);
  border: 1px solid rgba(255, 255, 255, 0.06);
}
.jy-video-layer {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  opacity: 0;
  pointer-events: none;
}
.jy-video-layer.visible { opacity: 1; }
.jy-fade-layer {
  position: absolute;
  inset: 0;
  background: #000;
  pointer-events: none;
  transition: opacity 0.04s linear;
}
.jy-monitor-hud {
  position: absolute;
  top: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 5px;
  z-index: 4;
}
.jy-hud-pill {
  font-size: 10.5px;
  padding: 2px 7px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.65);
  color: #e2e8f0;
  backdrop-filter: blur(4px);
}
.jy-hud-pill.is-duck { background: rgba(16, 185, 129, 0.78); color: #fff; font-weight: 600; }
.jy-hud-fs-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.jy-hud-fs-btn:hover { background: rgba(34, 211, 238, 0.85); color: #000; }

/* 1:1 实时字幕层（匹配 FFmpeg ASS 预设与安全区） */
.jy-sub-overlay {
  position: absolute;
  left: 6%;
  right: 6%;
  text-align: center;
  z-index: 3;
  display: flex;
  justify-content: center;
}
.jy-sub-overlay.is-portrait { bottom: 15.5%; }
.jy-sub-overlay.is-landscape { bottom: 7%; }
.jy-sub-caption {
  display: inline-block;
  padding: 2px 8px;
  font-size: clamp(14px, 2.2vh, 24px);
  line-height: 1.3;
  font-weight: 700;
  color: #fff;
  cursor: text;
  user-select: text;
}
.jy-sub-overlay.preset-comic_cinema .jy-sub-caption {
  text-shadow:
    -2px -2px 0 #0d0d0d, 2px -2px 0 #0d0d0d, -2px 2px 0 #0d0d0d, 2px 2px 0 #0d0d0d,
    0 2px 6px rgba(0, 0, 0, 0.85);
}
.jy-sub-overlay.preset-drama_karaoke .jy-sub-caption {
  font-size: clamp(15px, 2.5vh, 26px);
  text-shadow:
    -2px -2px 0 #101010, 2px -2px 0 #101010, -2px 2px 0 #101010, 2px 2px 0 #101010,
    0 3px 8px rgba(0, 0, 0, 0.9);
}
.jy-k-char { color: #ffffff; transition: color 0.06s; }
.jy-k-char.lit { color: #ffd938; }
.jy-sub-overlay.preset-clean_minimal .jy-sub-caption {
  font-weight: 500;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
}
.jy-inline-sub-input {
  width: 90%;
  text-align: center;
  background: rgba(13, 15, 20, 0.88);
  color: #fff;
  border: 1px solid #22d3ee;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 15px;
  font-weight: 600;
  outline: none;
}

.jy-transport {
  height: 44px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  background: #12151e;
  border-top: 1px solid #1e2331;
}
.jy-transport-left, .jy-transport-center, .jy-transport-right { display: flex; align-items: center; gap: 6px; }
.jy-tc-now { color: #22d3ee; font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.jy-tc-sep, .jy-tc-total { color: #64748b; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.jy-play-btn {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: none;
  background: #f8fafc;
  color: #0d0f14;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.jy-play-btn:hover { background: #22d3ee; }

/* 右栏：属性面板 */
.jy-right {
  width: 288px;
  flex-shrink: 0;
  background: #12151e;
  border-left: 1px solid #222736;
  overflow-y: auto;
  padding: 12px;
}
.jy-insp { display: flex; flex-direction: column; gap: 12px; }
.jy-insp-title { display: flex; align-items: center; justify-content: space-between; font-size: 13px; font-weight: 700; color: #f8fafc; }
.jy-verdict-tag { font-size: 10px; padding: 2px 6px; border-radius: 4px; background: rgba(16, 185, 129, 0.16); color: #34d399; }
.jy-verdict-tag.v-bad_take { background: rgba(239, 68, 68, 0.18); color: #f87171; }
.jy-qa-box { font-size: 11.5px; line-height: 1.5; padding: 8px; border-radius: 7px; background: rgba(34, 211, 238, 0.08); border: 1px solid rgba(34, 211, 238, 0.22); color: #bae6fd; }
.jy-field { display: flex; flex-direction: column; gap: 6px; font-size: 11.5px; color: #cbd5e1; }
.jy-field-row { display: flex; align-items: center; justify-content: space-between; }
.jy-source-bar { position: relative; height: 8px; border-radius: 4px; background: #1e2433; overflow: hidden; }
.jy-source-active { position: absolute; top: 0; bottom: 0; background: #22d3ee; border-radius: 4px; }
.jy-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.jy-num-field { display: flex; flex-direction: column; gap: 3px; font-size: 10.5px; color: #94a3b8; }
.jy-num-field input, .jy-input, .jy-textarea {
  width: 100%;
  background: #1a1f2d;
  border: 1px solid #2c3347;
  border-radius: 6px;
  color: #f1f5f9;
  padding: 5px 7px;
  font-size: 11.5px;
  outline: none;
}
.jy-num-field input:focus, .jy-input:focus, .jy-textarea:focus { border-color: #22d3ee; }
.jy-preset-chips { display: flex; gap: 4px; flex-wrap: wrap; }
.jy-chip { padding: 2px 7px; font-size: 10.5px; border-radius: 4px; border: 1px solid #2c3347; background: #1a1f2d; color: #94a3b8; cursor: pointer; }
.jy-chip.on { background: #22d3ee; border-color: #22d3ee; color: #0a0c10; font-weight: 700; }
.jy-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 11.5px; color: #e2e8f0; }

/* 下半区：多轨时间轴 */
.jy-timeline-deck {
  height: 278px;
  flex-shrink: 0;
  background: #10131b;
  border-top: 1px solid #242938;
  display: flex;
  flex-direction: column;
}
.jy-tl-tools {
  height: 36px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  border-bottom: 1px solid #1e2331;
  background: #141720;
}
.jy-tl-tools-left, .jy-tl-tools-right { display: flex; align-items: center; gap: 6px; }
.jy-zoom-range { width: 96px; accent-color: #22d3ee; }

.jy-tl-scroll {
  flex: 1;
  overflow: auto;
  position: relative;
}
.jy-tl-canvas {
  position: relative;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  padding-bottom: 14px;
}

.jy-ruler-row, .jy-lane-row {
  display: flex;
  align-items: stretch;
  border-bottom: 1px solid #1a1f2d;
}
.jy-ruler-row { height: 24px; background: #131620; position: sticky; top: 0; z-index: 5; }
.jy-lane-head {
  width: 54px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 10px;
  font-weight: 700;
  color: #64748b;
  background: #131620;
  border-right: 1px solid #222736;
  position: sticky;
  left: 0;
  z-index: 6;
}
.jy-ruler-track { position: relative; flex: 1; cursor: ew-resize; }
.jy-ruler-tick {
  position: absolute;
  top: 0;
  bottom: 0;
  border-left: 1px solid #2c3347;
  padding-left: 4px;
  font-size: 9.5px;
  color: #64748b;
  display: flex;
  align-items: center;
  pointer-events: none;
}

/* 红色可拖拽播放指针 */
.jy-playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 14px;
  margin-left: -7px;
  z-index: 12;
  cursor: ew-resize;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.jy-playhead-cap {
  width: 12px;
  height: 14px;
  background: #f43f5e;
  clip-path: polygon(0 0, 100% 0, 100% 60%, 50% 100%, 0 60%);
  flex-shrink: 0;
}
.jy-playhead-line {
  width: 2px;
  flex: 1;
  background: #f43f5e;
  box-shadow: 0 0 8px rgba(244, 63, 94, 0.7);
}

/* 轨道高度 */
.jy-lane-v1 { height: 74px; }
.jy-lane-sub { height: 42px; }
.jy-lane-bgm { height: 44px; }
.jy-lane-sfx { height: 40px; }
.jy-lane-track { position: relative; flex: 1; background: #0e1118; }

.jy-block {
  position: absolute;
  top: 5px;
  bottom: 5px;
  border-radius: 6px;
  overflow: hidden;
  border: 1.5px solid transparent;
  cursor: pointer;
}
.jy-block.active { border-color: #22d3ee !important; box-shadow: 0 0 0 1px rgba(34, 211, 238, 0.45); z-index: 4; }

.jy-block-v1 {
  background: #172338;
  border-color: rgba(56, 189, 248, 0.42);
}
.jy-block-v1.is-bad { border-color: #ef4444; background: #2c161b; }
.jy-v1-thumb-bg {
  position: absolute;
  inset: 0;
  background-repeat: repeat-x;
  background-size: auto 100%;
  opacity: 0.34;
  pointer-events: none;
}
.jy-v1-wave {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  width: 100%;
  height: 28px;
  pointer-events: none;
}
.jy-v1-meta {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  font-size: 10.5px;
  color: #f8fafc;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
  pointer-events: none;
}
.jy-tag-mini { font-size: 9.5px; padding: 0 4px; border-radius: 3px; background: rgba(0, 0, 0, 0.55); color: #67e8f9; }

.jy-block-sub {
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(245, 158, 11, 0.55);
  display: flex;
  align-items: center;
  padding: 0 8px;
  font-size: 11px;
  color: #fef3c7;
  cursor: grab;
}
.jy-block-bgm {
  background: rgba(16, 185, 129, 0.22);
  border-color: rgba(16, 185, 129, 0.55);
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 8px;
  font-size: 11px;
  color: #d1fae5;
  cursor: grab;
}
.jy-bgm-vol { margin-left: auto; font-size: 9.5px; opacity: 0.8; }
.jy-block-sfx {
  background: linear-gradient(180deg, rgba(245, 158, 11, 0.32), rgba(217, 119, 6, 0.24));
  border-color: rgba(251, 191, 36, 0.55);
  color: #fef3c7;
  padding: 0 8px;
  gap: 5px;
  font-size: 11px;
}
.jy-block-sfx.active {
  border-color: #fbbf24;
  box-shadow: 0 0 0 1px #fbbf24;
}

/* 片段左右拖拽裁切把手 */
.jy-trim-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 7px;
  cursor: ew-resize;
  z-index: 5;
  transition: background 0.12s;
}
.jy-trim-handle.is-left { left: 0; }
.jy-trim-handle.is-right { right: 0; }
.jy-trim-handle:hover, .jy-block.active .jy-trim-handle {
  background: rgba(34, 211, 238, 0.72);
}

.jy-dim { color: #64748b; }
.jy-hint-sm { font-size: 11px; line-height: 1.5; margin: 4px 0 0; }
.jy-empty-hint { font-size: 11.5px; text-align: center; padding: 16px 0; }
.jy-hidden { display: none; }

/* 新增：闪白/暗角叠加层、关键帧编辑区与时间轴菱形节点 */
.jy-flash-layer {
  position: absolute;
  inset: 0;
  background: #ffffff;
  pointer-events: none;
  z-index: 4;
}
.jy-vignette-layer {
  position: absolute;
  inset: 0;
  background: radial-gradient(ellipse at center, transparent 42%, rgba(0, 0, 0, 0.85) 100%);
  pointer-events: none;
  z-index: 3;
}
.jy-kf-box {
  padding: 8px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(148, 163, 184, 0.14);
}
.jy-btn.is-kf-add {
  background: rgba(250, 204, 21, 0.14);
  border-color: rgba(250, 204, 21, 0.4);
  color: #fde047;
}
.jy-kf-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.jy-kf-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 10px;
  border: 1px solid rgba(250, 204, 21, 0.3);
  background: rgba(250, 204, 21, 0.08);
  color: #fef08a;
  cursor: pointer;
}
.jy-kf-pill.on {
  background: #eab308;
  border-color: #eab308;
  color: #0f172a;
  font-weight: 700;
}
.jy-kf-editor {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed rgba(148, 163, 184, 0.18);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.jy-kf-slider {
  display: grid;
  grid-template-columns: 44px 1fr 40px;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: #cbd5e1;
}
.jy-chip.is-danger {
  border-color: rgba(239, 68, 68, 0.35);
  color: #fca5a5;
}
.jy-tag-mini.is-warn { color: #fbbf24; }
.jy-tag-mini.is-kf { color: #fde047; }
.jy-v1-kf-dot {
  position: absolute;
  bottom: 4px;
  width: 8px;
  height: 8px;
  transform: translateX(-50%) rotate(45deg);
  background: #facc15;
  border: 1px solid #0f172a;
  padding: 0;
  cursor: pointer;
  z-index: 6;
}
.jy-v1-kf-dot:hover {
  transform: translateX(-50%) rotate(45deg) scale(1.3);
}
</style>
