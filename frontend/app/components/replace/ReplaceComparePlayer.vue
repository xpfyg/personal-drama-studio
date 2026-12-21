<template>
  <div class="player-stage">
    <div class="player-toolbar">
      <div v-if="segment" class="toolbar-tools">
        <button
          class="tool-pill"
          :class="{ on: showBoxes }"
          title="在原片画面上显示人物与商品道具框"
          @click="showBoxes = !showBoxes"
        >
          <Scan :size="13" />
          定位框 {{ showBoxes ? '开' : '关' }}
        </button>

        <button
          v-if="showBoxes"
          class="tool-pill"
          :class="{ on: boxFilterMode === 'time' }"
          title="按当前播放时刻只显示对应帧的定位框；播放时自动隐藏不挡画面"
          @click="boxFilterMode = boxFilterMode === 'time' ? 'all' : 'time'"
        >
          <Clock :size="13" />
          {{ boxFilterMode === 'time' ? '当前帧显示' : '显示全部框' }}
        </button>

        <button
          class="tool-pill"
          :class="{ on: drawMode }"
          title="暂停到任意画面后开启，在左侧画面拖拽画框即可补人物或商品道具"
          @click="toggleDrawMode"
        >
          <SquareDashedMousePointer :size="13" />
          {{ drawMode ? `画框中 @${drawAnchorTime.toFixed(1)}s (Esc)` : '框选人物/道具' }}
        </button>

        <button
          class="tool-pill"
          :disabled="redetecting"
          title="按多时刻单帧 + 角色头像对照表重新识别本段人物与各自出现时刻"
          @click="$emit('redetectSegment', segment.id)"
        >
          <Sparkles :size="13" />
          {{ redetecting ? '重认中…' : 'AI 重认本段' }}
        </button>
      </div>

      <div class="play-btns" v-if="origVideoUrl">
        <button class="btn btn-ghost btn-sm" @click="togglePlay">
          <Pause v-if="playing" :size="14" />
          <Play v-else :size="14" />
          {{ playing ? '暂停' : '同步播放' }}
        </button>
      </div>
    </div>

    <!-- 时间戳人物锚点快速跳帧条（点击即可精准暂停到该人物所在帧并高亮框） -->
    <div v-if="segment && segment.bindings?.length" class="anchor-strip">
      <span class="anchor-label">本段人物锚点：</span>
      <button
        v-for="(b, idx) in segment.bindings"
        :key="`anc-${b.characterId}-${idx}`"
        type="button"
        class="anchor-pill"
        :class="{ active: isBindingActiveAtCurrentTime(b) }"
        :title="`点击跳转到 ${formatAnchor(b.anchorTimeSec)} 查看「${charName(b.characterId)}」`"
        @click="seekTo(b.anchorTimeSec ?? 0)"
      >
        <Clock :size="11" />
        <span>{{ formatAnchor(b.anchorTimeSec) }}</span>
        <strong>{{ charName(b.characterId) }}</strong>
      </button>
    </div>

    <!-- 无原片占位 -->
    <div v-if="!project?.source_path" class="stage-empty">
      <UploadCloud :size="36" :stroke-width="1.5" />
      <p>请在右侧「① 素材与切镜」上传原片 MP4/MOV 视频</p>
    </div>

    <!-- 有原片但尚未切镜 -->
    <div v-else-if="!segment" class="single-preview">
      <video :src="mediaUrl(project.source_path)" controls class="single-video" />
    </div>

    <!-- 左右对比网格（视频模式 / 关键帧模式共用左侧 BBox 交互叠层） -->
    <div v-else class="compare-grid">
      <div class="pane">
        <div class="pane-label">
          <span>
            原片分段 · {{ currentTime.toFixed(1) }}s
            <span class="seg-mini">
              #{{ segment.idx }} · {{ formatSec(segment.start_sec) }}–{{ formatSec(segment.end_sec) }}
            </span>
          </span>
          <span v-if="drawMode" class="draw-tip">当前框选时刻 {{ drawAnchorTime.toFixed(1) }}s · 拖动鼠标框选人物或商品道具</span>
          <span v-else-if="playing && showBoxes && boxFilterMode === 'time'" class="play-tip">播放中已自动隐藏静态框，暂停即可编辑</span>
        </div>

        <div ref="mediaStageRef" class="media-box">
          <video
            ref="origRef"
            :src="origVideoUrl"
            :controls="!drawMode"
            class="pane-media"
            @loadedmetadata="onVideoLoaded"
            @timeupdate="onOrigTimeUpdate"
            @play="onOrigPlay"
            @pause="onOrigPause"
            @seeked="onOrigSeek"
          />

          <!-- 精确贴合画面内容区（不含黑边）的 BBox 标注与手动画框层 -->
          <div
            v-if="(showBoxes || drawMode) && mediaRect.width > 0 && mediaRect.height > 0"
            class="bbox-overlay"
            :class="{ drawing: drawMode }"
            :style="{
              left: `${mediaRect.left}px`,
              top: `${mediaRect.top}px`,
              width: `${mediaRect.width}px`,
              height: `${mediaRect.height}px`,
            }"
            @mousedown="onOverlayMouseDown"
            @mousemove="onOverlayMouseMove"
            @mouseup="onOverlayMouseUp"
          >
            <!-- 已有绑定人物框 & 商品道具框（按当前帧时刻动态过滤，播放中自动隐藏不遮挡画面） -->
            <template v-if="showBoxes && (!playing || boxFilterMode === 'all')">
              <div
                v-for="item in visibleBindings"
                :key="`${item.binding.characterId}-${item.idx}`"
                class="bbox-rect"
                :class="boxColorClass(item.binding.characterId)"
                :style="boxStyle(item.binding.bbox)"
                @click.stop="openQuickEdit(item.idx)"
              >
                <button
                  type="button"
                  class="bbox-tag"
                  @click.stop="openQuickEdit(item.idx)"
                >
                  {{ charName(item.binding.characterId) }} @{{ (item.binding.anchorTimeSec ?? 0).toFixed(1) }}s ▾
                </button>
              </div>
              <div
                v-for="ib in visibleItemBindings"
                :key="`item-${ib.binding.itemId}-${ib.idx}`"
                class="bbox-rect box-item"
                :style="boxStyle(ib.binding.bbox)"
                @click.stop
              >
                <span class="bbox-tag bbox-item-tag">
                  {{ itemName(ib.binding.itemId) }} @{{ (ib.binding.anchorTimeSec ?? 0).toFixed(1) }}s
                </span>
              </div>
            </template>

            <!-- 正在拖拽绘制中的框 -->
            <div
              v-if="draftRect"
              class="bbox-draft"
              :style="boxStyle(draftRect)"
            />

            <!-- 点击已有框：快速切换角色 / 改画面位置 / 删除 -->
            <div
              v-if="editingBindingIdx !== null && segment.bindings[editingBindingIdx]"
              class="bbox-popover"
              :style="popoverStyle(segment.bindings[editingBindingIdx].bbox)"
              @click.stop
              @mousedown.stop
            >
              <div class="pop-head">
                <span>快速修正人物绑定</span>
                <button class="pop-close" @click="editingBindingIdx = null">×</button>
              </div>
              <label class="pop-label">切换为角色</label>
              <select
                class="pop-select"
                :value="segment.bindings[editingBindingIdx].characterId"
                @change="e => onQuickSwapCharacter(editingBindingIdx!, Number((e.target as HTMLSelectElement).value))"
              >
                <option v-for="ch in characters" :key="ch.id" :value="ch.id">
                  {{ ch.name }}{{ ch.target_image_path ? ' ✓已配目标图' : '' }}
                </option>
              </select>
              <label class="pop-label">画面位置</label>
              <select
                class="pop-select"
                :value="segment.bindings[editingBindingIdx].screenPosition || '居中'"
                @change="e => onQuickChangePosition(editingBindingIdx!, (e.target as HTMLSelectElement).value)"
              >
                <option value="左侧">画面左侧</option>
                <option value="左中">画面左中</option>
                <option value="居中">画面居中</option>
                <option value="右中">画面右中</option>
                <option value="右侧">画面右侧</option>
              </select>
              <div class="pop-actions">
                <button class="pop-del" @click="onQuickDeleteBinding(editingBindingIdx!)">解绑此框</button>
                <button class="pop-ok" @click="editingBindingIdx = null">完成</button>
              </div>
            </div>

            <!-- 拖拽画框完成：可选择绑定人物角色 或 商品道具/服装 -->
            <div
              v-if="pendingDrawBbox"
              class="bbox-popover"
              :style="popoverStyle(pendingDrawBbox)"
              @click.stop
              @mousedown.stop
            >
              <div class="pop-head">
                <span>框选绑定 · @{{ drawAnchorTime.toFixed(1) }}s</span>
                <button class="pop-close" @click="cancelDrawPopover">×</button>
              </div>
              <div class="draw-kind-tabs">
                <button
                  type="button"
                  class="dk-tab"
                  :class="{ on: drawEntityKind === 'character' }"
                  @click="drawEntityKind = 'character'"
                >
                  人物角色
                </button>
                <button
                  type="button"
                  class="dk-tab"
                  :class="{ on: drawEntityKind === 'item' }"
                  @click="drawEntityKind = 'item'"
                >
                  商品道具/服装
                </button>
              </div>

              <template v-if="drawEntityKind === 'character'">
                <label class="pop-label">绑定到角色</label>
                <select v-model="drawTargetChoice" class="pop-select">
                  <option value="__new__">+ 新建角色（截取 {{ drawAnchorTime.toFixed(1) }}s 头像）</option>
                  <option v-for="ch in characters" :key="ch.id" :value="String(ch.id)">
                    {{ ch.name }}{{ ch.target_image_path ? ' ✓已配目标图' : '' }}
                  </option>
                </select>
                <input
                  v-if="drawTargetChoice === '__new__'"
                  v-model.trim="drawNewName"
                  class="pop-input"
                  placeholder="输入新角色名称（如：右侧短发女）"
                />
                <label class="pop-label">原片衣着/发型特征（选填）</label>
                <input
                  v-model.trim="drawAppearance"
                  class="pop-input"
                  placeholder="如：穿黑西装短发、辅助精准认人"
                />
              </template>

              <template v-else>
                <label class="pop-label">绑定到服装 / 商品道具</label>
                <select v-model="drawItemChoice" class="pop-select">
                  <option value="__new_prop__">+ 新建商品/道具（截取 {{ drawAnchorTime.toFixed(1) }}s 图）</option>
                  <option value="__new_wardrobe__">+ 新建换装服装（截取 {{ drawAnchorTime.toFixed(1) }}s 图）</option>
                  <option v-for="it in (items || [])" :key="it.id" :value="String(it.id)">
                    {{ it.item_type === 'wardrobe' ? '👗 ' : '📦 ' }}{{ it.name }}{{ it.target_image_path ? ' ✓' : '' }}
                  </option>
                </select>
                <input
                  v-if="drawItemChoice.startsWith('__new_')"
                  v-model.trim="drawNewName"
                  class="pop-input"
                  :placeholder="drawItemChoice === '__new_wardrobe__' ? '输入服装名（如：白色连衣裙）' : '输入商品名（如：磨砂保温杯）'"
                />
                <label class="pop-label">原片旧物描述（选填）</label>
                <input
                  v-model.trim="drawAppearance"
                  class="pop-input"
                  placeholder="如：主播右手拿的白色精华瓶"
                />
              </template>

              <div class="pop-actions">
                <button class="pop-cancel" @click="cancelDrawPopover">取消</button>
                <button class="pop-ok" @click="confirmDrawEntity">确认绑定</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 右侧替换预览 -->
      <div class="pane">
        <div class="pane-label">
          <span>替换版</span>
          <span v-if="previewVideoTake" class="sub-tag">
            Take #{{ previewVideoTake.id }}
            <template v-if="previewVideoTake.duration_fix === 'trim'"> · 精确裁剪</template>
            <template v-else-if="previewVideoTake.duration_fix === 'stretch'"> · 微变速对齐</template>
            <template v-else-if="previewVideoTake.duration_fix === 'mismatch'"> · 时长不符</template>
          </span>
        </div>

        <video
          v-if="repVideoUrl"
          ref="repRef"
          :src="repVideoUrl"
          muted
          controls
          class="pane-media"
        />
        <div v-else class="pane-placeholder">
          该段暂无替换视频（导出时将自动回退原片）
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Clock, Pause, Play, Scan, Sparkles, SquareDashedMousePointer, UploadCloud } from 'lucide-vue-next'
import {
  formatSec,
  mediaUrl,
} from '~/composables/useReplaceApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  project: any
  segment: any | null
  characters: any[]
  items?: any[]
  previewVideoTake: any | null
  redetecting?: boolean
}>()

