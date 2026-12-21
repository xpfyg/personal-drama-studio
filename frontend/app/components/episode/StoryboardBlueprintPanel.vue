<template>
  <section class="ws-card ws-storyboard-card">
    <header class="nle-inspector-tabs ws-bp-header">
      <div class="ws-bp-tabs">
        <button
          type="button"
          :class="['ws-bp-tab', { 'is-active': activeTab === 'narrative' }]"
          @click="activeTab = 'narrative'"
        >
          <span>{{ isZh ? '叙事分镜故事板' : 'Storyboard Sheet' }}</span>
          <span v-if="sheetUrl" class="ws-bp-dot ok" />
        </button>
        <button
          type="button"
          :class="['ws-bp-tab', { 'is-active': activeTab === 'blocking' }]"
          @click="activeTab = 'blocking'"
        >
          <span>{{ isZh ? '站位骨架故事板' : 'Blocking Blueprint' }}</span>
          <span v-if="blockingUrl" class="ws-bp-dot ok" />
          <span v-else-if="isComplex" class="ws-bp-rec-pill">{{ isZh ? '复杂镜推荐' : 'Recommended' }}</span>
        </button>
        <span class="tag" style="font-size:10px" :title="isZh ? '默认无需生成，用于需要修改调优构图、站位或切镜时按需使用' : 'Optional on-demand shot tuning tool'">
          {{ isZh ? '按需调优' : 'On-demand' }}
        </span>
        <span
          v-if="stagingLockSummary"
          class="tag tag-accent"
          style="font-size:10px"
          :title="stagingLockSummary.tooltip"
        >
          🔒 {{ stagingLockSummary.label }}
        </span>
      </div>

      <div class="ws-storyboard-actions">
        <label
          v-if="hasPrevVideo || prevTailUrl"
          class="chain-tail-toggle"
          :title="isZh ? '绘制故事板时自动将上一镜头视频结尾帧作为参考图1，确保首格无缝承接上镜落幅' : 'Include previous shot ending frame as Ref #1 when drawing storyboard'"
        >
          <input v-model="includePrevTail" type="checkbox" />
          <span>{{ isZh ? '参考上镜尾帧' : 'Ref Prev Tail' }}</span>
        </label>
        <span
          v-if="multiRefSummary"
          class="tag mono"
          :title="multiRefSummary.tooltip"
        >
          {{ isZh ? `多参 ${multiRefSummary.count} 张` : `${multiRefSummary.count} refs` }}
        </span>

        <template v-if="activeTab === 'narrative'">
          <span v-if="isRewriting" class="tag tag-accent">
            {{ isZh ? '视觉模型精写中…' : 'VLM rewriting…' }}
          </span>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="isSynthesizingPrompt || isPendingSheet"
            :title="isZh ? '按需起草含镜号、景别递进与时间码场记的电影台本提示词供修改' : 'Draft cinema storyboard prompt on demand'"
            @click="$emit('synthesizePrompt')"
          >
            <Loader2 v-if="isSynthesizingPrompt" :size="11" class="animate-spin" />
            <span>{{ isZh ? '生成台本词' : 'Draft Prompt' }}</span>
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="isPendingSheet"
            :title="isZh ? '参考上一镜尾帧与本镜全部绑定多参生成调优故事板（不自动覆盖已有视频提示词）' : 'Draw storyboard using prev tail frame + bound multi-references'"
            @click="$emit('drawSheet', false, includePrevTail)"
          >
            <Loader2 v-if="isPendingSheet" :size="11" class="animate-spin" />
            <span>{{ sheetUrl ? (isZh ? '重画故事板' : 'Redraw Sheet') : (isZh ? '生成故事板' : 'Draw Sheet') }}</span>
          </button>
          <button
            v-if="sheetUrl"
            type="button"
            class="btn btn-sm"
            :disabled="isRewriting || isGeneratingVideoPrompt"
            @click="$emit('rewritePrompt')"
          >
            <Loader2 v-if="isRewriting || isGeneratingVideoPrompt" :size="11" class="animate-spin" />
            <Sparkles v-else :size="11" />
            <span>{{ isZh ? '看图更新视频词' : 'VLM Rewrite' }}</span>
          </button>
        </template>

        <template v-else>
          <button
            type="button"
            class="btn btn-sm"
            @click="openCanvasModal"
          >
            <span>{{ isZh ? '可视化站位画布' : 'Staging Canvas' }}</span>
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="isDerivingStaging || isPendingBlocking"
            @click="$emit('deriveStaging')"
          >
            <Loader2 v-if="isDerivingStaging" :size="11" class="animate-spin" />
            <span>{{ isZh ? 'AI 推演走位机位' : 'AI Staging' }}</span>
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="isPendingBlocking"
            @click="$emit('drawBlocking', false, includePrevTail)"
          >
            <Loader2 v-if="isPendingBlocking" :size="11" class="animate-spin" />
            <span>{{ blockingUrl ? (isZh ? '重画站位图' : 'Redraw Blocking') : (isZh ? '生成站位骨架图' : 'Draw Blocking') }}</span>
          </button>
        </template>
      </div>
    </header>

    <!-- Tab 1: 图1 电影多格叙事分镜故事板 -->
    <div v-if="activeTab === 'narrative'" class="ws-storyboard-body">
      <div
        class="ws-storyboard-thumb-wrap"
        @click="sheetUrl ? $emit('zoomImage', sheetUrl, isZh ? `分镜 #${shotNumber} 叙事故事板` : `Shot #${shotNumber} Storyboard Sheet`) : $emit('drawSheet', false, includePrevTail)"
      >
        <img
          v-if="sheetUrl"
          :src="thumbUrl(sheetUrl)"
          :alt="isZh ? '分镜故事板' : 'Storyboard Sheet'"
          loading="lazy"
          @error="$emit('thumbError', $event, sheetUrl)"
        />
        <div v-else class="ws-storyboard-thumb-empty">
          <Loader2 v-if="isPendingSheet" :size="18" class="animate-spin" />
          <Sparkles v-else :size="16" />
          <span>
            {{ isPendingSheet
              ? (isZh ? '正在参考尾帧+多参绘制故事板…' : 'Drawing storyboard with prev tail & refs…')
              : (isZh ? '默认无需生成 · 点击按需绘制调优故事板' : 'Optional · Click to draw tuning sheet') }}
          </span>
        </div>
        <span v-if="sheetUrl" class="ws-storyboard-badge-pill">
          {{ isZh ? '镜号/景别台本 · 放大' : 'Sheet · Zoom' }}
        </span>
      </div>
      <label class="field ws-desc-field is-main">
        <span class="field-label">
          {{ isZh ? '故事板调优提示词 (image_prompt · 默认留空，按需手写或点「生成台本词」)' : 'Storyboard Tuning Prompt (image_prompt · optional)' }}
        </span>
        <textarea
          :value="storyboard.image_prompt || storyboard.imagePrompt || ''"
          class="textarea ws-desc-textarea"
          rows="3"
          :placeholder="isZh ? '默认无需生成提示词与故事板；需要调优本镜构图/切镜时，可手写修改意见或点右上角「生成台本词」，点「生成故事板」将自动参考上一镜尾帧+绑定多参出图' : 'Optional: leave blank by default; write tuning notes or click Draft Prompt, then Draw Sheet (auto-uses prev tail frame + multi-refs)'"
          @blur="$emit('updateField', 'image_prompt', ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
    </div>

    <!-- Tab 2: 图2《场景与走位设计》站位骨架故事板 -->
    <div v-else class="ws-storyboard-body">
      <div
        class="ws-storyboard-thumb-wrap is-blocking"
        @click="blockingUrl ? $emit('zoomImage', blockingUrl, isZh ? `分镜 #${shotNumber} 场景与走位设计` : `Shot #${shotNumber} Scene & Blocking Design`) : $emit('drawBlocking', false)"
      >
        <img
          v-if="blockingUrl"
          :src="thumbUrl(blockingUrl)"
          :alt="isZh ? '场景与走位设计' : 'Scene & Blocking Design'"
          loading="lazy"
          @error="$emit('thumbError', $event, blockingUrl)"
        />
        <div v-else class="ws-storyboard-thumb-empty">
          <Loader2 v-if="isPendingBlocking" :size="18" class="animate-spin" />
          <Sparkles v-else :size="16" />
          <span>
            {{ isPendingBlocking
              ? (isZh ? '正在绘制《场景与走位设计》…' : 'Drawing blocking blueprint…')
              : (isZh ? '点击生成图2 场景与走位设计图' : 'Click to draw blocking blueprint') }}
          </span>
        </div>
        <span v-if="blockingUrl" class="ws-storyboard-badge-pill is-blocking">
          {{ isZh ? '场景与走位设计 · 放大' : 'Blocking · Zoom' }}
        </span>
      </div>
      <label class="field ws-desc-field is-main">
        <span class="field-label">
          {{ isZh ? '站位骨架提示词 (blocking_prompt · 俯视建筑透视 + 走位虚线 + 机位1/2 + 右侧图例)' : 'Blocking Blueprint Prompt (blocking_prompt)' }}
        </span>
        <textarea
          :value="storyboard.blocking_prompt || storyboard.blockingPrompt || ''"
          class="textarea ws-desc-textarea"
          rows="3"
          :placeholder="isZh ? '描述《场景与走位设计》俯视45°建筑透视线稿、前中后景角色站位、虚线走位箭头与机位1/机位2；可点上方「AI 推演走位机位」或「可视化站位画布」自动生成' : 'Describe overhead 45° architectural blocking sketch, character positions, dashed arrows, and camera setups'"
          @blur="$emit('updateField', 'blocking_prompt', ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
    </div>

    <!-- 可视化二维站位与机位拖拽画布弹窗 -->
    <div v-if="canvasOpen" class="overlay" @click.self="canvasOpen = false">
      <div class="dialog staging-canvas-dialog">
        <header class="dialog-head">
          <h2 class="dialog-title">
            {{ isZh ? `分镜 #${shotNumber} · 场景与走位骨架编辑器` : `Shot #${shotNumber} · Staging & Camera Blueprint` }}
          </h2>
          <button type="button" class="btn btn-ghost btn-icon" @click="canvasOpen = false">✕</button>
        </header>

        <div class="dialog-body staging-canvas-body">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px">
            <label class="field">
              <span class="field-label">{{ isZh ? '物理子区域（sub_zone · 跨区自动阻断前镜尾帧污染）' : 'Sub-Zone (gates prev-tail cross-zone bleed)' }}</span>
              <input
                v-model="draftPlan.sub_zone"
                class="input"
                :placeholder="isZh ? '如：礼堂倒数第三排座位区 / 礼堂主席台讲台区' : 'e.g. Auditorium Back-Row Seats / Stage Podium'"
              />
            </label>
            <label class="field">
              <span class="field-label">{{ isZh ? '场次分组 ID（sequence_id · 同组一键同步）' : 'Sequence ID (for batch sync)' }}</span>
              <input
                v-model="draftPlan.sequence_id"
                class="input"
                :placeholder="isZh ? '如：seq_1_auditorium_seats' : 'e.g. seq_1_auditorium_seats'"
              />
            </label>
          </div>
          <label class="field" style="margin-bottom:8px">
            <span class="field-label">{{ isZh ? '场内动态人群 / 环境状态（crowd_state · 覆写空镜参考图的无人空场）' : 'Live Occupancy / Crowd State (overrides empty scene ref)' }}</span>
            <input
              v-model="draftPlan.crowd_state"
              class="input"
              :placeholder="isZh ? '如：全场坐满约500名身穿黑色学士袍的毕业生，严禁退化为空座位' : 'e.g. 500 graduates in black gowns filling every seat; never empty'"
            />
          </label>
          <div style="display:grid;grid-template-columns:160px 1fr;gap:8px;margin-bottom:8px">
            <label class="field">
              <span class="field-label">{{ isZh ? '机位轴线朝向' : 'Camera Axis' }}</span>
              <select v-model="draftPlan.camera_axis" class="input">
                <option value="forward">{{ isZh ? '正向主轴 (forward)' : 'Forward' }}</option>
                <option value="reverse">{{ isZh ? '180°反打 (reverse)' : 'Reverse (180°)' }}</option>
                <option value="side_left">{{ isZh ? '左侧拍 (side_left)' : 'Side Left' }}</option>
                <option value="side_right">{{ isZh ? '右侧拍 (side_right)' : 'Side Right' }}</option>
                <option value="overhead">{{ isZh ? '俯拍 (overhead)' : 'Overhead' }}</option>
              </select>
            </label>
            <label class="field">
              <span class="field-label">{{ isZh ? '主体背后固定背景锚点与禁项（background_behind_subject）' : 'Background Behind Subject (anti-flip anchor)' }}</span>
              <input
                v-model="draftPlan.background_behind_subject"
                class="input"
                :placeholder="isZh ? '如：小舟背后必须是后排黑袍学生席与后墙，严禁出现前方主席台巨幕' : 'e.g. Seated students & rear wall behind subject; never show front stage screen'"
              />
            </label>
          </div>
          <label class="field" style="margin-bottom:10px">
            <span class="field-label">{{ isZh ? '建筑空间几何布局（scene_layout）' : 'Architectural Scene Layout' }}</span>
            <input
              v-model="draftPlan.scene_layout"
              class="input"
              :placeholder="isZh ? '如：挑高礼堂，后景中央设高台与双人沙发，中景左右对称圆桌宾客，前景留出宽阔中央通道' : 'e.g. Grand hall with raised stage in back center, round banquet tables on sides, wide center aisle'"
            />
          </label>

          <div class="staging-workspace">
            <!-- 左侧可拖拽二维俯视空间画布 -->
            <div
              ref="floorRef"
              class="staging-floorplan"
              @pointermove="onFloorPointerMove"
              @pointerup="onFloorPointerUp"
              @pointerleave="onFloorPointerUp"
            >
              <div class="staging-zone-band is-bg"><span>{{ isZh ? '后景 (Background)' : 'Background' }}</span></div>
              <div class="staging-zone-band is-mid"><span>{{ isZh ? '中景 (Midground)' : 'Midground' }}</span></div>
              <div class="staging-zone-band is-fg"><span>{{ isZh ? '前景 (Foreground)' : 'Foreground' }}</span></div>

              <!-- 角色/道具可拖拽棋子 -->
              <div
                v-for="(el, idx) in draftPlan.elements"
                :key="el.id"
                :class="['staging-token', 'is-' + el.kind]"
                :style="{ left: `${el.x}%`, top: `${el.y}%` }"
                @pointerdown.stop="startDrag('element', idx, $event)"
              >
                <span class="staging-token-name">{{ el.name }}</span>
                <span v-if="el.prop_note" class="staging-token-sub">{{ el.prop_note }}</span>
              </div>

              <!-- 摄影机机位可拖拽图标 -->
              <div
                v-for="(cam, idx) in draftPlan.cameras"
                :key="'cam-' + cam.number"
                class="staging-token is-camera"
                :style="{ left: `${cam.x}%`, top: `${cam.y}%` }"
                @pointerdown.stop="startDrag('camera', idx, $event)"
              >
                <span class="staging-token-name">🎥 {{ cam.label }}</span>
                <span class="staging-token-sub">{{ cam.shot_type }}</span>
              </div>
            </div>

            <!-- 右侧属性与机位配置面板 -->
            <div class="staging-sidebar">
              <div class="staging-side-section">
                <div class="staging-side-title">{{ isZh ? '出场角色 / 道具（拖动左侧棋子调方位）' : 'Cast & Props (drag on floorplan)' }}</div>
                <div v-for="(el, idx) in draftPlan.elements" :key="el.id" class="staging-item-row">
                  <strong>{{ el.name }}</strong>
                  <select
                    v-if="el.kind === 'character'"
                    v-model="el.posture"
                    class="input input-xs"
                    style="max-width:96px"
                    :title="isZh ? '锁定人物坐站姿态（防无故起身走动）' : 'Lock character posture'"
                  >
                    <option value="">{{ isZh ? '姿态不限' : 'Any' }}</option>
                    <option value="seated">{{ isZh ? '坐姿锁定' : 'Seated' }}</option>
                    <option value="standing">{{ isZh ? '站姿锁定' : 'Standing' }}</option>
                    <option value="walking">{{ isZh ? '行走移动' : 'Walking' }}</option>
                  </select>
                  <input
                    v-model="el.prop_note"
                    class="input input-xs"
                    :placeholder="isZh ? '持物/状态（如：持礼物盒）' : 'Held prop / state'"
                  />
                  <input
                    v-model="el.move_note"
                    class="input input-xs"
                    :placeholder="isZh ? '走位/视线虚线说明' : 'Movement / sightline'"
                  />
                  <button type="button" class="btn btn-ghost btn-xs" @click="draftPlan.elements.splice(idx, 1)">✕</button>
                </div>
                <div class="staging-add-row">
                  <input
                    v-model="newElementName"
                    class="input input-xs"
                    :placeholder="isZh ? '补充群演/道具（如：宾客）' : 'Add extra/group'"
                    @keyup.enter="addExtraElement"
                  />
                  <button type="button" class="btn btn-xs" @click="addExtraElement">{{ isZh ? '+ 添加' : '+ Add' }}</button>
                </div>
              </div>

              <div class="staging-side-section">
                <div class="staging-side-title">{{ isZh ? '摄影机机位设置' : 'Camera Rigs' }}</div>
                <div v-for="(cam, idx) in draftPlan.cameras" :key="'edit-cam-' + idx" class="staging-item-row">
                  <strong>{{ cam.label }}</strong>
                  <input
                    v-model="cam.shot_type"
                    class="input input-xs"
                    :placeholder="isZh ? '景别/机位（如：过肩镜头）' : 'Shot type'"
                  />
                  <button v-if="draftPlan.cameras.length > 1" type="button" class="btn btn-ghost btn-xs" @click="draftPlan.cameras.splice(idx, 1)">✕</button>
                </div>
                <button type="button" class="btn btn-xs" style="margin-top:4px" @click="addCameraRig">
                  {{ isZh ? '+ 新增机位' : '+ Add Camera' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <footer class="dialog-foot">
          <button type="button" class="btn" @click="canvasOpen = false">{{ isZh ? '取消' : 'Cancel' }}</button>
          <button type="button" class="btn" @click="saveCanvasPlan(false)">{{ isZh ? '仅保存本镜站位' : 'Save Shot Staging' }}</button>
          <button type="button" class="btn" @click="syncSequenceCanvasPlan">
            {{ isZh ? '保存并同步同场次分镜' : 'Save & Sync Sequence' }}
          </button>
          <button type="button" class="btn btn-primary" @click="saveCanvasPlan(true)">
            {{ isZh ? '保存并生成图2 站位骨架图' : 'Save & Draw Blueprint' }}
          </button>
        </footer>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Loader2, Sparkles } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  storyboard: any
  shotNumber: number
  sheetUrl: string
  blockingUrl: string
  prevTailUrl?: string
  hasPrevVideo?: boolean
  multiRefSummary?: { count: number; tooltip: string } | null
  isComplex: boolean
  isPendingSheet: boolean
  isPendingBlocking: boolean
  isRewriting: boolean
  isGeneratingVideoPrompt: boolean
  isSynthesizingPrompt: boolean
  isDerivingStaging: boolean
  boundCharacters: Array<{ id: number; name: string }>
  boundProps: Array<{ id: number; name: string }>
  sceneLocation?: string
  thumbUrl: (relPath: string) => string
}>()

