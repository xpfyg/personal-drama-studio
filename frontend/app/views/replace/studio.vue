<template>
  <ReplaceTranslateWorkspace
    v-if="project?.project_type === 'video_translate'"
    :project="project"
    :episodes="episodes"
    :active-episode="activeEpisode"
    :dubs="dubs"
    :library-assets="libraryAssets"
    :creating-episode="creatingEpisode"
    @reload="epId => loadProject(false, epId)"
    @select-episode="onSelectEpisode"
    @create-episode="handleCreateEpisode"
    @rename-episode="handleRenameEpisode"
    @delete-episode="handleDeleteEpisode"
    @cancel-job="handleCancelJob"
  />
  <div v-else class="studio-shell">
    <ReplaceStepBar
      :project="project"
      v-model:active-step="activeStep"
      :steps="stepItems"
      @open-settings="showSettings = true"
    />

    <!-- 多集切换栏（全剧共享角色与场景定妆库，新集 AI 识别自动复用） -->
    <div v-if="episodes.length" class="episode-bar">
      <div class="ep-tabs">
        <span class="ep-bar-label">剧集：</span>
        <div
          v-for="ep in episodes"
          :key="ep.id"
          class="ep-tab"
          :class="{ active: ep.id === activeEpisodeId }"
          @click="onSelectEpisode(ep.id)"
        >
          <span class="ep-title" @dblclick.stop="handleRenameEpisode(ep)">{{ ep.title }}</span>
          <span class="ep-meta">
            {{ ep.segment_count ? `${ep.segment_count}段` : (ep.source_path ? '待切镜' : '待传片') }}
          </span>
          <span v-if="ep.export_path" class="ep-done" title="本集已导出成片">✓</span>
          <button
            v-if="ep.id === activeEpisodeId && episodes.length > 1"
            type="button"
            class="ep-del"
            title="删除本集（不删除全剧共享角色库）"
            @click.stop="handleDeleteEpisode(ep)"
          >
            ×
          </button>
        </div>
        <button type="button" class="ep-add-btn" :disabled="creatingEpisode" @click="handleCreateEpisode">
          <Plus :size="13" />
          {{ creatingEpisode ? '新建中…' : '新增一集' }}
        </button>
      </div>
      <div class="ep-reuse-hint" title="全剧各集共享角色、服装与商品道具定妆，后续集数 AI 识别将自动复用">
        全剧共享：已配角色 <strong>{{ configuredCharCount }}</strong> 人 · 服装道具 <strong>{{ configuredItemCount }}</strong> 件（跨集自动复用）
      </div>
    </div>

    <!-- 后台作业进度横幅 -->
    <div v-if="project?.job && project.job.status === 'running'" class="job-banner">
      <Loader2 :size="14" class="spin" />
      <span>{{ project.job.message }}</span>
      <span class="job-pct">{{ project.job.progress }}%</span>
      <button type="button" class="banner-btn" @click="handleCancelJob">取消 / 重置</button>
    </div>
    <div v-else-if="project?.job && project.job.status === 'failed'" class="job-banner err">
      <span>{{ project.job.message }}{{ project.job.error ? `：${project.job.error}` : '' }}</span>
      <div class="banner-actions">
        <button
          v-if="project.job.type === 'detect'"
          type="button"
          class="banner-btn"
          @click="handleDetect"
        >
          重试识别
        </button>
        <button type="button" class="banner-btn" @click="handleCancelJob">关闭</button>
      </div>
    </div>

    <div class="studio-body">
      <!-- 左侧分段队列 -->
      <ReplaceSegmentList
        :segments="segments"
        :characters="characters"
        :items="items"
        :takes="takes"
        :active-segment-id="activeSegmentId"
        :selected-ids="selectedIds"
        @select="onSelectSegment"
        @toggle-check="toggleCheck"
        @select-all="selectAll"
        @select-undetected="selectUndetected"
        @select-pending="selectPending"
        @clear-select="selectedIds = new Set()"
      />

      <!-- 中间播放对比 + 底部分段时间轴 -->
      <section class="studio-center">
        <ReplaceComparePlayer
          ref="playerRef"
          :project="project"
          :segment="activeSegment"
          :characters="characters"
          :items="items"
          :preview-video-take="activePreviewVideoTake"
          :redetecting="redetectingSeg"
          @patch-segment="handlePatchSegment"
          @draw-character="handleDrawCharacter"
          @draw-item="handleDrawItem"
          @redetect-segment="handleRedetectSegment"
          @time-change="sec => { playerTimeSec = sec }"
        />
        <ReplaceTimelineBar
          :segments="segments"
          :total-duration="project?.duration_sec || 0"
          :active-segment-id="activeSegmentId"
          :playhead-time="playerTimeSec"
          :saving="savingCuts"
          :splitting="splittingSeg"
          @select="onSelectSegment"
          @save-cuts="handleSaveCuts"
          @split-sub-shots="handleSplitSubShots"
          @split-at-time="handleSplitAtTime"
        />
      </section>

      <!-- 右侧按步骤切换的属性面板 -->
      <aside class="studio-inspector">
        <!-- 步骤 ①：素材上传、音轨导入与智能分镜 -->
        <div v-if="activeStep === 1" class="panel-stack">
          <h4 class="panel-title">① {{ activeEpisode?.title || '第 1 集' }} · 素材、音轨与分镜</h4>
          <label class="upload-zone" :class="{ busy: uploading }">
            <UploadCloud :size="24" />
            <span>{{ uploading ? `正在流式上传… ${uploadPct}%` : (project?.source_path ? `重新上传 ${activeEpisode?.title || '本集'} 原片（最大 2GB）` : `点击选择 ${activeEpisode?.title || '本集'} 原片 MP4 / MOV（上限 2GB）`) }}</span>
            <input type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm" hidden :disabled="uploading" @change="onUploadSource" />
          </label>

          <div v-if="project?.source_path" class="spec-card">
            <div>时长：<strong>{{ formatSec(project.duration_sec) }}</strong></div>
            <div>规格：{{ project.width }}×{{ project.height }} · {{ project.fps }}fps · {{ project.aspect_ratio }}</div>
            <div v-if="activeEpisode?.episode_genre_and_tone" class="genre-line">
              题材影调：<strong>{{ activeEpisode.episode_genre_and_tone }}</strong>
            </div>
          </div>

          <!-- 译制音轨 / 干声 / BGM / 字幕导入（支撑模式 A 音色自动切片 & 模式 B 音轨锁定） -->
          <div v-if="activeEpisode" class="audio-import-card">
            <div class="audio-card-head">
              <strong>🎙 译制音轨与台词导入（分镜复刻输入）</strong>
              <span v-if="activeEpisode.dub_cues?.length" class="mini-badge ok">{{ activeEpisode.dub_cues.length }} 句台词</span>
            </div>
            <div class="audio-upload-grid">
              <label class="mini-upload-btn" :class="{ ready: Boolean(activeEpisode.dubbed_audio_path) }">
                <span>{{ activeEpisode.dubbed_audio_path ? '✓ 已传译制混音' : '+ 译制混音轨' }}</span>
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" hidden @change="e => onUploadEpAudio('dubbed_audio', e)" />
              </label>
              <label class="mini-upload-btn" :class="{ ready: Boolean(activeEpisode.dry_vocal_path) }">
                <span>{{ activeEpisode.dry_vocal_path ? '✓ 已传纯配音干声' : '+ 配音干声(切音色)' }}</span>
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" hidden @change="e => onUploadEpAudio('dry_vocal', e)" />
              </label>
              <label class="mini-upload-btn" :class="{ ready: Boolean(activeEpisode.bgm_audio_path) }">
                <span>{{ activeEpisode.bgm_audio_path ? '✓ 已传纯净BGM' : '+ 纯净BGM(闪避铺底)' }}</span>
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" hidden @change="e => onUploadEpAudio('bgm_audio', e)" />
              </label>
              <label class="mini-upload-btn" :class="{ ready: Boolean(activeEpisode.dub_cues?.length) }">
                <span>{{ activeEpisode.dub_cues?.length ? `✓ 字幕/报告(${activeEpisode.dub_cues.length})` : '+ SRT / 译制JSON' }}</span>
                <input type="file" accept=".srt,.json,application/json,text/plain" hidden @change="e => onUploadEpAudio('cues', e)" />
              </label>
            </div>
            <div class="audio-helper-row" v-if="(activeEpisode.dubbed_audio_path || activeEpisode.dry_vocal_path) && !activeEpisode.dub_cues?.length">
              <button
                type="button"
                class="mini-btn full-mini"
                :disabled="transcribingDub"
                @click="handleTranscribeDub"
              >
                {{ transcribingDub ? 'AI 转写对齐中…' : '无字幕？AI 自动听音转写台词时间轴' }}
              </button>
            </div>
          </div>

          <!-- 音频演绎模式选择（模式 A 默认） -->
          <div class="field-group">
            <label>音频与口型演绎模式</label>
            <div class="mode-grid">
              <button
                type="button"
                class="mode-card"
                :class="{ on: (project?.settings?.audioOutputMode || 'native_voice') === 'native_voice' }"
                @click="updateSettings({ audioOutputMode: 'native_voice' })"
              >
                <strong>模式 A · 原生音色克隆（推荐）</strong>
                <span>HappyWan 按角色音色直接说台词+拟音，口型物理咬合</span>
              </button>
              <button
                type="button"
                class="mode-card"
                :class="{ on: project?.settings?.audioOutputMode === 'external_dub_sync' }"
                @click="updateSettings({ audioOutputMode: 'external_dub_sync' })"
              >
                <strong>模式 B · 外部译制音轨锁定</strong>
                <span>模型静音出画，导出时精确铺回已定稿译制混音轨</span>
              </button>
            </div>
            <label
              v-if="(project?.settings?.audioOutputMode || 'native_voice') === 'native_voice'"
              class="switch-row"
              style="margin-top: 6px"
            >
              <input
                type="checkbox"
                :checked="project?.settings?.mixOriginalBgm !== false"
                @change="e => updateSettings({ mixOriginalBgm: (e.target as HTMLInputElement).checked })"
              />
              <span>成片导出时将无声人声剥离 BGM 侧链闪避铺底</span>
            </label>
          </div>

          <div class="field-group">
            <label>分镜切段策略（自动黑场转场吸附）</label>
            <div class="mode-grid">
              <button
                type="button"
                class="mode-card"
                :class="{ on: segmentMode === 'merged' }"
                @click="segmentMode = 'merged'"
              >
                <strong>同场景 10–15s 分镜（推荐）</strong>
                <span>保留全部子镜头切点，黑场吸附杜绝跨场景串镜</span>
              </button>
              <button
                type="button"
                class="mode-card"
                :class="{ on: segmentMode === 'per_shot' }"
                @click="segmentMode = 'per_shot'"
              >
                <strong>逐镜头精细切分</strong>
                <span>一镜一段，适合高难度单镜动作精修</span>
              </button>
            </div>
          </div>

          <div class="field-group">
            <label>
              {{ segmentMode === 'merged' ? '目标分段时长上限（推荐 10–15s，可调 6–25s）' : '单镜头最大拆分上限（HappyWan 2–45s）' }}
            </label>
            <div class="range-row">
              <input v-model.number="maxSegSec" type="range" min="4" max="30" step="1" />
              <span>{{ maxSegSec }}s</span>
            </div>
          </div>

          <div class="field-group">
            <label>切镜检测灵敏度（越小切得越细，默认 0.22）</label>
            <div class="range-row">
              <input v-model.number="sceneThreshold" type="range" min="0.12" max="0.45" step="0.02" />
              <span>{{ sceneThreshold.toFixed(2) }}</span>
            </div>
          </div>

          <button
            class="btn btn-primary full-btn"
            :disabled="!project?.source_path || isJobRunning"
            @click="handleAnalyze"
          >
            <Scissors :size="15" />
            智能切镜（黑场吸附 + 子镜头骨架）
          </button>

          <button
            class="btn btn-secondary full-btn"
            :disabled="!segments.length || isJobRunning || selectedSegmentIdList.length === 0"
            @click="handleDetect"
          >
            <ScanFace :size="15" />
            <template v-if="!segments.length">多模态音画拉片与选角建档</template>
            <template v-else-if="selectedSegmentIdList.length === 0">请先在左侧勾选要拉片的分段</template>
            <template v-else-if="selectedSegmentIdList.length === segments.length">
              多模态音画拉片（全部 {{ segments.length }} 段）
            </template>
            <template v-else>
              多模态音画拉片（{{ selectedSegmentIdList.length }} / {{ segments.length }} 段）
            </template>
          </button>

          <p class="panel-note">
            提示：多模态拉片会联合听音频与看分镜帧，自动输出 7 维导演分镜拆解、识别题材影调与跨场换装需求。
          </p>
        </div>

        <!-- 步骤 ②：选角、音色、场景母版与资产矩阵 -->
        <div v-else-if="activeStep === 2" class="panel-stack">
          <h4 class="panel-title">② 选角 · 音色 · 资产矩阵</h4>

          <div class="asset-matrix-banner">
            <div class="asset-matrix-stats">
              <span>场景母版 <strong>{{ readySceneMasterCount }}/{{ scenes.length }}</strong></span>
              <span>·</span>
              <span>开场锚点图1 <strong>{{ readyAnchorCount }}/{{ segments.length }}</strong></span>
              <span>·</span>
              <span>音色 <strong>{{ voiceReadyCharCount }}/{{ characters.length }}</strong></span>
            </div>
            <button
              class="btn btn-primary full-btn"
              :disabled="!segments.length || isJobRunning"
              @click="handlePrepareAssets(false)"
            >
              <Sparkles :size="15" />
              一键准备视觉与音色资产矩阵
            </button>
            <p class="asset-matrix-tip">
              自动并行生成：本土化空景母版 + 场次适配服装定妆图 + 每段开场构图锚点图（图1）+ 干声角色音色切片。
            </p>
          </div>

          <ReplaceCastScenePanel
            :project-id="projectId"
            :active-episode-id="activeEpisodeId"
            :characters="characters"
            :items="items"
            :scenes="scenes"
            :segment="activeSegment"
            :library-assets="libraryAssets"
            :redetecting="redetectingSeg"
            @refresh="loadProject(false)"
            @add-character="handleAddCharacter"
            @delete-character="handleDeleteCharacter"
            @add-item="handleAddItem"
            @delete-item="handleDeleteItem"
            @add-scene="handleAddScene"
            @delete-scene="handleDeleteScene"
            @patch-segment="handlePatchSegment"
            @redetect-segment="handleRedetectSegment"
            @seek-to-time="sec => playerRef?.seekTo(sec)"
            @jump-to-appearance="handleJumpToAppearance"
          />
        </div>

        <!-- 步骤 ③：导演分镜提示词、HappyWan 全模态参考生成与单段重抽 -->
        <div v-else-if="activeStep === 3" class="panel-stack">
          <h4 class="panel-title">③ HappyWan 全模态参考分镜复刻</h4>

          <div class="field-group">
            <label>HappyWan 视频模型（reference 单向输出计费）</label>
            <select
              class="mini-select"
              :value="project?.settings?.videoConfigId || ''"
              @change="e => updateSettings({ videoConfigId: Number((e.target as HTMLSelectElement).value) || null })"
            >
              <option value="">自动选用已启用的 HappyWan 配置</option>
              <option v-for="cfg in libraryAssets.happywan_configs" :key="cfg.id" :value="cfg.id">
                {{ cfg.name }} ({{ cfg.model }}){{ cfg.is_active ? ' · 已启用' : '' }}
              </option>
            </select>
          </div>

          <!-- 当前段开场构图锚点（图1）与 7 维导演拉片摘要 -->
          <div v-if="activeSegment" class="anchor-card">
            <div class="anchor-head">
              <strong>分段 #{{ activeSegment.idx }} 开场构图锚点（图1）</strong>
              <button
                type="button"
                class="mini-btn"
                :disabled="generatingAnchorSegId === activeSegment.id || Boolean(activeSegment.opening_anchor_task_id)"
                @click="handleGenerateOpeningAnchor(activeSegment.id)"
              >
                {{ generatingAnchorSegId === activeSegment.id || activeSegment.opening_anchor_task_id ? '合成中…' : (activeSegment.opening_anchor_path ? '重绘锚点图1' : '生成锚点图1') }}
              </button>
            </div>
            <div class="anchor-body">
              <div
                v-if="activeSegment.opening_anchor_path"
                class="anchor-img-wrap"
                title="点击放大查看开场锚点图1"
                @click="studioLightboxItem = { kind: 'image', src: activeSegment.opening_anchor_path, title: `分段 #${activeSegment.idx} 开场构图锚点（图1）` }"
              >
                <img :src="mediaUrl(activeSegment.opening_anchor_path)" class="anchor-thumb" />
              </div>
              <div v-else class="anchor-empty">尚未生成开场锚点图（建议先在步骤 ② 一键准备资产矩阵或点击右上角生成）</div>
              <div class="anchor-plan-meta" v-if="activeSegment.director_plan">
                <div><strong>7维导演拉片已就绪</strong> · {{ activeSegment.director_plan.subShots?.length || 1 }} 镜 {{ activeSegment.director_plan.audioUsed ? '· 🎧音画联合' : '' }}</div>
                <div class="muted-small" v-if="activeSegment.director_plan.sceneSummary">{{ activeSegment.director_plan.sceneSummary }}</div>
                <div class="muted-small" v-if="activeSegment.director_plan.wardrobeNeeds?.some((w: any) => !w.compatible)">
                  👗 已触发场景换装适配：{{ activeSegment.director_plan.wardrobeNeeds.filter((w: any) => !w.compatible).map((w: any) => `${w.characterName}(${w.lookLabel})`).join('、') }}
                </div>
              </div>
              <div v-else class="anchor-plan-meta muted-small">
                尚未执行 7 维导演拉片（可点击上方步骤 ①「多模态音画拉片」）
              </div>
            </div>
          </div>

          <div v-if="activeSegment" class="field-group">
            <label>片段 #{{ activeSegment.idx }} 导演补充指示 / 单段重抽修正要求</label>
            <textarea
              :value="activeSegment.prompt_extra"
              rows="2"
              class="field-textarea"
              placeholder="例如：镜头2反打女主微抬下巴保持冷漠眼神，不要微笑"
              @blur="e => handlePatchSegment(activeSegment.id, { prompt_extra: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="prompt-toolbar-row">
              <button class="link-btn" @click="loadPromptPreview">查看/编辑 HappyWan 完整分镜脚本</button>
              <button
                v-if="activeSegment.compiled_prompt_override"
                class="link-btn warn-link"
                @click="handlePatchSegment(activeSegment.id, { compiled_prompt_override: '' }); promptPreviewText = ''"
              >
                恢复自动编译
              </button>
            </div>
            <div v-if="promptPreviewMeta" class="ref-badges-row">
              <span v-for="rf in promptPreviewMeta.referenceLabels || []" :key="`${rf.tag}-${rf.label}`" class="ref-pill" :class="rf.kind">
                {{ rf.tag }} {{ rf.label }}
              </span>
            </div>
            <template v-if="promptPreviewOpen">
              <textarea
                v-model="promptEditDraft"
                rows="9"
                class="field-textarea mono-prompt"
              />
              <div class="btn-row" style="margin-top: 4px">
                <button class="mini-btn" @click="saveCompiledPromptOverride">保存自定义脚本</button>
                <button class="mini-btn" @click="promptPreviewOpen = false">收起</button>
              </div>
            </template>
          </div>

          <div class="btn-row">
            <button
              class="btn btn-primary"
              :disabled="!activeSegment"
              @click="openSubmitConfirm([activeSegment.id])"
            >
              生成/重抽当前段
            </button>
            <button
              class="btn btn-secondary"
              :disabled="selectedIds.size === 0"
              @click="openSubmitConfirm(Array.from(selectedIds))"
            >
              批量生成勾选 ({{ selectedIds.size }})
            </button>
          </div>

          <div v-if="activeSegment" class="take-list">
            <div class="sub-head">片段 #{{ activeSegment.idx }} 分镜复刻版本 ({{ activeVideoTakes.length }})</div>
            <div v-if="!activeVideoTakes.length" class="empty-mini">暂无已生成的分镜视频版本</div>
            <div
              v-for="tk in activeVideoTakes"
              :key="tk.id"
              class="take-card"
              :class="{ adopted: activeSegment.adopted_video_take_id === tk.id }"
              @click="previewVideoTakeId = tk.id"
            >
              <div class="take-info">
                <div class="take-title">
                  Take #{{ tk.id }} · {{ takeStatusLabel(tk.status) }}
                  <span v-if="tk.actual_duration_sec" class="dur-mini">{{ tk.actual_duration_sec.toFixed(2) }}s</span>
                </div>
                <div v-if="tk.error_msg" class="take-err">{{ tk.error_msg }}</div>

                <div v-if="tk.qa" class="qa-card">
                  <div class="qa-score">
                    6格并排 QA：<strong>{{ tk.qa.score }}/10</strong>（身份 {{ tk.qa.identityScore }} · 分镜 {{ tk.qa.motionFidelityScore }} · 质感 {{ tk.qa.lightingBlendScore }}）
                  </div>
                  <div class="qa-sum">{{ tk.qa.summary }}</div>
                  <ul v-if="tk.qa.issues?.length" class="qa-issues">
                    <li v-for="(iss, idx) in tk.qa.issues" :key="idx">{{ iss }}</li>
                  </ul>
                </div>

                <div class="take-actions" v-if="tk.status === 'completed' || tk.status === 'mismatch'">
                  <button
                    v-if="activeSegment.adopted_video_take_id !== tk.id"
                    class="mini-btn"
                    @click.stop="handleAdoptTake(tk.id, tk.status === 'mismatch')"
                  >{{ tk.status === 'mismatch' ? '强制采用' : '采用此版' }}</button>
                  <button
                    v-else
                    class="mini-btn"
                    @click.stop="handleUnadoptTake(tk.id)"
                  >回退原片</button>
                  <button
                    class="mini-btn"
                    :disabled="qaRunningId === tk.id"
                    @click.stop="handleRunQa(tk.id)"
                  >{{ qaRunningId === tk.id ? '质检中…' : '6格并排 QA' }}</button>
                  <button
                    class="mini-btn"
                    @click.stop="handleQuickReroll(activeSegment.id, tk.qa?.issues?.join('；'))"
                  >单段重抽</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 步骤 ④：拼接混音与成片导出 -->
        <div v-else class="panel-stack">
          <h4 class="panel-title">④ 拼接混音与验收导出</h4>
          <div class="spec-card">
            <div>总分段数：<strong>{{ segments.length }}</strong></div>
            <div>已采用复刻版：<strong>{{ adoptedCount }}</strong> 段</div>
            <div>自动回退原片：<strong>{{ Math.max(0, segments.length - adoptedCount) }}</strong> 段</div>
            <div>
              音轨策略：<strong>{{ (project?.settings?.audioOutputMode || 'native_voice') === 'native_voice' ? (project?.settings?.mixOriginalBgm !== false && activeEpisode?.bgm_audio_path ? '模式 A · 原生克隆语音 + BGM 闪避铺底' : '模式 A · HappyWan 原生克隆语音 + 拟音') : '模式 B · 外部译制音轨精准铺回' }}</strong>
            </div>
          </div>

          <label class="switch-row">
            <input v-model="includeZip" type="checkbox" />
            <span>同时打包导出每段独立视频 + 锚点图 + 提示词总表 ZIP</span>
          </label>

          <button
            class="btn btn-primary full-btn"
            :disabled="!segments.length || isJobRunning"
            @click="handleExport"
          >
            <Download :size="15" />
            合成并导出成片 MP4
          </button>

          <div v-if="project?.export_path" class="export-result">
            <div class="sub-head">最新导出成片</div>
            <video :src="mediaUrl(project.export_path)" controls class="export-video" />
            <div class="btn-row">
              <a :href="mediaUrl(project.export_path)" download class="btn btn-primary btn-sm">下载成片 MP4</a>
              <a v-if="project.export_zip_path" :href="mediaUrl(project.export_zip_path)" download class="btn btn-secondary btn-sm">下载完整交付包 ZIP</a>
            </div>
          </div>
        </div>
      </aside>
    </div>

    <!-- 提交 HappyWan 费用确认弹窗 -->
    <ReplaceSubmitConfirmModal
      :open="confirmOpen"
      :estimate="estimateData"
      :submitting="submittingVideo"
      @close="confirmOpen = false"
      @confirm="confirmSubmitVideo"
    />

    <!-- 参数设置弹窗 -->
    <div v-if="showSettings" class="modal-mask" @click.self="showSettings = false">
      <div class="modal-box">
        <h3>分镜复刻工作台参数设置</h3>
        <div class="field-group">
          <label>目标本土化定位</label>
          <input
            class="field-input"
            :value="project?.settings?.targetLocale || '欧美真人短剧（好莱坞电影质感）'"
            @blur="e => updateSettings({ targetLocale: (e.target as HTMLInputElement).value })"
          />
        </div>
        <div class="field-group">
          <label>目标对白语种</label>
          <input
            class="field-input"
            :value="project?.settings?.targetLanguage || 'English'"
            @blur="e => updateSettings({ targetLanguage: (e.target as HTMLInputElement).value })"
          />
        </div>
        <div class="field-group">
          <label>自定义画面质感覆盖（留空则自动跟随多模态识别出的原片题材影调）</label>
          <input
            class="field-input"
            placeholder="留空自动顺应各题材（都市/荒岛/古装/悬疑…）"
            :value="project?.settings?.sceneStyle || ''"
            @blur="e => updateSettings({ sceneStyle: (e.target as HTMLInputElement).value })"
          />
        </div>
        <div class="field-group">
          <label>分辨率档位（HappyWan）</label>
          <select
            class="mini-select"
            :value="project?.settings?.resolution || '720P'"
            @change="e => updateSettings({ resolution: (e.target as HTMLSelectElement).value })"
          >
            <option value="480P">480P</option>
            <option value="720P">720P（推荐）</option>
            <option value="1080P">1080P</option>
          </select>
        </div>
        <div class="field-group">
          <label>后台并发生成上限（1–8，默认 4）</label>
          <input
            type="number"
            min="1"
            max="8"
            class="field-input"
            :value="project?.settings?.concurrency || 4"
            @change="e => updateSettings({ concurrency: Number((e.target as HTMLInputElement).value) || 4 })"
          />
        </div>
        <label class="switch-row">
          <input
            type="checkbox"
            :checked="project?.settings?.autoAdaptCostumes !== false"
            @change="e => updateSettings({ autoAdaptCostumes: (e.target as HTMLInputElement).checked })"
          />
          <span>自动合成场次适配服装定妆图（如卧室睡衣 / 荒岛求生装 / 露腿及膝裙）</span>
        </label>
        <label class="switch-row" style="margin-top: 6px">
          <input
            type="checkbox"
            :checked="project?.settings?.autoOpeningAnchor !== false"
            @change="e => updateSettings({ autoOpeningAnchor: (e.target as HTMLInputElement).checked })"
          />
          <span>自动合成每段开场构图锚点图（图1）锁定首镜机位与站位</span>
        </label>
        <div class="modal-actions">
          <button class="btn btn-primary" @click="showSettings = false">完成</button>
        </div>
      </div>
    </div>

    <!-- 关键帧缩略图放大灯箱 -->
    <ReplaceImageLightbox
      :project-id="projectId"
      :item="studioLightboxItem"
      @close="studioLightboxItem = null"
    />
  </div>