const emit = defineEmits<{
  (e: 'patchSegment', sid: number, payload: Record<string, any>): void
  (
    e: 'drawCharacter',
    sid: number,
    payload: {
      bbox: [number, number, number, number]
      character_id?: number
      new_name?: string
      original_appearance?: string
      anchor_time_sec?: number
    },
  ): void
  (
    e: 'drawItem',
    sid: number,
    payload: {
      bbox: [number, number, number, number]
      item_id?: number
      item_type?: 'wardrobe' | 'prop'
      new_name?: string
      original_description?: string
      anchor_time_sec?: number
    },
  ): void
  (e: 'redetectSegment', sid: number): void
  (e: 'timeChange', sec: number): void
}>()

const origRef = ref<HTMLVideoElement | null>(null)
const repRef = ref<HTMLVideoElement | null>(null)
const mediaStageRef = ref<HTMLElement | null>(null)
const playing = ref(false)
const currentTime = ref(0)
const pendingSeekSec = ref<number | null>(null)

const showBoxes = ref(true)
const boxFilterMode = ref<'time' | 'all'>('time')
const drawMode = ref(false)
const drawAnchorTime = ref(0)
const editingBindingIdx = ref<number | null>(null)

// 拖拽画框状态
const dragStart = ref<{ x: number; y: number } | null>(null)
const draftRect = ref<[number, number, number, number] | null>(null)
const pendingDrawBbox = ref<[number, number, number, number] | null>(null)
const drawEntityKind = ref<'character' | 'item'>('character')
const drawTargetChoice = ref<string>('__new__')
const drawItemChoice = ref<string>('__new_prop__')
const drawNewName = ref('')
const drawAppearance = ref('')