const emit = defineEmits<{
  (e: 'updateField', field: string, value: any): void
  (e: 'drawSheet', autoRewrite: boolean, includePrevTail: boolean): void
  (e: 'synthesizePrompt'): void
  (e: 'rewritePrompt'): void
  (e: 'deriveStaging'): void
  (e: 'drawBlocking', autoChainStoryboard: boolean, includePrevTail: boolean): void
  (e: 'saveStagingPlan', plan: any, autoDraw: boolean): void
  (e: 'syncSequenceStaging', plan: any): void
  (e: 'zoomImage', relPath: string, title: string): void
  (e: 'thumbError', ev: Event, relPath: string): void
}>()

const { locale } = useI18n()
const isZh = computed(() => String(locale.value || '').startsWith('zh'))
const activeTab = ref<'narrative' | 'blocking'>('narrative')
const includePrevTail = ref(true)
const canvasOpen = ref(false)
useDismissibleLayer({
  open: canvasOpen,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { canvasOpen.value = false },
})
const floorRef = ref<HTMLElement | null>(null)
const newElementName = ref('')

const draftPlan = ref<{
  is_complex: boolean
  sequence_id: string
  sub_zone: string
  crowd_state: string
  camera_axis: string
  background_behind_subject: string
  scene_layout: string
  elements: Array<any>
  cameras: Array<any>
}>({
  is_complex: true,
  sequence_id: '',
  sub_zone: '',
  crowd_state: '',
  camera_axis: 'forward',
  background_behind_subject: '',
  scene_layout: '',
  elements: [],
  cameras: [],
})

