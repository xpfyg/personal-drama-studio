<template>
  <section class="nle-card">
    <div class="nle-card-row">
      <div class="nle-card-info">
        <div class="nle-card-head">
          <span class="nle-card-title">
            <Scissors :size="14" />
            {{ isZh ? 'AI 智能精剪控制台' : 'AI Smart NLE Studio' }}
          </span>
          <span v-if="timeline" class="tag mono nle-stat-pill">
            {{ isZh
              ? `原片 ${timeline.rawDurationSec?.toFixed(1)}s → 精剪 ${timeline.totalDurationSec?.toFixed(1)}s`
              : `Raw ${timeline.rawDurationSec?.toFixed(1)}s → Cut ${timeline.totalDurationSec?.toFixed(1)}s` }}
            <template v-if="savedPct > 0"> · ✂ -{{ savedPct }}%</template>
          </span>
          <span v-if="isEditorRunning && agentStepLabel" class="tag tag-accent">
            {{ agentStepLabel }}
          </span>
        </div>

        <div v-if="timeline" class="nle-card-meta">
          <span>{{ isZh ? `视频 ${timeline.videoClips?.length || 0} 段` : `${timeline.videoClips?.length || 0} clips` }}</span>
          <span>·</span>
          <span>{{ isZh ? `字幕 ${timeline.subtitles?.length || 0} 条 (${presetLabel})` : `${timeline.subtitles?.length || 0} subs` }}</span>
          <span>·</span>
          <span>{{ isZh ? `情绪配乐 ${timeline.bgmClips?.length || 0} 段` : `${timeline.bgmClips?.length || 0} BGM` }}</span>
          <template v-if="timeline.sfxClips?.length">
            <span>·</span>
            <span>{{ isZh ? `音效 ${timeline.sfxClips.length} 段` : `${timeline.sfxClips.length} SFX` }}</span>
          </template>
          <span v-if="timeline.ducking?.enabled" class="nle-duck-badge">{{ isZh ? '人声闪避已开' : 'Ducking ON' }}</span>
        </div>
        <p v-else class="nle-card-empty-desc">
          {{ isZh
            ? '点击「进入在线剪辑台」可全屏拖拽指针预览画面、波形裁切/分割、双击改字幕与实时配乐闪避试听；或点「AI 智能精剪成片」由 Agent 全自动出片。'
            : 'Open the fullscreen NLE studio to scrub, trim, split with waveforms, or click AI Auto-Edit to render automatically.' }}
        </p>
      </div>

      <div class="nle-card-actions">
        <button
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="!hasReadyVideos"
          @click="nleModalOpen = true"
        >
          <Clapperboard :size="13" />
          {{ isZh ? '进入在线剪辑台' : 'Open NLE Studio' }}
        </button>

        <button
          type="button"
          class="btn btn-sm"
          :disabled="!hasReadyVideos || running"
          @click="$emit('autoEdit')"
        >
          <Loader2 v-if="isEditorRunning" :size="12" class="animate-spin" />
          <Sparkles v-else :size="12" />
          {{ isEditorRunning ? (isZh ? 'AI 精剪中…' : 'Auto-Editing…') : (isZh ? 'AI 智能精剪成片' : 'AI Auto-Edit') }}
        </button>

        <button
          v-if="timeline"
          type="button"
          class="btn btn-sm"
          :disabled="rendering || running"
          @click="quickRender"
        >
          <Loader2 v-if="rendering" :size="11" class="animate-spin" />
          <Film v-else :size="11" />
          {{ rendering ? (isZh ? '渲染中…' : 'Rendering…') : (isZh ? '渲染精剪成片' : 'Render Cut') }}
        </button>
      </div>
    </div>

    <!-- 紧凑单行缩略时间条（点击直接进全屏剪辑台） -->
    <div v-if="timeline?.videoClips?.length" class="nle-mini-strip" :title="isZh ? '点击进入全屏在线剪辑台' : 'Click to open fullscreen NLE'" @click="nleModalOpen = true">
      <div
        v-for="clip in timeline.videoClips"
        :key="clip.id"
        class="nle-mini-seg"
        :style="{ flex: Math.max(1, (clip.timelineEndSec - clip.timelineStartSec)) }"
      >
        <span class="mono">#{{ String(clip.storyboardNumber).padStart(2, '0') }}</span>
      </div>
    </div>

    <!-- 全屏剪映式多轨在线剪辑台弹窗 -->
    <EpisodeNleModal
      :open="nleModalOpen"
      :episode-id="episodeId"
      :drama-style="dramaStyle"
      :aspect-ratio="aspectRatio"
      :sbs="sbs"
      :export-merges="exportMerges"
      :initial-timeline="timeline"
      :initial-bgm-tracks="bgmTracks"
      :initial-sfx-tracks="sfxTracks"
      :running="running"
      :running-type="runningType"
      :agent-step-label="agentStepLabel"
      @close="nleModalOpen = false"
      @updated="tl => (timeline = tl)"
      @auto-edit="$emit('autoEdit')"
      @rendered="$emit('rendered')"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Clapperboard, Film, Loader2, Scissors, Sparkles } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import EpisodeNleModal from '~/components/episode/EpisodeNleModal.vue'