const mediaRect = ref({ left: 0, top: 0, width: 0, height: 0 })

const charMap = computed(() => new Map((props.characters || []).map(c => [c.id, c])))
const itemMap = computed(() => new Map((props.items || []).map(it => [it.id, it])))

function charName(id: number): string {
  return charMap.value.get(id)?.name || `角色#${id}`
}

function itemName(id: number): string {
  const it = itemMap.value.get(Number(id))
  if (!it) return `商品#${id}`
  return `${it.item_type === 'wardrobe' ? '👗 ' : '📦 '}${it.name}`
}

function formatAnchor(sec?: number | null): string {
  const t = Number(sec || 0)
  return `${t.toFixed(1)}s`
}

function isBindingActiveAtCurrentTime(b: any): boolean {
  const anchor = Number(b?.anchorTimeSec ?? 0)
  const t = currentTime.value
  const subShots: Array<{ startSec: number; endSec: number }> = props.segment?.sub_shots || []
  if (subShots.length > 1) {
    const owner = subShots.find((ss, idx) =>
      idx === subShots.length - 1
        ? anchor >= ss.startSec - 0.05 && anchor <= ss.endSec + 0.1
        : anchor >= ss.startSec - 0.05 && anchor < ss.endSec - 0.05,
    )
    if (owner) {
      return t >= owner.startSec - 0.05 && t <= owner.endSec + 0.05
    }
  }
  return Math.abs(t - anchor) <= 0.85
}

