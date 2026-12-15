<template>
  <Teleport to="body">
    <div v-if="item" class="lb-mask" @click.self="$emit('close')">
      <div class="lb-dialog" @click.stop>
        <!-- 顶部信息栏 -->
        <div class="lb-head">
          <div class="lb-title-wrap">
            <img
              v-if="item.kind === 'character' && item.character.thumb_path"
              :src="mediaUrl(item.character.thumb_path)"
              class="lb-mini-avatar"
            />
            <div class="lb-title-meta">
              <div class="lb-title">
                {{ item.kind === 'character' ? item.character.name : item.title }}
              </div>
              <div v-if="subtitleText" class="lb-sub">{{ subtitleText }}</div>
            </div>
          </div>

          <div class="lb-head-actions">
            <button
              v-if="item.kind === 'character' && activeBbox && isShowingFullFrame"
              type="button"
              class="lb-pill-btn"
              :class="{ on: showBox }"
              @click="showBox = !showBox"
            >
              <Scan :size="13" />
              {{ showBox ? '隐藏人物框' : '显示人物框' }}
            </button>
            <button
              v-if="item.kind === 'character' && activeAppearance"
              type="button"
              class="lb-pill-btn primary"
              @click="onJumpToPlayer"
            >
              <Play :size="13" />
              在播放器定位 (<template v-if="activeAppearance.episodeNo">第{{ activeAppearance.episodeNo }}集 </template>#{{ activeAppearance.segmentIdx }} · {{ Number(activeAppearance.anchorTimeSec ?? 0).toFixed(1) }}s)
            </button>
            <button type="button" class="lb-close" title="关闭 (Esc)" @click="$emit('close')">
              <X :size="18" />
            </button>
          </div>
        </div>

        <!-- 多出场帧切换条（角色预览模式） -->
        <div
          v-if="item.kind === 'character' && appearances.length > 1"
          class="lb-appearances"
        >
          <span class="lb-app-label">出场帧 ({{ appearances.length }})：</span>
          <button
            v-for="(app, idx) in appearances"
            :key="`lb-app-${app.segmentId}-${idx}`"
            type="button"
            class="lb-app-chip"
            :class="{ active: idx === activeAppIdx }"
            @click="activeAppIdx = idx"
          >
            <template v-if="app.episodeNo">第{{ app.episodeNo }}集 </template>#{{ app.segmentIdx }} · {{ Number(app.anchorTimeSec ?? 0).toFixed(1) }}s
            <template v-if="app.screenPosition"> ({{ app.screenPosition }})</template>
          </button>
        </div>

        <!-- 高清主图区 -->
        <div class="lb-stage">
          <div v-if="loadingFrame && !displayUrl" class="lb-loading">
            <Loader2 :size="20" class="spin" />
            <span>正在加载高清原片帧…</span>
          </div>
          <div v-else-if="displayUrl" class="frame-inline-wrap">
            <img :src="displayUrl" class="lb-img" alt="" />
            <!-- 仅在展示原片完整帧时叠加精确百分比人物定位框 -->
            <div
              v-if="item.kind === 'character' && isShowingFullFrame && showBox && activeBbox"
              class="lb-bbox"
              :style="bboxStyle(activeBbox)"
            >
              <span class="lb-bbox-tag">
                {{ item.character.name }}
                <template v-if="activeAppearance?.screenPosition"> · {{ activeAppearance.screenPosition }}</template>
              </span>
            </div>
            <div v-if="loadingFrame" class="lb-loading-badge">
              <Loader2 :size="12" class="spin" />
              加载 1080P 原帧…
            </div>
          </div>
          <div v-else class="lb-empty">暂无可预览图片</div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { Loader2, Play, Scan, X } from 'lucide-vue-next'
import { mediaUrl, replaceAPI } from '~/composables/useReplaceApi'

export type ReplaceLightboxItem =
  | { kind: 'character'; character: any }
  | { kind: 'image'; src: string; title: string; subtitle?: string }

const props = defineProps<{
  projectId: number
  item: ReplaceLightboxItem | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'jump', segmentId: number, timeSec: number, episodeId?: number): void
}>()

const activeAppIdx = ref(0)
const showBox = ref(true)
const loadingFrame = ref(false)
const hdFrameUrl = ref('')
const isShowingFullFrame = ref(false)

const appearances = computed<any[]>(() => {
  if (props.item?.kind !== 'character') return []
  return Array.isArray(props.item.character?.appearances) ? props.item.character.appearances : []
})

const activeAppearance = computed<any | null>(() => appearances.value[activeAppIdx.value] || null)

const activeBbox = computed<[number, number, number, number] | null>(() => {
  const b = activeAppearance.value?.bbox
  return Array.isArray(b) && b.length === 4 ? b : null
})

const subtitleText = computed(() => {
  if (!props.item) return ''
  if (props.item.kind === 'image') return props.item.subtitle || ''
  return activeAppearance.value?.originalAppearance
    || props.item.character?.original_appearance
    || props.item.character?.original_description
    || ''
})