const stagingLockSummary = computed(() => {
  const raw = props.storyboard?.staging_json || props.storyboard?.stagingJson
  if (!raw) return null
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!parsed || typeof parsed !== 'object') return null
    const subZone = String(parsed.sub_zone || '').trim()
    const crowd = String(parsed.crowd_state || '').trim()
    if (!subZone && !crowd) return null
    const label = subZone ? subZone.slice(0, 12) : (isZh.value ? '已锁动态环境' : 'Scene Locked')
    const tooltip = [
      subZone ? `${isZh.value ? '子区域' : 'Sub-zone'}: ${subZone}` : '',
      crowd ? `${isZh.value ? '场内状态' : 'Crowd'}: ${crowd}` : '',
      parsed.background_behind_subject ? `${isZh.value ? '背后锚点' : 'Behind'}: ${parsed.background_behind_subject}` : '',
    ].filter(Boolean).join('\n')
    return { label, tooltip }
  } catch {
    return null
  }
})

watch(() => props.storyboard?.id, () => {
  activeTab.value = 'narrative'
  canvasOpen.value = false
})

function buildInitialDraftPlan() {
  const raw = props.storyboard?.staging_json || props.storyboard?.stagingJson
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (parsed && typeof parsed === 'object') {
        return {
          is_complex: true,
          sequence_id: parsed.sequence_id || '',
          sub_zone: parsed.sub_zone || props.storyboard?.location || props.sceneLocation || '',
          crowd_state: parsed.crowd_state || '',
          camera_axis: parsed.camera_axis || 'forward',
          background_behind_subject: parsed.background_behind_subject || '',
          scene_layout: parsed.scene_layout || props.sceneLocation || '',
          elements: Array.isArray(parsed.elements) ? parsed.elements.map((e: any) => ({ posture: '', position_lock: true, ...e })) : [],
          cameras: Array.isArray(parsed.cameras) ? parsed.cameras.map((c: any) => ({ ...c })) : [],
        }
      }
    } catch {}
  }

  const elements: any[] = []
  const chars = props.boundCharacters || []
  const charCoords = [
    { x: 50, y: 74 },
    { x: 36, y: 26 },
    { x: 64, y: 26 },
    { x: 24, y: 52 },
    { x: 76, y: 52 },
  ]
  chars.forEach((c, idx) => {
    const pos = charCoords[idx % charCoords.length]
    elements.push({
      id: `char_${c.id}`,
      kind: 'character',
      ref_id: c.id,
      name: c.name,
      posture: '',
      position_lock: true,
      prop_note: '',
      move_note: '',
      x: pos.x,
      y: pos.y,
    })
  })
  ;(props.boundProps || []).forEach((p, idx) => {
    elements.push({
      id: `prop_${p.id}`,
      kind: 'prop',
      ref_id: p.id,
      name: p.name,
      prop_note: '',
      move_note: '',
      x: idx % 2 === 0 ? 58 : 42,
      y: 66,
    })
  })

  return {
    is_complex: true,
    sequence_id: '',
    sub_zone: props.storyboard?.location || props.sceneLocation || '',
    crowd_state: '',
    camera_axis: 'forward',
    background_behind_subject: '',
    scene_layout: props.sceneLocation || '',
    elements,
    cameras: [
      { number: 1, label: isZh.value ? '机位1' : 'Camera 1', shot_type: isZh.value ? '过肩镜头' : 'Over-the-Shoulder', angle: isZh.value ? '平视' : 'Eye-level', x: 18, y: 82, target_x: 52, target_y: 28 },
      { number: 2, label: isZh.value ? '机位2' : 'Camera 2', shot_type: isZh.value ? '平视中近景' : 'Medium Close-Up', angle: isZh.value ? '平视' : 'Eye-level', x: 82, y: 82, target_x: 48, target_y: 56 },
    ],
  }
}