</template>

<script setup lang="ts">
import { Download, Loader2, Plus, ScanFace, Scissors, Sparkles, UploadCloud } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import ReplaceCastScenePanel from '~/components/replace/ReplaceCastScenePanel.vue'
import ReplaceComparePlayer from '~/components/replace/ReplaceComparePlayer.vue'
import ReplaceImageLightbox, { type ReplaceLightboxItem } from '~/components/replace/ReplaceImageLightbox.vue'
import ReplaceSegmentList from '~/components/replace/ReplaceSegmentList.vue'
import ReplaceStepBar from '~/components/replace/ReplaceStepBar.vue'
import ReplaceSubmitConfirmModal from '~/components/replace/ReplaceSubmitConfirmModal.vue'
import ReplaceTimelineBar from '~/components/replace/ReplaceTimelineBar.vue'
import ReplaceTranslateWorkspace from '~/components/replace/ReplaceTranslateWorkspace.vue'
import { formatSec, mediaUrl, replaceAPI } from '~/composables/useReplaceApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const route = useRoute()
const projectId = computed(() => Number(route.params.id))

const activeStep = ref(1)
const project = ref<any>(null)
const episodes = ref<any[]>([])
const activeEpisodeId = ref<number | null>(null)
const creatingEpisode = ref(false)
const segments = ref<any[]>([])
const characters = ref<any[]>([])
const items = ref<any[]>([])
const scenes = ref<any[]>([])
const takes = ref<any[]>([])
const dubs = ref<any[]>([])
const libraryAssets = ref<any>({
  characters: [],
  scenes: [],
  props: [],
  stylings: [],
  happywan_configs: [],
  image_configs: [],
  seed_audio_configs: [],
  media_relay_ready: true,
})

