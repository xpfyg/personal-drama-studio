<template>
  <aside class="seg-sidebar">
    <div class="seg-head">
      <div class="seg-title">分段队列 ({{ segments.length }})</div>
      <div class="seg-batch-btns">
        <button class="mini-btn" @click="$emit('selectAll')">全选</button>
        <button class="mini-btn" @click="$emit('selectUndetected')">未识别</button>
        <button class="mini-btn" @click="$emit('selectPending')">未替换</button>
        <button class="mini-btn" @click="$emit('clearSelect')">清空</button>
      </div>
    </div>

    <div v-if="!segments.length" class="seg-empty">
      上传原片并点击「智能切镜分析」后，分段列表将显示在这里。
    </div>

    <div v-else class="seg-scroll">
      <div
        v-for="seg in segments"
        :key="seg.id"
        class="seg-card"
        :class="{ active: seg.id === activeSegmentId }"
        @click="$emit('select', seg.id)"
      >
        <label class="seg-check" @click.stop>
          <input
            type="checkbox"
            :checked="selectedIds.has(seg.id)"
            @change="$emit('toggleCheck', seg.id)"
          />
        </label>

        <div class="seg-thumb">
          <img v-if="seg.opening_anchor_path || seg.keyframe_path" :src="mediaUrl(seg.opening_anchor_path || seg.keyframe_path)" alt="" />
          <span class="seg-idx">#{{ seg.idx }}</span>
          <span v-if="seg.opening_anchor_path" class="anchor-dot" title="已生成开场构图锚点图1">图1</span>
        </div>

        <div class="seg-info">
          <div class="seg-time">
            {{ formatSec(seg.start_sec) }} - {{ formatSec(seg.end_sec) }}
            <span class="seg-dur">
              ({{ seg.duration_sec.toFixed(1) }}s<template v-if="seg.sub_shots?.length > 1"> · {{ seg.sub_shots.length }}镜</template>)
            </span>
          </div>

          <div class="seg-tags">
            <span
              v-for="item in summarizeBindings(seg.bindings)"
              :key="`c-${item.characterId}`"
              class="char-tag"
            >
              {{ charName(item.characterId) }}<template v-if="item.count > 1">×{{ item.count }}</template>
            </span>
            <span
              v-for="it in summarizeSegmentItems(seg)"
              :key="`i-${it.id}`"
              class="item-tag"
            >
              {{ it.item_type === 'wardrobe' ? '👗' : '📦' }}{{ it.name }}
            </span>
            <span v-if="!seg.bindings?.length && !summarizeSegmentItems(seg).length" class="muted-tag">未绑定角色/商品</span>
          </div>

          <div class="seg-status-row">
            <span class="st-chip" :class="videoStatus(seg).cls">{{ videoStatus(seg).text }}</span>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { formatSec, mediaUrl } from '~/composables/useReplaceApi'

const props = defineProps<{
  segments: any[]
  characters: any[]
  items?: any[]
  takes: any[]
  activeSegmentId: number | null
  selectedIds: Set<number>
}>()

defineEmits<{
  (e: 'select', id: number): void
  (e: 'toggleCheck', id: number): void
  (e: 'selectAll'): void
  (e: 'selectUndetected'): void
  (e: 'selectPending'): void
  (e: 'clearSelect'): void
}>()

const charMap = computed(() => new Map(props.characters.map(c => [c.id, c])))
const itemMap = computed(() => new Map((props.items || []).map(it => [it.id, it])))

function charName(id: number): string {
  return charMap.value.get(id)?.name || `角色#${id}`
}

function summarizeSegmentItems(seg: any): any[] {
  const out: any[] = []
  const seen = new Set<number>()
  const explicit: any[] = Array.isArray(seg.item_bindings) ? seg.item_bindings : []
  const disabledIds = new Set(explicit.filter(b => b.disabled).map(b => Number(b.itemId)))
  for (const b of explicit) {
    if (b.disabled) continue
    const it = itemMap.value.get(Number(b.itemId))
    if (it && !seen.has(it.id)) {
      seen.add(it.id)
      out.push(it)
    }
  }
  const appearingCharIds = new Set((seg.bindings || []).map((b: any) => Number(b.characterId)))
  for (const it of props.items || []) {
    if (!it.replace_enabled || seen.has(it.id) || disabledIds.has(it.id)) continue
    if (it.bound_character_id && appearingCharIds.has(Number(it.bound_character_id))) {
      seen.add(it.id)
      out.push(it)
    }
  }
  return out
}