function openCanvasModal() {
  draftPlan.value = buildInitialDraftPlan()
  canvasOpen.value = true
}

const dragging = ref<{ type: 'element' | 'camera'; idx: number } | null>(null)
function startDrag(type: 'element' | 'camera', idx: number, ev: PointerEvent) {
  dragging.value = { type, idx }
  ;(ev.currentTarget as HTMLElement)?.setPointerCapture?.(ev.pointerId)
}
function onFloorPointerMove(ev: PointerEvent) {
  if (!dragging.value || !floorRef.value) return
  const rect = floorRef.value.getBoundingClientRect()
  const x = Math.min(94, Math.max(6, Math.round(((ev.clientX - rect.left) / rect.width) * 100)))
  const y = Math.min(94, Math.max(6, Math.round(((ev.clientY - rect.top) / rect.height) * 100)))
  if (dragging.value.type === 'element') {
    const el = draftPlan.value.elements[dragging.value.idx]
    if (el) { el.x = x; el.y = y }
  } else {
    const cam = draftPlan.value.cameras[dragging.value.idx]
    if (cam) { cam.x = x; cam.y = y }
  }
}
function onFloorPointerUp() {
  dragging.value = null
}

function addExtraElement() {
  const name = newElementName.value.trim()
  if (!name) return
  draftPlan.value.elements.push({
    id: `grp_${Date.now()}`,
    kind: 'group',
    name,
    prop_note: '',
    move_note: '',
    x: 50,
    y: 50,
  })
  newElementName.value = ''
}

