<template>
  <div class="studio-shell">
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
      <div class="ep-reuse-hint" title="全剧各集共享角色定妆图与设定，后续集数 AI 识别到同一人物时会自动复用已绑角色">
        全剧共享角色：已配定妆 <strong>{{ configuredCharCount }}</strong> / {{ characters.length }} 人（新集识别自动复用）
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
          :preview-video-take="activePreviewVideoTake"
          :preview-keyframe-take="activePreviewKeyframeTake"
          :active-step="activeStep"
          :redetecting="redetectingSeg"
          @patch-segment="handlePatchSegment"
          @draw-character="handleDrawCharacter"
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
        <!-- 步骤 ①：素材上传、切镜与 AI 识别 -->
        <div v-if="activeStep === 1" class="panel-stack">
          <h4 class="panel-title">① {{ activeEpisode?.title || '第 1 集' }} · 素材设定与智能切镜</h4>
          <label class="upload-zone" :class="{ busy: uploading }">
            <UploadCloud :size="24" />
            <span>{{ uploading ? `正在流式上传… ${uploadPct}%` : (project?.source_path ? `重新上传 ${activeEpisode?.title || '本集'} 原片（最大 2GB）` : `点击选择 ${activeEpisode?.title || '本集'} 原片 MP4 / MOV（上限 2GB）`) }}</span>
            <input type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm" hidden :disabled="uploading" @change="onUploadSource" />
          </label>

          <div v-if="project?.source_path" class="spec-card">
            <div>时长：<strong>{{ formatSec(project.duration_sec) }}</strong></div>
            <div>规格：{{ project.width }}×{{ project.height }} · {{ project.fps }}fps · {{ project.aspect_ratio }}</div>
            <div>音轨：{{ project.has_audio ? '含原声（导出自动保留）' : '无音轨' }}</div>
          </div>

          <div class="field-group">
            <label>切段策略</label>
            <div class="mode-grid">
              <button
                type="button"
                class="mode-card"
                :class="{ on: segmentMode === 'per_shot' }"
                @click="segmentMode = 'per_shot'"
              >
                <strong>逐镜头精细切分（推荐）</strong>
                <span>一镜一段，人物动作与换脸稳定度更高</span>
              </button>
              <button
                type="button"
                class="mode-card"
                :class="{ on: segmentMode === 'merged' }"
                @click="segmentMode = 'merged'"
              >
                <strong>同场景合并长段</strong>
                <span>将同场景短镜合至 ~{{ maxSegSec }}s 批量替换</span>
              </button>
            </div>
          </div>

          <div class="field-group">
            <label>
              {{ segmentMode === 'merged' ? '目标合并时长上限（推荐 12–18s，可调 4–45s）' : '单镜头最大拆分上限（HappyWan 2–45s）' }}
            </label>
            <div class="range-row">
              <input v-model.number="maxSegSec" type="range" min="4" max="45" step="1" />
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
            智能切镜分析与切段
          </button>

          <button
            class="btn btn-secondary full-btn"
            :disabled="!segments.length || isJobRunning || selectedSegmentIdList.length === 0"
            @click="handleDetect"
          >
            <ScanFace :size="15" />
            <template v-if="!segments.length">AI 识别人物与场景</template>
            <template v-else-if="selectedSegmentIdList.length === 0">请先在左侧勾选要识别的分段</template>
            <template v-else-if="selectedSegmentIdList.length === segments.length">
              AI 识别勾选分段（全部 {{ segments.length }} 段）
            </template>
            <template v-else>
              AI 识别勾选分段（{{ selectedSegmentIdList.length }} / {{ segments.length }} 段）
            </template>
          </button>

          <p class="panel-note">
            提示：不足 2 秒的碎镜头会自动并入相邻段，超过 {{ maxSegSec }} 秒的长镜头会均分；可在底部时间轴微调切点。
          </p>
        </div>

        <!-- 步骤 ②：角色清单、场景清单（可选）与当前段绑定 -->
        <div v-else-if="activeStep === 2" class="panel-stack">
          <h4 class="panel-title">② 角色与场景设定</h4>
          <ReplaceCastScenePanel
            :project-id="projectId"
            :active-episode-id="activeEpisodeId"
            :characters="characters"
            :scenes="scenes"
            :segment="activeSegment"
            :library-assets="libraryAssets"
            :redetecting="redetectingSeg"
            @refresh="loadProject(false)"
            @add-character="handleAddCharacter"
            @delete-character="handleDeleteCharacter"
            @add-scene="handleAddScene"
            @delete-scene="handleDeleteScene"
            @patch-segment="handlePatchSegment"
            @redetect-segment="handleRedetectSegment"
            @seek-to-time="sec => playerRef?.seekTo(sec)"
            @jump-to-appearance="handleJumpToAppearance"
          />
        </div>

        <!-- 步骤 ③：关键帧定妆（可选/可跳过） -->
        <div v-else-if="activeStep === 3" class="panel-stack">
          <h4 class="panel-title">③ 关键帧定妆（可选预览）</h4>
          <p class="panel-note">
            用便宜的图像编辑模型先出替换关键帧确认光影与构图；提交 HappyWan 视频编辑时将作为 <code>reference_image</code> 首帧定妆参考。也可以跳过直接进入步骤 ④。
          </p>

          <label v-if="activeSegment" class="switch-row">
            <input
              type="checkbox"
              :checked="activeSegment.skip_keyframe"
              @change="e => handlePatchSegment(activeSegment.id, { skip_keyframe: (e.target as HTMLInputElement).checked })"
            />
            <span>本段跳过关键帧（直接用定妆图做视频编辑）</span>
          </label>

          <div class="btn-row">
            <button
              class="btn btn-primary"
              :disabled="!activeSegment"
              @click="handleGenerateKeyframes([activeSegment.id])"
            >
              生成当前段关键帧
            </button>
            <button
              class="btn btn-secondary"
              :disabled="selectedIds.size === 0"
              @click="handleGenerateKeyframes(Array.from(selectedIds))"
            >
              批量生成 ({{ selectedIds.size }})
            </button>
          </div>

          <div v-if="activeSegment" class="take-list">
            <div class="sub-head">片段 #{{ activeSegment.idx }} 关键帧抽卡历史 ({{ activeKeyframeTakes.length }})</div>
            <div v-if="!activeKeyframeTakes.length" class="empty-mini">暂无关键帧版本</div>
            <div
              v-for="tk in activeKeyframeTakes"
              :key="tk.id"
              class="take-card"
              :class="{ adopted: activeSegment.adopted_keyframe_take_id === tk.id }"
              @click="previewKeyframeTakeId = tk.id"
            >
              <img
                v-if="tk.normalized_path || tk.raw_path"
                :src="mediaUrl(tk.normalized_path || tk.raw_path)"
                class="take-thumb zoomable-thumb"
                title="点击放大查看关键帧"
                @click.stop="studioLightboxItem = { kind: 'image', src: tk.normalized_path || tk.raw_path, title: `片段 #${activeSegment.idx} · 关键帧 Take #${tk.id}` }"
              />
              <div class="take-info">
                <div class="take-title">Take #{{ tk.id }} · {{ takeStatusLabel(tk.status) }}</div>
                <div v-if="tk.error_msg" class="take-err">{{ tk.error_msg }}</div>
                <div class="take-actions" v-if="tk.status === 'completed'">
                  <button
                    v-if="activeSegment.adopted_keyframe_take_id !== tk.id"
                    class="mini-btn"
                    @click.stop="handleAdoptTake(tk.id)"
                  >采用</button>
                  <button
                    v-else
                    class="mini-btn"
                    @click.stop="handleUnadoptTake(tk.id)"
                  >取消采用</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 步骤 ④：HappyWan 视频替换与多版本验收 -->
        <div v-else-if="activeStep === 4" class="panel-stack">
          <h4 class="panel-title">④ HappyWan 视频替换</h4>

          <div class="field-group">
            <label>HappyWan 视频模型配置</label>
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

          <div v-if="activeSegment" class="field-group">
            <label>片段 #{{ activeSegment.idx }} 额外编辑指令（可选）</label>
            <textarea
              :value="activeSegment.prompt_extra"
              rows="2"
              class="field-textarea"
              placeholder="例如：保留眼镜反光、衣摆随动作自然摆动"
              @blur="e => handlePatchSegment(activeSegment.id, { prompt_extra: (e.target as HTMLTextAreaElement).value })"
            />
            <button class="link-btn" @click="loadPromptPreview">查看 HappyWan 实际编辑提示词</button>
            <pre v-if="promptPreviewText" class="prompt-pre">{{ promptPreviewText }}</pre>
          </div>

          <div class="btn-row">
            <button
              class="btn btn-primary"
              :disabled="!activeSegment"
              @click="openSubmitConfirm([activeSegment.id])"
            >
              提交当前段
            </button>
            <button
              class="btn btn-secondary"
              :disabled="selectedIds.size === 0"
              @click="openSubmitConfirm(Array.from(selectedIds))"
            >
              批量提交勾选 ({{ selectedIds.size }})
            </button>
          </div>

          <div v-if="activeSegment" class="take-list">
            <div class="sub-head">片段 #{{ activeSegment.idx }} 视频版本 ({{ activeVideoTakes.length }})</div>
            <div v-if="!activeVideoTakes.length" class="empty-mini">暂无替换视频版本</div>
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
                    AI 质检：<strong>{{ tk.qa.score }}/10</strong>（身份 {{ tk.qa.identityScore }} · 动作 {{ tk.qa.motionFidelityScore }} · 光影 {{ tk.qa.lightingBlendScore }}）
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
                  >{{ qaRunningId === tk.id ? '质检中…' : 'AI 视觉质检' }}</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 步骤 ⑤：拼接合成与验收导出 -->
        <div v-else class="panel-stack">
          <h4 class="panel-title">⑤ 拼接合成与导出</h4>
          <div class="spec-card">
            <div>总分段数：<strong>{{ segments.length }}</strong></div>
            <div>已采用替换版：<strong>{{ adoptedCount }}</strong> 段</div>
            <div>自动回退原片：<strong>{{ Math.max(0, segments.length - adoptedCount) }}</strong> 段</div>
            <div>音轨策略：<strong>原片音轨精确铺回</strong></div>
          </div>

          <label class="switch-row">
            <input v-model="includeZip" type="checkbox" />
            <span>同时打包导出各段素材 ZIP</span>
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
              <a v-if="project.export_zip_path" :href="mediaUrl(project.export_zip_path)" download class="btn btn-secondary btn-sm">下载素材 ZIP</a>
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
        <h3>工作台参数设置</h3>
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
          <label>后台并发生成上限（1–6，默认 2）</label>
          <input
            type="number"
            min="1"
            max="6"
            class="field-input"
            :value="project?.settings?.concurrency || 2"
            @change="e => updateSettings({ concurrency: Number((e.target as HTMLInputElement).value) || 2 })"
          />
        </div>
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
import { Download, Loader2, Plus, ScanFace, Scissors, UploadCloud } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import ReplaceCastScenePanel from '~/components/replace/ReplaceCastScenePanel.vue'
import ReplaceComparePlayer from '~/components/replace/ReplaceComparePlayer.vue'
import ReplaceImageLightbox, { type ReplaceLightboxItem } from '~/components/replace/ReplaceImageLightbox.vue'
import ReplaceSegmentList from '~/components/replace/ReplaceSegmentList.vue'
import ReplaceStepBar from '~/components/replace/ReplaceStepBar.vue'
import ReplaceSubmitConfirmModal from '~/components/replace/ReplaceSubmitConfirmModal.vue'
import ReplaceTimelineBar from '~/components/replace/ReplaceTimelineBar.vue'
import { formatSec, mediaUrl, replaceAPI } from '~/composables/useReplaceApi'

