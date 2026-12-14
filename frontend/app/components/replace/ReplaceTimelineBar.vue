<template>
  <div class="timeline-wrap">
    <div class="tl-head">
      <div class="tl-title">
        分段时间轴
        <span v-if="totalDuration > 0" class="tl-meta">总长 {{ formatSec(totalDuration) }} · {{ segments.length }} 段</span>
      </div>
      <div class="tl-actions" v-if="segments.length && totalDuration >= 4">
        <button
          v-if="activeSegment && activeSegment.duration_sec >= 4"
          class="mini-btn"
          :disabled="splitting"
          :title="activeSubShotCount > 1 ? `按该段内部检测到的 ${activeSubShotCount} 个镜头切点一键拆成短镜头` : '将该长镜头拆分成短镜头'"
          @click="$emit('splitSubShots', activeSegment.id)"
        >
          <Scissors :size="12" />
          {{ splitting ? '拆分中…' : (activeSubShotCount > 1 ? `拆成 ${activeSubShotCount} 个短镜` : '拆分为短镜') }}
        </button>
        <button
          v-if="activeSegment && canSplitAtPlayhead"
          class="mini-btn"
          :disabled="splitting"
          :title="`在当前播放位置 ${playheadTime.toFixed(1)}s 处切开此段`"
          @click="$emit('splitAtTime', activeSegment.id, playheadTime)"
        >
          在 {{ playheadTime.toFixed(1) }}s 切开
        </button>
        <button
          class="mini-btn"
          :disabled="activeIndex <= 0"
          title="将当前段与前一段合并"
          @click="mergeWithPrev"
        >
          合并前段
        </button>
        <button
          v-if="dirty"
          class="btn btn-primary btn-xs"
          :disabled="saving"
          @click="saveCuts"
        >
          {{ saving ? '重切中…' : '保存合并并重切' }}
        </button>
      </div>
    </div>

    <div v-if="!draftSegments.length" class="tl-empty">暂无分段</div>

    <div v-else class="tl-bar">
      <div
        v-for="(seg, idx) in draftSegments"
        :key="idx"
        class="tl-block"
        :class="{ active: seg.id === activeSegmentId, adopted: Boolean(seg.adopted_video_take_id) }"
        :style="{ flex: Math.max(2, seg.end_sec - seg.start_sec) }"
        :title="`#${idx + 1} ${formatSec(seg.start_sec)} - ${formatSec(seg.end_sec)} (${(seg.end_sec - seg.start_sec).toFixed(1)}s${seg.sub_shots?.length > 1 ? ` · 含 ${seg.sub_shots.length} 个子镜头` : ''})`"
        @click="seg.id && $emit('select', seg.id)"
      >
        <span class="tl-idx">
          #{{ idx + 1 }}<em v-if="seg.sub_shots?.length > 1" class="sub-cnt">·{{ seg.sub_shots.length }}镜</em>
        </span>
        <span class="tl-dur">{{ (seg.end_sec - seg.start_sec).toFixed(1) }}s</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Scissors } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { formatSec } from '~/composables/useReplaceApi'

const props = defineProps<{
  segments: any[]
  totalDuration: number
  activeSegmentId: number | null
  playheadTime?: number
  saving?: boolean
  splitting?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', id: number): void
  (e: 'saveCuts', cutPoints: number[]): void
  (e: 'splitSubShots', sid: number): void
  (e: 'splitAtTime', sid: number, timeSec: number): void
}>()

const cutPoints = ref<number[]>([])
const dirty = ref(false)

watch(
  () => props.segments,
  (segs) => {
    cutPoints.value = segs.slice(0, -1).map(s => Number(s.end_sec))
    dirty.value = false
  },
  { immediate: true },
)

const draftSegments = computed(() => {
  if (!dirty.value) return props.segments
  const total = props.totalDuration
  if (!total) return []
  const bounds = [0, ...cutPoints.value.slice().sort((a, b) => a - b), total]
  const list: any[] = []
  for (let i = 0; i < bounds.length - 1; i++) {
    list.push({
      id: props.segments[i]?.id ?? null,
      start_sec: bounds[i],
      end_sec: bounds[i + 1],
      adopted_video_take_id: null,
    })
  }
  return list
})

const activeIndex = computed(() => {
  if (!props.activeSegmentId) return 0
  return Math.max(0, props.segments.findIndex(s => s.id === props.activeSegmentId))
})

const activeSegment = computed(() => props.segments[activeIndex.value] || null)
const activeSubShotCount = computed(() => activeSegment.value?.sub_shots?.length || 1)
const playheadTime = computed(() => Number(props.playheadTime || 0))
const canSplitAtPlayhead = computed(() => {
  const seg = activeSegment.value
  if (!seg) return false
  const dur = seg.end_sec - seg.start_sec
  const t = playheadTime.value
  return t >= 2.0 && dur - t >= 2.0
})

function splitActiveSegment() {
  const seg = draftSegments.value[activeIndex.value]
  if (!seg) return
  const len = seg.end_sec - seg.start_sec
  if (len < 4.0) {
    toast.warning('该段不足 4 秒，拆分后将低于 HappyWan 2 秒下限')
    return
  }
  const mid = Math.round(((seg.start_sec + seg.end_sec) / 2) * 1000) / 1000
  cutPoints.value = [...cutPoints.value, mid].sort((a, b) => a - b)
  dirty.value = true
}

function mergeWithPrev() {
  const idx = activeIndex.value
  if (idx <= 0) return
  const prev = draftSegments.value[idx - 1]
  const cur = draftSegments.value[idx]
  if (cur.end_sec - prev.start_sec > 45.0) {
    toast.warning('合并后超过 HappyWan 45 秒硬上限')
    return
  }
  const next = cutPoints.value.slice()
  next.splice(idx - 1, 1)
  cutPoints.value = next
  dirty.value = true
}

function saveCuts() {
  emit('saveCuts', cutPoints.value)
}
</script>

<style scoped>
.timeline-wrap {
  border-top: 1px solid var(--border);
  background: var(--bg-0);
  padding: 8px 16px 12px;
  flex-shrink: 0;
}
.tl-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.tl-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-1);
  display: flex;
  align-items: center;
  gap: 8px;
}
.tl-meta {
  font-weight: 400;
  color: var(--text-3);
}
.tl-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.mini-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.btn-xs {
  padding: 3px 10px;
  font-size: 11.5px;
}
.tl-empty {
  font-size: 12px;
  color: var(--text-3);
  text-align: center;
  padding: 10px;
}
.tl-bar {
  display: flex;
  gap: 3px;
  height: 36px;
}
.tl-block {
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  padding: 2px 6px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  overflow: hidden;
  cursor: pointer;
  min-width: 28px;
}
.tl-block.adopted {
  background: rgba(22, 163, 74, 0.14);
  border-color: rgba(22, 163, 74, 0.4);
}
.tl-block.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}
.tl-idx {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-1);
}
.sub-cnt {
  font-style: normal;
  font-weight: 500;
  color: var(--accent);
  margin-left: 2px;
}
.tl-dur {
  font-size: 10px;
  color: var(--text-3);
}
</style>