const visibleBindings = computed(() => {
  const list = props.segment?.bindings || []
  const out: Array<{ binding: any; idx: number }> = []
  for (let i = 0; i < list.length; i++) {
    const b = list[i]
    if (!Array.isArray(b?.bbox) || b.bbox.length !== 4) continue
    if (boxFilterMode.value === 'all' || isBindingActiveAtCurrentTime(b)) {
      out.push({ binding: b, idx: i })
    }
  }
  return out
})

const visibleItemBindings = computed(() => {
  const list = props.segment?.item_bindings || []
  const out: Array<{ binding: any; idx: number }> = []
  for (let i = 0; i < list.length; i++) {
    const b = list[i]
    if (b?.disabled || !Array.isArray(b?.bbox) || b.bbox.length !== 4) continue
    if (boxFilterMode.value === 'all' || isBindingActiveAtCurrentTime(b)) {
      out.push({ binding: b, idx: i })
    }
  }
  return out
})

function boxColorClass(charId: number): string {
  const ch = charMap.value.get(charId)
  if (!ch || !ch.replace_enabled) return 'box-muted'
  if (ch.target_image_path || ch.target_description) return 'box-ready'
  return 'box-pending'
}

function boxStyle(bbox: [number, number, number, number]) {
  return {
    left: `${bbox[0] * 100}%`,
    top: `${bbox[1] * 100}%`,
    width: `${bbox[2] * 100}%`,
    height: `${bbox[3] * 100}%`,
  }
}