const activeSegmentId = ref<number | null>(null)
const selectedIds = ref<Set<number>>(new Set())
const previewVideoTakeId = ref<number | null>(null)

const uploading = ref(false)
const uploadPct = ref(0)
const segmentMode = ref<'merged' | 'per_shot'>('merged')
const maxSegSec = ref(15)
const sceneThreshold = ref(0.22)
const transcribingDub = ref(false)
const generatingAnchorSegId = ref<number | null>(null)
const promptPreviewOpen = ref(false)
const promptEditDraft = ref('')
const promptPreviewMeta = ref<any>(null)
const playerRef = ref<any>(null)
const playerTimeSec = ref(0)
const savingCuts = ref(false)
const splittingSeg = ref(false)
const showSettings = ref(false)
useDismissibleLayer({
  open: showSettings,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { showSettings.value = false },
})
const studioLightboxItem = ref<ReplaceLightboxItem | null>(null)
const promptPreviewText = ref('')
const qaRunningId = ref<number | null>(null)
const redetectingSeg = ref(false)
const includeZip = ref(false)

const confirmOpen = ref(false)
const estimateData = ref<any>(null)
const pendingSubmitSegIds = ref<number[]>([])
const submittingVideo = ref(false)
const lastDetectSegIds = ref<number[]>([])