const route = useRoute()
const projectId = computed(() => Number(route.params.id))

const activeStep = ref(1)
const project = ref<any>(null)
const episodes = ref<any[]>([])
const activeEpisodeId = ref<number | null>(null)
const creatingEpisode = ref(false)
const segments = ref<any[]>([])
const characters = ref<any[]>([])
const scenes = ref<any[]>([])
const takes = ref<any[]>([])
const libraryAssets = ref<any>({ characters: [], scenes: [], happywan_configs: [], image_configs: [] })

const activeSegmentId = ref<number | null>(null)
const selectedIds = ref<Set<number>>(new Set())
const previewVideoTakeId = ref<number | null>(null)
const previewKeyframeTakeId = ref<number | null>(null)

const uploading = ref(false)
const uploadPct = ref(0)
const segmentMode = ref<'merged' | 'per_shot'>('per_shot')
const maxSegSec = ref(15)
const sceneThreshold = ref(0.22)
const playerRef = ref<any>(null)
const playerTimeSec = ref(0)
const savingCuts = ref(false)
const splittingSeg = ref(false)
const showSettings = ref(false)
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
const adoptedCount = computed(() => segments.value.filter(s => Boolean(s.adopted_video_take_id)).length)
const selectedSegmentIdList = computed(() =>
  segments.value.filter(s => selectedIds.value.has(s.id)).map(s => s.id),
)