function popoverStyle(bbox?: [number, number, number, number]) {
  const x = bbox ? Math.min(0.55, Math.max(0.02, bbox[0])) : 0.1
  const y = bbox ? Math.min(0.55, Math.max(0.05, bbox[1] + 0.06)) : 0.1
  return { left: `${x * 100}%`, top: `${y * 100}%` }
}

function updateMediaRect() {
  const box = mediaStageRef.value
  if (!box) return
  const cw = box.clientWidth
  const ch = box.clientHeight
  const nw = Number(props.project?.width || 16)
  const nh = Number(props.project?.height || 9)
  if (!cw || !ch || !nw || !nh) return
  const boxRatio = cw / ch
  const mediaRatio = nw / nh
  let w = cw
  let h = ch
  let left = 0
  let top = 0
  if (boxRatio > mediaRatio) {
    h = ch
    w = ch * mediaRatio
    left = (cw - w) / 2
  } else {
    w = cw
    h = cw / mediaRatio
    top = (ch - h) / 2
  }
  mediaRect.value = { left, top, width: w, height: h }
}

/** 跳转到指定段内秒数并暂停，便于直接校对或补框 */
function seekTo(sec: number) {
  const target = Math.max(0, Number(sec) || 0)
  pendingSeekSec.value = target
  nextTick(() => {
    if (origRef.value && origRef.value.readyState >= 1) {
      origRef.value.pause()
      origRef.value.currentTime = target
      currentTime.value = target
      pendingSeekSec.value = null
    }
    if (repRef.value && repRef.value.readyState >= 1) {
      repRef.value.pause()
      repRef.value.currentTime = target
    }
    playing.value = false
    showBoxes.value = true
  })
}

defineExpose({ seekTo })

let resizeObs: ResizeObserver | null = null
onMounted(() => {
  resizeObs = new ResizeObserver(updateMediaRect)
  if (mediaStageRef.value) resizeObs.observe(mediaStageRef.value)
  nextTick(updateMediaRect)
})
onBeforeUnmount(() => {
  resizeObs?.disconnect()
})