const isJobRunning = computed(() => project.value?.job?.status === 'running')
const activeEpisode = computed(() => episodes.value.find(e => e.id === activeEpisodeId.value) || null)
const configuredCharCount = computed(() =>
  characters.value.filter(c => Boolean(c.target_image_path || c.target_description)).length,
)
const configuredItemCount = computed(() =>
  items.value.filter(it => it.replace_enabled && Boolean(it.target_image_path || it.target_description)).length,
)
const readySceneMasterCount = computed(() =>
  scenes.value.filter(s => Boolean(s.target_image_path)).length,
)
const readyAnchorCount = computed(() =>
  segments.value.filter(s => Boolean(s.opening_anchor_path)).length,
)
const voiceReadyCharCount = computed(() =>
  characters.value.filter(c => Boolean(c.voice_audio_path)).length,
)
const adoptedCount = computed(() => segments.value.filter(s => Boolean(s.adopted_video_take_id)).length)
const selectedSegmentIdList = computed(() =>
  segments.value.filter(s => selectedIds.value.has(s.id)).map(s => s.id),
)

const stepItems = computed(() => [
  { id: 1, num: '①', label: '素材·音轨·分镜', badge: segments.value.length ? `${segments.value.length}段` : undefined },
  {
    id: 2,
    num: '②',
    label: '选角·音色·资产',
    badge: characters.value.length || scenes.value.length
      ? `${characters.value.length}人·${readyAnchorCount.value}/${segments.value.length}锚`
      : undefined,
  },
  { id: 3, num: '③', label: '分镜复刻', badge: segments.value.length ? `${adoptedCount.value}/${segments.value.length}` : undefined },
  { id: 4, num: '④', label: '混音与导出' },
])