const stepItems = computed(() => [
  { id: 1, num: '①', label: '素材与切镜', badge: segments.value.length ? `${segments.value.length}段` : undefined },
  { id: 2, num: '②', label: '角色与场景', badge: characters.value.length ? `${characters.value.length}人` : undefined },
  { id: 3, num: '③', label: '关键帧定妆' },
  { id: 4, num: '④', label: '视频替换', badge: segments.value.length ? `${adoptedCount.value}/${segments.value.length}` : undefined },
  { id: 5, num: '⑤', label: '验收与导出' },
])

const activeSegment = computed(() => segments.value.find(s => s.id === activeSegmentId.value) || null)

const activeVideoTakes = computed(() =>
  takes.value.filter(t => t.segment_id === activeSegmentId.value && t.kind === 'video'),
)
const activeKeyframeTakes = computed(() =>
  takes.value.filter(t => t.segment_id === activeSegmentId.value && t.kind === 'keyframe'),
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

const activePreviewKeyframeTake = computed(() => {
  if (!activeSegment.value) return null
  if (previewKeyframeTakeId.value) {
    const found = activeKeyframeTakes.value.find(t => t.id === previewKeyframeTakeId.value)
    if (found) return found
  }
  if (activeSegment.value.adopted_keyframe_take_id) {
    const adopted = activeKeyframeTakes.value.find(t => t.id === activeSegment.value.adopted_keyframe_take_id)
    if (adopted) return adopted
  }
  return activeKeyframeTakes.value.find(t => t.normalized_path || t.raw_path) || null
})

const hasActiveBackgroundWork = computed(() => {
  if (isJobRunning.value) return true
  if (takes.value.some(t => t.status === 'queued' || t.status === 'processing')) return true
  if (characters.value.some(c => Boolean(c.target_task_id))) return true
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
    scenes.value = data.scenes || []
    takes.value = data.takes || []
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
  previewKeyframeTakeId.value = null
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
  previewKeyframeTakeId.value = null
  promptPreviewText.value = ''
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

async function loadPromptPreview() {
  if (!activeSegment.value) return
  try {
    const res = await replaceAPI.promptPreview(projectId.value, activeSegment.value.id)
    promptPreviewText.value = `${res.prompt}\n\n[参考视频] ${res.referenceVideoUrls.length} 段\n[参考图片] ${res.referenceImageUrls.length} 张`
  } catch (err: any) {
    toast.error(err?.message || '获取提示词预览失败')
  }
}

async function handleGenerateKeyframes(segIds: number[]) {
  try {
    await replaceAPI.generateKeyframes(projectId.value, segIds)
    toast.success(`已提交 ${segIds.length} 段关键帧定妆任务`)
    await loadProject(false)
  } catch (err: any) {
    toast.error(err?.message || '提交关键帧失败')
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