useDismissibleLayer({
  open: () => Boolean(drawMode.value || editingBindingIdx.value !== null || pendingDrawBbox.value),
  priority: LAYER_PRIORITY.POPOVER,
  onDismiss: () => {
    drawMode.value = false
    editingBindingIdx.value = null
    cancelDrawPopover()
  },
})

watch(() => [mediaStageRef.value, props.segment?.id, props.project?.width], () => {
  editingBindingIdx.value = null
  pendingDrawBbox.value = null
  draftRect.value = null
  currentTime.value = 0
  playing.value = false
  nextTick(() => {
    if (resizeObs && mediaStageRef.value) resizeObs.observe(mediaStageRef.value)
    updateMediaRect()
  })
})

watch(currentTime, (val) => {
  emit('timeChange', val)
})

function toggleDrawMode() {
  drawMode.value = !drawMode.value
  editingBindingIdx.value = null
  pendingDrawBbox.value = null
  if (drawMode.value) {
    if (origRef.value) {
      origRef.value.pause()
      drawAnchorTime.value = Math.round((origRef.value.currentTime || 0) * 100) / 100
      currentTime.value = drawAnchorTime.value
    } else {
      drawAnchorTime.value = 0
    }
    playing.value = false
  }
}

function openQuickEdit(idx: number) {
  if (drawMode.value) return
  editingBindingIdx.value = editingBindingIdx.value === idx ? null : idx
  pendingDrawBbox.value = null
}

function onQuickSwapCharacter(idx: number, newCharId: number) {
  if (!props.segment || !newCharId) return
  const next = (props.segment.bindings || []).map((b: any, i: number) =>
    i === idx ? { ...b, characterId: newCharId } : b,
  )
  emit('patchSegment', props.segment.id, { bindings: next })
  editingBindingIdx.value = null
}

function onQuickChangePosition(idx: number, screenPosition: string) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).map((b: any, i: number) =>
    i === idx ? { ...b, screenPosition } : b,
  )
  emit('patchSegment', props.segment.id, { bindings: next })
}

function onQuickDeleteBinding(idx: number) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).filter((_: any, i: number) => i !== idx)
  emit('patchSegment', props.segment.id, { bindings: next })
  editingBindingIdx.value = null
}

function normalizedPointFromEvent(ev: MouseEvent): { x: number; y: number } {
  const el = ev.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)))
  const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height)))
  return { x, y }
}

function onOverlayMouseDown(ev: MouseEvent) {
  if (!drawMode.value) {
    editingBindingIdx.value = null
    return
  }
  ev.preventDefault()
  const pt = normalizedPointFromEvent(ev)
  dragStart.value = pt
  draftRect.value = [pt.x, pt.y, 0, 0]
  pendingDrawBbox.value = null
}

function onOverlayMouseMove(ev: MouseEvent) {
  if (!drawMode.value || !dragStart.value) return
  const pt = normalizedPointFromEvent(ev)
  const x = Math.min(dragStart.value.x, pt.x)
  const y = Math.min(dragStart.value.y, pt.y)
  const w = Math.abs(pt.x - dragStart.value.x)
  const h = Math.abs(pt.y - dragStart.value.y)
  draftRect.value = [x, y, w, h]
}

function onOverlayMouseUp() {
  if (!drawMode.value || !dragStart.value || !draftRect.value) return
  const [x, y, w, h] = draftRect.value
  dragStart.value = null
  if (w >= 0.03 && h >= 0.03) {
    pendingDrawBbox.value = [
      Math.round(x * 1000) / 1000,
      Math.round(y * 1000) / 1000,
      Math.round(w * 1000) / 1000,
      Math.round(h * 1000) / 1000,
    ]
    drawTargetChoice.value = props.characters.length ? String(props.characters[0].id) : '__new__'
    drawItemChoice.value = (props.items || []).length ? String(props.items![0].id) : '__new_prop__'
    drawNewName.value = ''
    drawAppearance.value = ''
  } else {
    draftRect.value = null
  }
}