const activeSegment = computed(() => segments.value.find(s => s.id === activeSegmentId.value) || null)

const activeVideoTakes = computed(() =>
  takes.value.filter(t => t.segment_id === activeSegmentId.value && t.kind === 'video'),
)

const activePreviewVideoTake = computed(() => {
  if (!activeSegment.value) return null
  if (previewVideoTakeId.value) {
    const found = activeVideoTakes.value.find(t => t.id === previewVideoTakeId.value)
    if (found) return found
  }
  if (activeSegment.value.adopted_video_take_id) {
    const adopted = activeVideoTakes.value.find(t => t.id === activeSegment.value.adopted_video_take_id)
    if (adopted) return adopted
  }
  return activeVideoTakes.value.find(t => t.normalized_path || t.raw_path) || null
})

const hasActiveBackgroundWork = computed(() => {
  if (isJobRunning.value) return true
  if (takes.value.some(t => t.status === 'queued' || t.status === 'processing')) return true
  if (dubs.value.some(d => d.status === 'pending' || d.status === 'running')) return true
  if (characters.value.some(c => Boolean(c.target_task_id))) return true
  if (items.value.some(it => Boolean(it.target_task_id))) return true
  if (scenes.value.some(s => Boolean(s.target_task_id))) return true
  return false
})

let pollTimer: ReturnType<typeof setInterval> | null = null

async function loadProject(initSelection = true, explicitEpisodeId?: number | null) {
  try {
    const reqEpId = explicitEpisodeId !== undefined ? explicitEpisodeId : activeEpisodeId.value
    const data = await replaceAPI.get(projectId.value, reqEpId)
    project.value = data.project
    episodes.value = data.episodes || []
    if (data.active_episode?.id) {
      activeEpisodeId.value = data.active_episode.id
    } else if (data.project?.active_episode_id) {
      activeEpisodeId.value = data.project.active_episode_id
    }
    segments.value = data.segments || []
    characters.value = data.characters || []
    items.value = data.items || []
    scenes.value = data.scenes || []
    takes.value = data.takes || []
    dubs.value = data.dubs || []
    if (data.project?.settings?.maxSegmentSec) {
      maxSegSec.value = data.project.settings.maxSegmentSec
    }
    if (data.project?.settings?.segmentMode) {
      segmentMode.value = data.project.settings.segmentMode
    }
    if (data.project?.settings?.sceneThreshold) {
      sceneThreshold.value = data.project.settings.sceneThreshold
    }
    if (!segments.value.length) {
      activeSegmentId.value = null
    } else if (!activeSegmentId.value || !segments.value.some(s => s.id === activeSegmentId.value)) {
      activeSegmentId.value = segments.value[0].id
    }
    const validSegIds = new Set(segments.value.map(s => s.id))
    const pruned = new Set(Array.from(selectedIds.value).filter(id => validSegIds.has(id)))
    if (pruned.size !== selectedIds.value.size) {
      selectedIds.value = pruned
    }
  } catch (err: any) {
    toast.error(err?.message || '加载替换项目失败')
  }
}