function summarizeBindings(bindings?: any[]): Array<{ characterId: number; count: number }> {
  if (!Array.isArray(bindings) || !bindings.length) return []
  const order: number[] = []
  const counts = new Map<number, number>()
  for (const b of bindings) {
    const cid = Number(b?.characterId)
    if (!Number.isInteger(cid)) continue
    if (!counts.has(cid)) order.push(cid)
    counts.set(cid, (counts.get(cid) || 0) + 1)
  }
  return order.map(characterId => ({ characterId, count: counts.get(characterId) || 1 }))
}

function videoStatus(seg: any): { text: string; cls: string } {
  const segTakes = props.takes.filter(t => t.segment_id === seg.id && t.kind === 'video')
  if (segTakes.some(t => t.status === 'processing')) return { text: '生成中…', cls: 'st-run' }
  if (segTakes.some(t => t.status === 'queued')) return { text: '排队中', cls: 'st-queue' }
  if (seg.adopted_video_take_id) {
    const adopted = segTakes.find(t => t.id === seg.adopted_video_take_id)
    if (adopted?.duration_fix === 'mismatch') return { text: '强采(时长差)', cls: 'st-warn' }
    return { text: '已采用替换', cls: 'st-ok' }
  }
  if (segTakes.some(t => t.status === 'mismatch')) return { text: '时长不符', cls: 'st-warn' }
  if (segTakes.some(t => t.status === 'completed')) return { text: '待采用', cls: 'st-kf' }
  if (segTakes.some(t => t.status === 'failed')) return { text: '失败', cls: 'st-err' }
  return { text: '待替换(原片)', cls: 'st-idle' }
}
</script>

<style scoped>
.seg-sidebar {
  width: 278px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  background: var(--bg-0);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.seg-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
.seg-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
}
.seg-batch-btns {
  display: flex;
  gap: 4px;
}
.mini-btn {
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 5px;
  cursor: pointer;
}
.mini-btn:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.seg-empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-3);
}
.seg-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.seg-card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  cursor: pointer;
  transition: border-color 0.14s ease, background 0.14s ease;
}
.seg-card:hover {
  border-color: var(--accent);
}
.seg-card.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.08);
}
.seg-check {
  padding-top: 2px;
}
.seg-thumb {
  position: relative;
  width: 64px;
  height: 44px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-2);
  flex-shrink: 0;
}
.seg-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.seg-idx {
  position: absolute;
  left: 3px;
  top: 3px;
  font-size: 10px;
  font-weight: 700;
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
}
.anchor-dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  font-size: 9px;
  font-weight: 700;
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(79, 70, 229, 0.88);
  color: #fff;
}
.seg-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.seg-time {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-1);
}
.seg-dur {
  font-weight: 400;
  color: var(--text-3);
}
.seg-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
}
.char-tag {
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-2);
  color: var(--text-2);
}
.item-tag {
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}
.muted-tag {
  font-size: 10.5px;
  color: var(--text-3);
}
.seg-status-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.st-chip {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  font-weight: 600;
}
.st-ok { background: rgba(22, 163, 74, 0.16); color: #16a34a; }
.st-run { background: rgba(79, 70, 229, 0.16); color: #6366f1; }
.st-queue { background: rgba(14, 165, 233, 0.16); color: #0284c7; }
.st-warn { background: rgba(245, 158, 11, 0.18); color: #d97706; }
.st-err { background: rgba(239, 68, 68, 0.16); color: #ef4444; }
.st-kf { background: rgba(139, 92, 246, 0.16); color: #8b5cf6; }
.st-idle { background: var(--bg-2); color: var(--text-3); }
</style>