function cancelDrawPopover() {
  pendingDrawBbox.value = null
  draftRect.value = null
}

function confirmDrawEntity() {
  if (!props.segment || !pendingDrawBbox.value) return
  const bbox = pendingDrawBbox.value
  if (drawEntityKind.value === 'item') {
    const payload: any = {
      bbox,
      anchor_time_sec: drawAnchorTime.value,
    }
    if (drawAppearance.value) payload.original_description = drawAppearance.value
    if (drawItemChoice.value === '__new_prop__') {
      payload.item_type = 'prop'
      payload.new_name = drawNewName.value || '商品道具'
    } else if (drawItemChoice.value === '__new_wardrobe__') {
      payload.item_type = 'wardrobe'
      payload.new_name = drawNewName.value || '换装服装'
    } else {
      payload.item_id = Number(drawItemChoice.value)
    }
    emit('drawItem', props.segment.id, payload)
  } else {
    const payload: any = {
      bbox,
      anchor_time_sec: drawAnchorTime.value,
    }
    if (drawAppearance.value) payload.original_appearance = drawAppearance.value
    if (drawTargetChoice.value === '__new__') {
      payload.new_name = drawNewName.value || '手动补框角色'
    } else {
      payload.character_id = Number(drawTargetChoice.value)
    }
    emit('drawCharacter', props.segment.id, payload)
  }
  pendingDrawBbox.value = null
  draftRect.value = null
  drawMode.value = false
}

const origVideoUrl = computed(() => mediaUrl(props.segment?.clip_path))
const repVideoUrl = computed(() =>
  mediaUrl(props.previewVideoTake?.normalized_path || props.previewVideoTake?.raw_path),
)

function onVideoLoaded() {
  updateMediaRect()
  if (origRef.value) {
    if (pendingSeekSec.value !== null) {
      const target = pendingSeekSec.value
      pendingSeekSec.value = null
      origRef.value.pause()
      origRef.value.currentTime = target
      currentTime.value = target
      if (repRef.value && repRef.value.readyState >= 1) {
        repRef.value.pause()
        repRef.value.currentTime = target
      }
      return
    }
    currentTime.value = origRef.value.currentTime || 0
  }
}

function onOrigTimeUpdate() {
  if (origRef.value) currentTime.value = origRef.value.currentTime || 0
}

function onOrigPlay() {
  playing.value = true
  if (repRef.value && origRef.value) {
    repRef.value.currentTime = origRef.value.currentTime
    repRef.value.play().catch(() => {})
  }
}

function onOrigPause() {
  playing.value = false
  if (origRef.value) currentTime.value = origRef.value.currentTime || 0
  if (repRef.value) repRef.value.pause()
}

function onOrigSeek() {
  if (origRef.value) currentTime.value = origRef.value.currentTime || 0
  if (repRef.value && origRef.value) {
    repRef.value.currentTime = origRef.value.currentTime
  }
}

function togglePlay() {
  if (!origRef.value) return
  if (origRef.value.paused) {
    origRef.value.play().catch(() => {})
  } else {
    origRef.value.pause()
  }
}
</script>