async function onSelectEpisode(eid: number) {
  if (activeEpisodeId.value === eid) return
  activeEpisodeId.value = eid
  activeSegmentId.value = null
  selectedIds.value = new Set()
  previewVideoTakeId.value = null
  promptPreviewText.value = ''
  lastDetectSegIds.value = []
  await loadProject(true, eid)
}

async function handleCreateEpisode() {
  creatingEpisode.value = true
  try {
    const created = await replaceAPI.createEpisode(projectId.value)
    toast.success(`已新增「${created.title}」，上传原片并识别即可自动复用前集已绑角色`)
    activeStep.value = 1
    activeEpisodeId.value = created.id
    activeSegmentId.value = null
    selectedIds.value = new Set()
    lastDetectSegIds.value = []
    await loadProject(true, created.id)
  } catch (err: any) {
    toast.error(err?.message || '新增剧集失败')
  } finally {
    creatingEpisode.value = false
  }
}

async function handleRenameEpisode(ep: any) {
  const nextTitle = window.prompt('请输入新的集数名称：', ep.title)
  if (!nextTitle || !nextTitle.trim() || nextTitle.trim() === ep.title) return
  try {
    await replaceAPI.patchEpisode(projectId.value, ep.id, { title: nextTitle.trim() })
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '重命名剧集失败')
  }
}

async function handleDeleteEpisode(ep: any) {
  if (!window.confirm(`确定删除「${ep.title}」及其分段视频吗？全剧共享的角色与场景定妆库会完整保留。`)) return
  try {
    await replaceAPI.deleteEpisode(projectId.value, ep.id)
    toast.success(`已删除「${ep.title}」`)
    const remaining = episodes.value.filter(e => e.id !== ep.id)
    activeEpisodeId.value = remaining[0]?.id ?? null
    activeSegmentId.value = null
    selectedIds.value = new Set()
    await loadProject(true, activeEpisodeId.value)
  } catch (err: any) {
    toast.error(err?.message || '删除剧集失败')
  }
}

async function loadLibrary() {
  try {
    libraryAssets.value = await replaceAPI.libraryAssets()
  } catch {}
}

function onSelectSegment(id: number) {
  activeSegmentId.value = id
  previewVideoTakeId.value = null
  promptPreviewText.value = ''
  promptPreviewOpen.value = false
  promptPreviewMeta.value = null
}

async function onUploadEpAudio(kind: 'dubbed_audio' | 'dry_vocal' | 'bgm_audio' | 'cues', ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file || !activeEpisodeId.value) return
  try {
    await replaceAPI.uploadEpisodeAudioTrack(projectId.value, activeEpisodeId.value, kind, file)
    const labels: Record<string, string> = {
      dubbed_audio: '译制混音轨',
      dry_vocal: '纯配音干声',
      bgm_audio: '纯净 BGM 伴奏轨',
      cues: '字幕/译制台词报告',
    }
    toast.success(`${labels[kind] || '音频'}已上传绑定`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

async function handleTranscribeDub() {
  if (!activeEpisodeId.value) return
  transcribingDub.value = true
  try {
    const res = await replaceAPI.transcribeEpisodeDub(projectId.value, activeEpisodeId.value)
    toast.success(`已自动转写识别 ${res.count} 句台词时间轴`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '自动转写失败')
  } finally {
    transcribingDub.value = false
  }
}

async function handlePrepareAssets(forceAll = false) {
  if (!activeEpisodeId.value) return
  try {
    await replaceAPI.prepareEpisodeAssets(projectId.value, activeEpisodeId.value, {
      force_scene_masters: forceAll,
      force_look_sheets: forceAll,
      force_opening_anchors: forceAll,
    })
    toast.success('已启动后台视觉与音色资产矩阵准备（场景母版 + 适配造型 + 开场锚点图1 + 音色切片）')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '启动资产准备失败')
  }
}

async function handleGenerateOpeningAnchor(sid: number) {
  generatingAnchorSegId.value = sid
  try {
    await replaceAPI.generateOpeningAnchor(projectId.value, sid)
    toast.success('分段开场构图锚点图（图1）已生成')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '生成开场锚点图失败')
  } finally {
    generatingAnchorSegId.value = null
  }
}

async function saveCompiledPromptOverride() {
  if (!activeSegment.value) return
  await handlePatchSegment(activeSegment.value.id, { compiled_prompt_override: promptEditDraft.value })
  toast.success('已保存本段自定义 HappyWan 分镜脚本')
}

async function handleQuickReroll(sid: number, qaIssues?: string) {
  const hint = window.prompt('请输入单段重抽修正指令（留空则直接重抽）：', qaIssues || '')
  if (hint === null) return
  try {
    await replaceAPI.rerollSegment(projectId.value, sid, {
      retry_hint: hint.trim() || undefined,
    })
    toast.success('已提交单段 HappyWan 全模态参考重抽')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '单段重抽失败')
  }
}

async function handleJumpToAppearance(segId: number, timeSec: number, epId?: number) {
  if (epId && epId !== activeEpisodeId.value) {
    await onSelectEpisode(epId)
  }
  if (activeSegmentId.value !== segId) {
    onSelectSegment(segId)
  }
  nextTick(() => {
    playerRef.value?.seekTo(timeSec)
  })
}

function toggleCheck(id: number) {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

function selectAll() {
  selectedIds.value = new Set(segments.value.map(s => s.id))
}

function selectUndetected() {
  selectedIds.value = new Set(segments.value.filter(s => !s.bindings?.length).map(s => s.id))
}

function selectPending() {
  selectedIds.value = new Set(segments.value.filter(s => !s.adopted_video_take_id).map(s => s.id))
}

async function onUploadSource(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file) return
  uploading.value = true
  uploadPct.value = 0
  try {
    await replaceAPI.uploadSourceWithProgress(
      projectId.value,
      file,
      pct => { uploadPct.value = pct },
      activeEpisodeId.value,
    )
    toast.success(`${activeEpisode.value?.title || '本集'}原片上传成功`)
    await loadProject(true)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  } finally {
    uploading.value = false
  }
}

async function handleAnalyze() {
  try {
    await replaceAPI.analyze(projectId.value, {
      max_segment_sec: maxSegSec.value,
      threshold: sceneThreshold.value,
      segment_mode: segmentMode.value,
      episode_id: activeEpisodeId.value,
    })
    toast.success(segmentMode.value === 'merged' ? `已开始同场景合并切段（目标 ≤${maxSegSec.value}s）` : '已开始逐镜头精细切段')
    await loadProject(true)
  } catch (err: any) {
    toast.error(err?.message || '启动切镜失败')
  }
}