import { timelineAPI } from '~/composables/useApi'
import { toastError } from '~/composables/useToast'

const props = defineProps<{
  episodeId: number
  dramaStyle?: string
  aspectRatio?: string
  sbs: any[]
  exportMerges: any[]
  hasReadyVideos: boolean
  running?: boolean
  runningType?: string | null
  agentStepLabel?: string
}>()

const emit = defineEmits<{
  (e: 'autoEdit'): void
  (e: 'rendered'): void
}>()

const { locale } = useI18n()
const isZh = computed(() => String(locale.value || 'zh').startsWith('zh'))
const isEditorRunning = computed(() => Boolean(props.running && props.runningType === 'video_editor'))

const nleModalOpen = ref(false)
const timeline = ref<any>(null)
const bgmTracks = ref<any[]>([])
const sfxTracks = ref<any[]>([])
const rendering = ref(false)

const savedPct = computed(() => {
  const raw = Number(timeline.value?.rawDurationSec) || 0
  const cut = Number(timeline.value?.totalDurationSec) || 0
  if (raw <= 0 || cut >= raw) return 0
  return Math.round(((raw - cut) / raw) * 100)
})

const presetLabel = computed(() => {
  const p = timeline.value?.subtitlePreset
  if (p === 'drama_karaoke') return '逐词高光'
  if (p === 'clean_minimal') return '极简白字'
  return '美漫描边'
})

async function loadTimeline() {
  if (!props.episodeId) return
  try {
    const res = await timelineAPI.get(props.episodeId)
    timeline.value = res?.timeline || null
    bgmTracks.value = res?.bgm_tracks || []
    sfxTracks.value = res?.sfx_tracks || []
  } catch { /* 旧后端或尚未初始化时静默 */ }
}

async function quickRender() {
  if (!props.episodeId || !timeline.value || rendering.value) return
  rendering.value = true
  try {
    await timelineAPI.render(props.episodeId, timeline.value)
    toast.success(isZh.value ? '精剪成片开始渲染，完成后将显示在上方成片列表' : 'Rendering final cut')
    emit('rendered')
  } catch (e) {
    toastError(e)
  } finally {
    rendering.value = false
  }
}

watch(() => props.episodeId, () => { loadTimeline() })
watch(() => props.running, (nowRun, prevRun) => {
  if (prevRun && !nowRun) loadTimeline()
})
onMounted(() => { loadTimeline() })

defineExpose({ reload: loadTimeline, openStudio: () => { nleModalOpen.value = true } })
</script>

<style scoped>
.nle-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 18px;
  border-radius: 14px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-card);
}
.nle-card-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.nle-card-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.nle-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.nle-card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 700;
  color: var(--text-0);
}
.nle-stat-pill { font-size: 11px; }
.nle-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-2);
}
.nle-duck-badge {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
  font-weight: 600;
}
.nle-card-empty-desc {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.5;
}
.nle-card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.nle-mini-strip {
  display: flex;
  gap: 3px;
  height: 22px;
  padding: 2px;
  border-radius: 7px;
  background: var(--bg-2);
  cursor: pointer;
  overflow: hidden;
  transition: border-color 0.15s;
  border: 1px solid transparent;
}
.nle-mini-strip:hover { border-color: var(--accent); }
.nle-mini-seg {
  background: rgba(59, 130, 246, 0.22);
  border: 1px solid rgba(59, 130, 246, 0.42);
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 9.5px;
  color: var(--text-1);
  overflow: hidden;
}
</style>