<style scoped>
.player-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 10px 14px;
  gap: 7px;
}
.player-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.mode-tabs {
  display: inline-flex;
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 2px;
}
.tab-btn {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.tab-btn.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.toolbar-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.tool-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
}
.tool-pill:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.tool-pill.on {
  background: rgba(79, 70, 229, 0.14);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.tool-pill:disabled {
  opacity: 0.55;
  cursor: wait;
}
.box-item {
  border-color: #0ea5e9 !important;
  background: rgba(14, 165, 233, 0.12);
}
.bbox-item-tag {
  background: #0284c7 !important;
}
.draw-kind-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  margin-bottom: 8px;
  padding: 2px;
  border-radius: 7px;
  background: var(--bg-1);
  border: 1px solid var(--border);
}
.dk-tab {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  padding: 4px 6px;
  border-radius: 5px;
  cursor: pointer;
}
.dk-tab.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.anchor-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 4px 8px;
  border-radius: 8px;
  background: var(--bg-1);
  border: 1px solid var(--border);
}
.anchor-label {
  font-size: 11px;
  color: var(--text-3);
}
.anchor-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 11px;
  cursor: pointer;
}
.anchor-pill:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.anchor-pill.active {
  border-color: #16a34a;
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}
.stage-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-3);
  border: 1px dashed var(--border);
  border-radius: 12px;
  background: var(--bg-0);
}
.single-preview {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0b0d12;
  border-radius: 12px;
  overflow: hidden;
}
.single-video {
  max-width: 100%;
  max-height: 100%;
}
.compare-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: #0b0d12;
  overflow: hidden;
}
.pane-label {
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 600;
  color: #e5e7eb;
  background: rgba(255, 255, 255, 0.06);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.seg-mini {
  font-weight: 400;
  font-size: 11px;
  color: #9ca3af;
  margin-left: 6px;
}
.draw-tip {
  font-size: 11px;
  color: #fde047;
}
.play-tip {
  font-size: 10.5px;
  font-weight: 400;
  color: #9ca3af;
}
.sub-tag {
  font-size: 11px;
  font-weight: 400;
  color: #93c5fd;
}
.media-box {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #000;
  overflow: hidden;
}
.pane-media {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
  user-select: none;
}
.pane-placeholder {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  text-align: center;
  font-size: 12.5px;
  color: #9ca3af;
}
.bbox-overlay {
  position: absolute;
  pointer-events: none;
  z-index: 10;
}
.bbox-overlay.drawing {
  pointer-events: auto;
  cursor: crosshair;
}
.bbox-rect {
  position: absolute;
  border: 2px solid #22c55e;
  border-radius: 4px;
  pointer-events: none;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5);
}
.bbox-rect.box-ready {
  border-color: #22c55e;
}
.bbox-rect.box-pending {
  border-color: #f59e0b;
}
.bbox-rect.box-muted {
  border-color: #94a3b8;
  border-style: dashed;
}
.bbox-tag {
  position: absolute;
  left: -2px;
  top: -2px;
  transform: translateY(-100%);
  pointer-events: auto;
  border: none;
  padding: 2px 7px;
  border-radius: 4px 4px 4px 0;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  color: #fff;
  background: rgba(15, 23, 42, 0.88);
  cursor: pointer;
}
.bbox-rect.box-ready .bbox-tag { background: rgba(22, 163, 74, 0.92); }
.bbox-rect.box-pending .bbox-tag { background: rgba(217, 119, 6, 0.92); }
.bbox-tag:hover {
  filter: brightness(1.12);
}
.bbox-draft {
  position: absolute;
  border: 2px dashed #fde047;
  background: rgba(253, 224, 71, 0.14);
  pointer-events: none;
}
.bbox-popover {
  position: absolute;
  width: 228px;
  padding: 10px;
  border-radius: 10px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
  pointer-events: auto;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pop-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-1);
}
.pop-close {
  border: none;
  background: transparent;
  color: var(--text-3);
  font-size: 16px;
  cursor: pointer;
  line-height: 1;
}
.pop-label {
  font-size: 11px;
  color: var(--text-3);
}
.pop-select, .pop-input {
  width: 100%;
  padding: 5px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12px;
}
.pop-actions {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  margin-top: 4px;
}
.pop-del {
  border: 1px solid rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
  font-size: 11.5px;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.pop-cancel {
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11.5px;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.pop-ok {
  border: none;
  background: var(--accent);
  color: #fff;
  font-size: 11.5px;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
}
</style>