async function handleSaveCuts(cutPoints: number[]) {
  savingCuts.value = true
  try {
    await replaceAPI.updateSegments(projectId.value, cutPoints, activeEpisodeId.value)
    toast.success('切点已更新并重新切段')
    await loadProject(true)
  } catch (err: any) {
    toast.error(err?.message || '更新切点失败')
  } finally {
    savingCuts.value = false
  }
}

async function handleSplitSubShots(sid: number) {
  splittingSeg.value = true
  try {
    const res = await replaceAPI.splitSegment(projectId.value, sid, { mode: 'sub_shots' })
    toast.success(`已拆分为 ${res.split_count} 个短镜头（原有角色绑定已自动迁移）`)
    await loadProject(true)
    if (res.new_segment_ids?.length) {
      activeSegmentId.value = res.new_segment_ids[0]
    }
  } catch (err: any) {
    toast.error(err?.message || '拆分短镜头失败')
  } finally {
    splittingSeg.value = false
  }
}

async function handleSplitAtTime(sid: number, timeSec: number) {
  splittingSeg.value = true
  try {
    const res = await replaceAPI.splitSegment(projectId.value, sid, { mode: 'at_time', time_sec: timeSec })
    toast.success(`已在 ${timeSec.toFixed(1)}s 处拆分为 ${res.split_count} 段`)
    await loadProject(true)
    if (res.new_segment_ids?.length) {
      activeSegmentId.value = res.new_segment_ids[0]
    }
  } catch (err: any) {
    toast.error(err?.message || '按当前时刻切分失败')
  } finally {
    splittingSeg.value = false
  }
}

async function handleDetect() {
  const targetIds = selectedSegmentIdList.value.length ? selectedSegmentIdList.value : lastDetectSegIds.value
  if (!targetIds.length) {
    toast.warning('请先在左侧分段队列勾选需要识别的分段')
    return
  }
  lastDetectSegIds.value = [...targetIds]
  try {
    await replaceAPI.detect(projectId.value, targetIds, activeEpisodeId.value)
    toast.success(`已启动 ${activeEpisode.value?.title || '本集'} ${targetIds.length} 个勾选分段的 AI 人物与场景识别`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '启动识别失败')
  }
}

async function handleCancelJob() {
  try {
    await replaceAPI.cancelJob(projectId.value)
    toast.success('已重置后台任务状态')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '重置任务状态失败')
  }
}

async function updateSettings(patch: Record<string, any>) {
  try {
    await replaceAPI.patch(projectId.value, { settings: patch })
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '保存设置失败')
  }
}

async function handleAddCharacter() {
  try {
    await replaceAPI.createCharacter(projectId.value, { name: `角色 ${characters.value.length + 1}` })
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '新增角色失败')
  }
}

async function handleDeleteCharacter(cid: number) {
  try {
    await replaceAPI.deleteCharacter(projectId.value, cid)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '删除角色失败')
  }
}

async function handleAddItem(payload: { item_type: 'wardrobe' | 'prop'; bound_character_id?: number | null }) {
  try {
    const label = payload.item_type === 'wardrobe'
      ? `换装服装 ${items.value.filter(i => i.item_type === 'wardrobe').length + 1}`
      : `商品道具 ${items.value.filter(i => i.item_type === 'prop').length + 1}`
    await replaceAPI.createItem(projectId.value, {
      item_type: payload.item_type,
      name: label,
      bound_character_id: payload.bound_character_id ?? null,
      replace_enabled: true,
    })
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '新增服装/道具失败')
  }
}

async function handleDeleteItem(iid: number) {
  try {
    await replaceAPI.deleteItem(projectId.value, iid)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '删除服装/道具失败')
  }
}

async function handleAddScene() {
  try {
    await replaceAPI.createScene(projectId.value, { name: `场景 ${scenes.value.length + 1}` })
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '新增场景失败')
  }
}

async function handleDeleteScene(sid: number) {
  try {
    await replaceAPI.deleteScene(projectId.value, sid)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '删除场景失败')
  }
}

async function handlePatchSegment(sid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchSegment(projectId.value, sid, payload)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '保存分段设置失败')
  }
}

async function handleRedetectSegment(sid: number) {
  redetectingSeg.value = true
  try {
    const res = await replaceAPI.redetectSegment(projectId.value, sid)
    toast.success(`本段重识别完成：匹配 ${res.matchedCount} 位已有角色，新增 ${res.createdCount} 位`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '单段重识别失败')
  } finally {
    redetectingSeg.value = false
  }
}

async function handleDrawCharacter(
  sid: number,
  payload: { bbox: [number, number, number, number]; character_id?: number; new_name?: string; original_appearance?: string; anchor_time_sec?: number },
) {
  try {
    const res = await replaceAPI.drawSegmentCharacter(projectId.value, sid, payload)
    toast.success(`已绑定「${res.character?.name || '角色'}」到本段`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '框选绑定失败')
  }
}

async function handleDrawItem(
  sid: number,
  payload: { bbox: [number, number, number, number]; item_id?: number; item_type?: 'wardrobe' | 'prop'; new_name?: string; bound_character_id?: number | null; original_description?: string; anchor_time_sec?: number },
) {
  try {
    const res = await replaceAPI.drawSegmentItem(projectId.value, sid, payload)
    toast.success(`已绑定「${res.item?.name || '商品/服装'}」到本段`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '框选商品/道具失败')
  }
}

async function loadPromptPreview() {
  if (!activeSegment.value) return
  try {
    const res = await replaceAPI.promptPreview(projectId.value, activeSegment.value.id)
    promptPreviewMeta.value = res
    promptEditDraft.value = res.prompt
    promptPreviewText.value = res.prompt
    promptPreviewOpen.value = true
  } catch (err: any) {
    toast.error(err?.message || '获取分镜脚本预览失败')
  }
}

async function openSubmitConfirm(segIds: number[]) {
  try {
    pendingSubmitSegIds.value = segIds
    estimateData.value = await replaceAPI.estimate(projectId.value, segIds)
    confirmOpen.value = true
  } catch (err: any) {
    toast.error(err?.message || '费用预估失败')
  }
}

async function confirmSubmitVideo() {
  submittingVideo.value = true
  try {
    await replaceAPI.submitVideoTakes(projectId.value, pendingSubmitSegIds.value)
    confirmOpen.value = false
    toast.success('已加入 HappyWan 视频编辑队列')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '提交视频编辑失败')
  } finally {
    submittingVideo.value = false
  }
}

async function handleAdoptTake(tid: number, force = false) {
  try {
    await replaceAPI.adoptTake(tid, force)
    toast.success('已采用该版本')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '采用失败')
  }
}

async function handleUnadoptTake(tid: number) {
  try {
    await replaceAPI.unadoptTake(tid)
    toast.success('已取消采用')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '操作失败')
  }
}

async function handleRunQa(tid: number) {
  qaRunningId.value = tid
  try {
    await replaceAPI.runTakeQa(tid)
    toast.success('AI 视觉质检完成')
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '质检失败')
  } finally {
    qaRunningId.value = null
  }
}