const displayUrl = computed(() => {
  if (!props.item) return ''
  if (props.item.kind === 'image') return mediaUrl(props.item.src)
  if (hdFrameUrl.value) return hdFrameUrl.value
  return mediaUrl(props.item.character?.thumb_path)
})

function bboxStyle(bbox: [number, number, number, number]) {
  return {
    left: `${bbox[0] * 100}%`,
    top: `${bbox[1] * 100}%`,
    width: `${bbox[2] * 100}%`,
    height: `${bbox[3] * 100}%`,
  }
}

let reqSeq = 0
async function loadActiveCharacterFrame() {
  const seq = ++reqSeq
  hdFrameUrl.value = ''
  isShowingFullFrame.value = false
  if (props.item?.kind !== 'character') return
  const app = activeAppearance.value
  if (!app?.segmentId) return

  loadingFrame.value = true
  try {
    const res = await replaceAPI.getSegmentFrame(
      props.projectId,
      Number(app.segmentId),
      Number(app.anchorTimeSec ?? 0),
    )
    if (seq !== reqSeq) return
    if (res?.frame_path) {
      hdFrameUrl.value = mediaUrl(res.frame_path)
      isShowingFullFrame.value = true
    }
  } catch {
    // 若对应分段已重切删除，静默回退到角色缩略图
  } finally {
    if (seq === reqSeq) loadingFrame.value = false
  }
}

watch(
  () => props.item,
  () => {
    activeAppIdx.value = 0
    showBox.value = true
    void loadActiveCharacterFrame()
  },
  { immediate: true },
)

watch(activeAppIdx, () => {
  if (props.item?.kind === 'character') {
    void loadActiveCharacterFrame()
  }
})

function onJumpToPlayer() {
  if (!activeAppearance.value?.segmentId) return
  emit(
    'jump',
    Number(activeAppearance.value.segmentId),
    Number(activeAppearance.value.anchorTimeSec ?? 0),
    activeAppearance.value.episodeId ? Number(activeAppearance.value.episodeId) : undefined,
  )
  emit('close')
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.item) {
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', onKeyDown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))
</script>

<style scoped>
.lb-mask {
  position: fixed;
  inset: 0;
  z-index: 220;
  background: rgba(8, 10, 16, 0.82);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.lb-dialog {
  max-width: 92vw;
  max-height: 92vh;
  background: #12151f;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}
.lb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.03);
}
.lb-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.lb-mini-avatar {
  width: 36px;
  height: 36px;
  border-radius: 7px;
  object-fit: cover;
  border: 1px solid rgba(255, 255, 255, 0.18);
  flex-shrink: 0;
}
.lb-title-meta {
  min-width: 0;
}
.lb-title {
  font-size: 14px;
  font-weight: 700;
  color: #f8fafc;
}
.lb-sub {
  font-size: 12px;
  color: #94a3b8;
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 52vw;
}
.lb-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.lb-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: rgba(255, 255, 255, 0.08);
  color: #e2e8f0;
  font-size: 12px;
  cursor: pointer;
}
.lb-pill-btn:hover {
  background: rgba(255, 255, 255, 0.15);
}
.lb-pill-btn.on {
  border-color: #22c55e;
  color: #86efac;
  background: rgba(34, 197, 94, 0.16);
}
.lb-pill-btn.primary {
  border-color: #6366f1;
  background: #4f46e5;
  color: #fff;
}
.lb-pill-btn.primary:hover {
  background: #4338ca;
}
.lb-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.15);
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
}
.lb-close:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
}
.lb-appearances {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.02);
}
.lb-app-label {
  font-size: 11.5px;
  color: #94a3b8;
}
.lb-app-chip {
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  cursor: pointer;
}
.lb-app-chip:hover {
  border-color: #818cf8;
  color: #fff;
}
.lb-app-chip.active {
  border-color: #6366f1;
  background: rgba(99, 102, 241, 0.25);
  color: #fff;
  font-weight: 600;
}
.lb-stage {
  padding: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
  min-width: 360px;
  min-height: 240px;
}
.frame-inline-wrap {
  position: relative;
  display: inline-block;
  line-height: 0;
}
.lb-img {
  display: block;
  max-width: 86vw;
  max-height: 76vh;
  width: auto;
  height: auto;
  border-radius: 8px;
  object-fit: contain;
}
.lb-bbox {
  position: absolute;
  border: 2.5px solid #22c55e;
  border-radius: 6px;
  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.55), inset 0 0 18px rgba(34, 197, 94, 0.18);
  pointer-events: none;
}
.lb-bbox-tag {
  position: absolute;
  left: -2px;
  top: -26px;
  white-space: nowrap;
  padding: 3px 8px;
  border-radius: 6px;
  background: #16a34a;
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
}
.lb-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #cbd5e1;
  font-size: 13px;
}
.lb-loading-badge {
  position: absolute;
  right: 10px;
  bottom: 10px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.72);
  color: #e2e8f0;
  font-size: 11px;
  line-height: 1.2;
}
.lb-empty {
  color: #94a3b8;
  font-size: 13px;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>