function addCameraRig() {
  const nextNum = draftPlan.value.cameras.length + 1
  draftPlan.value.cameras.push({
    number: nextNum,
    label: isZh.value ? `机位${nextNum}` : `Camera ${nextNum}`,
    shot_type: isZh.value ? '特写' : 'Close-Up',
    angle: isZh.value ? '平视' : 'Eye-level',
    x: 50,
    y: 86,
    target_x: 50,
    target_y: 40,
  })
}

function buildNormalizedCanvasPlan() {
  return {
    is_complex: true,
    sequence_id: String(draftPlan.value.sequence_id || '').trim() || undefined,
    sub_zone: String(draftPlan.value.sub_zone || '').trim() || undefined,
    crowd_state: String(draftPlan.value.crowd_state || '').trim() || undefined,
    camera_axis: String(draftPlan.value.camera_axis || '').trim() || undefined,
    background_behind_subject: String(draftPlan.value.background_behind_subject || '').trim() || undefined,
    scene_layout: draftPlan.value.scene_layout,
    elements: draftPlan.value.elements.map((el: any) => ({
      ...el,
      posture: String(el.posture || '').trim() || undefined,
      position_lock: el.posture === 'walking' ? false : (el.position_lock !== false),
      depth: el.y < 34 ? 'background' : el.y > 66 ? 'foreground' : 'midground',
      horizontal: el.x < 34 ? 'left' : el.x > 66 ? 'right' : 'center',
    })),
    cameras: draftPlan.value.cameras,
  }
}

function saveCanvasPlan(autoDraw: boolean) {
  const normalized = buildNormalizedCanvasPlan()
  canvasOpen.value = false
  emit('saveStagingPlan', normalized, autoDraw)
}

function syncSequenceCanvasPlan() {
  const normalized = buildNormalizedCanvasPlan()
  canvasOpen.value = false
  emit('syncSequenceStaging', normalized)
}

defineExpose({ openCanvasModal })
</script>