async function handleExport() {
  try {
    await replaceAPI.exportProject(projectId.value, includeZip.value, activeEpisodeId.value)
    toast.success(`已开始合成导出 ${activeEpisode.value?.title || '本集'} 成片`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '导出失败')
  }
}

function takeStatusLabel(status: string): string {
  const map: Record<string, string> = {
    queued: '排队中',
    processing: '生成中…',
    completed: '已完成',
    mismatch: '时长不符',
    failed: '失败',
  }
  return map[status] || status
}

onMounted(async () => {
  await Promise.all([loadProject(true), loadLibrary()])
  pollTimer = setInterval(() => {
    if (hasActiveBackgroundWork.value) {
      void loadProject(false)
    }
  }, 3000)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
})
</script>

<style scoped>
.studio-shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.episode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-1);
  flex-shrink: 0;
}
.ep-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  min-width: 0;
}
.ep-bar-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-3);
  flex-shrink: 0;
}
.ep-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.14s ease;
}
.ep-tab:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.ep-tab.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.12);
  color: var(--accent);
  font-weight: 600;
}
.ep-meta {
  font-size: 10.5px;
  opacity: 0.78;
}
.ep-done {
  color: #16a34a;
  font-weight: 700;
}
.ep-del {
  border: none;
  background: transparent;
  color: inherit;
  font-size: 13px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
  opacity: 0.7;
}
.ep-del:hover {
  opacity: 1;
  color: #ef4444;
}
.ep-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px dashed var(--accent);
  background: transparent;
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.ep-add-btn:hover {
  background: rgba(79, 70, 229, 0.08);
}
.ep-reuse-hint {
  font-size: 11.5px;
  color: var(--text-3);
  white-space: nowrap;
  flex-shrink: 0;
}
.ep-reuse-hint strong {
  color: var(--accent);
}
.job-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  font-size: 12.5px;
  background: rgba(79, 70, 229, 0.12);
  color: var(--accent);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.job-banner.err {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}
.job-pct {
  margin-left: auto;
  font-weight: 700;
}
.banner-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.genre-line {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--accent);
}
.audio-import-card {
  padding: 10px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.audio-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: var(--text-1);
}
.mini-badge.ok {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(22, 163, 74, 0.14);
  color: #16a34a;
  font-weight: 600;
}
.audio-upload-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.mini-upload-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 6px 6px;
  border-radius: 7px;
  border: 1px dashed var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 11px;
  cursor: pointer;
  text-align: center;
}
.mini-upload-btn.ready {
  border-style: solid;
  border-color: rgba(22, 163, 74, 0.45);
  background: rgba(22, 163, 74, 0.08);
  color: #16a34a;
  font-weight: 600;
}
.full-mini {
  width: 100%;
  text-align: center;
}
.asset-matrix-banner {
  padding: 10px;
  border-radius: 10px;
  background: rgba(79, 70, 229, 0.06);
  border: 1px solid rgba(79, 70, 229, 0.24);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.asset-matrix-stats {
  display: flex;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-2);
  flex-wrap: wrap;
}
.asset-matrix-stats strong {
  color: var(--accent);
}
.asset-matrix-tip {
  margin: 0;
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}
.anchor-card {
  padding: 9px 10px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.anchor-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: var(--text-1);
}
.anchor-body {
  display: flex;
  gap: 9px;
  align-items: flex-start;
}
.anchor-img-wrap {
  width: 58px;
  height: 92px;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--border);
  flex-shrink: 0;
  cursor: pointer;
}
.anchor-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.anchor-empty {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.45;
}
.anchor-plan-meta {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--text-1);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.muted-small {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}
.prompt-toolbar-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 4px;
}
.warn-link {
  color: #d97706 !important;
}
.ref-badges-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 6px 0;
}
.ref-pill {
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--bg-2);
  color: var(--text-1);
}
.ref-pill.opening_anchor {
  background: rgba(79, 70, 229, 0.14);
  color: var(--accent);
  font-weight: 600;
}
.ref-pill.voice {
  background: rgba(16, 185, 129, 0.15);
  color: #059669;
  font-weight: 600;
}
.ref-pill.scene {
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}
.mono-prompt {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.5;
}
.banner-btn {
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 6px;
  cursor: pointer;
  opacity: 0.9;
}
.banner-btn:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.2);
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.studio-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}
.studio-center {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.studio-inspector {
  width: 348px;
  flex-shrink: 0;
  border-left: 1px solid var(--border);
  background: var(--bg-0);
  overflow-y: auto;
  padding: 14px;
}
.panel-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.panel-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-1);
}
.panel-note {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.5;
}
.upload-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 20px 14px;
  border-radius: 12px;
  border: 1.5px dashed var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 12.5px;
  text-align: center;
  cursor: pointer;
}
.upload-zone:hover { border-color: var(--accent); color: var(--text-1); }
.upload-zone.busy { opacity: 0.7; cursor: wait; }
.spec-card {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-2);
}
.mode-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.mode-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  text-align: left;
  cursor: pointer;
}
.mode-card strong {
  font-size: 11.5px;
  color: var(--text-1);
}
.mode-card span {
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--text-3);
}
.mode-card.on {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.1);
}
.mode-card.on strong {
  color: var(--accent);
}
.range-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.range-row input { flex: 1; }
.full-btn {
  width: 100%;
  justify-content: center;
}
.btn-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-2);
  cursor: pointer;
}
.mini-select, .field-input, .field-textarea {
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12.5px;
}
.link-btn {
  align-self: flex-start;
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  padding: 0;
  cursor: pointer;
}
.prompt-pre {
  margin: 0;
  padding: 8px;
  border-radius: 8px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  font-size: 11px;
  white-space: pre-wrap;
  max-height: 180px;
  overflow-y: auto;
  color: var(--text-2);
}
.take-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sub-head {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-1);
}
.empty-mini {
  font-size: 12px;
  color: var(--text-3);
  padding: 12px;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: 8px;
}
.take-card {
  display: flex;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  cursor: pointer;
}
.take-card.adopted {
  border-color: #16a34a;
  background: rgba(22, 163, 74, 0.08);
}
.take-thumb {
  width: 64px;
  height: 44px;
  border-radius: 6px;
  object-fit: cover;
  flex-shrink: 0;
}
.zoomable-thumb {
  cursor: zoom-in;
}
.take-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.take-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-1);
}
.dur-mini {
  font-weight: 400;
  color: var(--text-3);
  margin-left: 6px;
}
.take-err {
  font-size: 11.5px;
  color: #dc2626;
}
.take-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.mini-btn {
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.mini-btn:hover { border-color: var(--accent); }
.qa-card {
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  font-size: 11.5px;
}
.qa-score { color: var(--text-1); }
.qa-sum { color: var(--text-2); margin-top: 2px; }
.qa-issues {
  margin: 4px 0 0 16px;
  padding: 0;
  color: #d97706;
}
.export-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.export-video {
  width: 100%;
  border-radius: 8px;
  background: #000;
}
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 70;
}
.modal-box {
  width: 380px;
  max-width: 92vw;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.modal-box h3 { margin: 0; font-size: 15px; }
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
