<template>
  <Teleport to="body">
    <Transition name="lb-fade">
      <div v-if="open && currentItem" class="lb-overlay" @click.self="close">
        <!-- 顶部信息与操作栏 -->
        <header class="lb-header">
          <div class="lb-meta">
            <span v-if="currentItem.tag" class="lb-tag">{{ currentItem.tag }}</span>
            <span v-if="currentItem.roleLabel" class="lb-role">{{ currentItem.roleLabel }}</span>
            <strong class="lb-title">{{ currentItem.title }}</strong>
            <span v-if="currentItem.subtitle" class="lb-sub">{{ currentItem.subtitle }}</span>
          </div>
          <div class="lb-actions">
            <span v-if="items.length > 1" class="lb-counter">{{ activeIndex + 1 }} / {{ items.length }}</span>
            <button class="lb-btn" :title="zoomed ? '适应窗口' : '放大查看原图 (1:1)'" @click="zoomed = !zoomed">
              <ZoomOut v-if="zoomed" :size="16" />
              <ZoomIn v-else :size="16" />
              <span>{{ zoomed ? '适应窗口' : '放大原图' }}</span>
            </button>
            <a :href="currentItem.src" target="_blank" rel="noopener" class="lb-btn" title="在新标签页打开原图">
              <ExternalLink :size="15" />
            </a>
            <button class="lb-btn lb-close" title="关闭 (ESC)" @click="close">
              <X :size="18" />
            </button>
          </div>
        </header>

        <!-- 主画布 -->
        <div class="lb-stage" :class="{ zoomed }" @click.self="close">
          <button v-if="items.length > 1" class="lb-nav lb-prev" title="上一张 (←)" @click.stop="prev">
            <ChevronLeft :size="24" />
          </button>

          <div class="lb-img-wrap" :class="{ zoomed }" @click.stop="zoomed = !zoomed">
            <img :src="currentItem.src" :alt="currentItem.title" class="lb-img" :class="{ zoomed }" />
          </div>

          <button v-if="items.length > 1" class="lb-nav lb-next" title="下一张 (→)" @click.stop="next">
            <ChevronRight :size="24" />
          </button>
        </div>

        <!-- 底部元信息 & 缩略图胶片条 -->
        <footer class="lb-footer">
          <div v-if="currentItem.meta" class="lb-meta-note">{{ currentItem.meta }}</div>
          <div v-if="items.length > 1" class="lb-strip">
            <button
              v-for="(it, idx) in items"
              :key="`${it.src}_${idx}`"
              class="lb-thumb"
              :class="{ active: idx === activeIndex }"
              @click="selectIndex(idx)"
            >
              <img :src="it.src" :alt="it.title" />
              <span v-if="it.tag" class="lb-thumb-tag">{{ it.tag }}</span>
            </button>
          </div>
        </footer>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ChevronLeft, ChevronRight, ExternalLink, X, ZoomIn, ZoomOut } from 'lucide-vue-next'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

export interface LightboxImageItem {
  src: string
  tag?: string
  roleLabel?: string
  title: string
  subtitle?: string
  meta?: string
}

const props = defineProps<{
  open: boolean
  items: LightboxImageItem[]
  initialIndex?: number
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const activeIndex = ref(0)
const zoomed = ref(false)

watch(
  () => [props.open, props.initialIndex, props.items.length] as const,
  ([isOpen, initIdx]) => {
    if (isOpen) {
      activeIndex.value = Math.max(0, Math.min(props.items.length - 1, Number(initIdx || 0)))
      zoomed.value = false
    }
  },
)

const currentItem = computed(() => props.items[activeIndex.value] || null)

function close() {
  emit('update:open', false)
}

useDismissibleLayer({
  open: () => Boolean(props.open && currentItem.value),
  priority: LAYER_PRIORITY.LIGHTBOX,
  onDismiss: () => close(),
})

function selectIndex(idx: number) {
  activeIndex.value = idx
  zoomed.value = false
}

function prev() {
  if (!props.items.length) return
  activeIndex.value = (activeIndex.value - 1 + props.items.length) % props.items.length
  zoomed.value = false
}

function next() {
  if (!props.items.length) return
  activeIndex.value = (activeIndex.value + 1) % props.items.length
  zoomed.value = false
}

function onKeydown(e: KeyboardEvent) {
  if (!props.open) return
  if (e.key === 'ArrowLeft') { e.preventDefault(); prev() }
  else if (e.key === 'ArrowRight') { e.preventDefault(); next() }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.lb-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(8, 11, 18, 0.92);
  backdrop-filter: blur(12px);
  display: flex;
  flex-direction: column;
  color: #f8fafc;
}
.lb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 20px;
  background: rgba(15, 23, 42, 0.85);
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}
.lb-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.lb-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 700;
  padding: 3px 9px;
  border-radius: 999px;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  color: #fff;
}
.lb-role {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(56, 189, 248, 0.16);
  color: #7dd3fc;
  border: 1px solid rgba(56, 189, 248, 0.3);
}
.lb-title {
  font-size: 14px;
  font-weight: 600;
  color: #f8fafc;
}
.lb-sub {
  font-size: 12px;
  color: #94a3b8;
}
.lb-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.lb-counter {
  font-size: 12px;
  color: #94a3b8;
  margin-right: 4px;
  font-variant-numeric: tabular-nums;
}
.lb-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(30, 41, 59, 0.85);
  color: #e2e8f0;
  font-size: 12px;
  cursor: pointer;
  text-decoration: none;
  transition: background 0.15s, border-color 0.15s;
}
.lb-btn:hover {
  background: rgba(51, 65, 85, 0.95);
  border-color: rgba(148, 163, 184, 0.45);
}
.lb-close {
  padding: 6px 8px;
}
.lb-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 18px 64px;
}
.lb-stage.zoomed {
  overflow: auto;
  align-items: flex-start;
  justify-content: flex-start;
  padding: 24px;
}
.lb-img-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
  max-width: 100%;
  max-height: 100%;
  cursor: zoom-in;
}
.lb-img-wrap.zoomed {
  max-width: none;
  max-height: none;
  margin: auto;
  cursor: zoom-out;
}
.lb-img {
  max-width: calc(100vw - 140px);
  max-height: calc(100vh - 175px);
  object-fit: contain;
  border-radius: 10px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  background: #0f172a;
}
.lb-img.zoomed {
  max-width: none;
  max-height: none;
  width: auto;
  height: auto;
}
.lb-nav {
  position: fixed;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 44px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(15, 23, 42, 0.8);
  color: #f8fafc;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 2;
  transition: background 0.15s, transform 0.15s;
}
.lb-nav:hover {
  background: rgba(99, 102, 241, 0.85);
}
.lb-prev { left: 16px; }
.lb-next { right: 16px; }
.lb-footer {
  padding: 10px 20px 14px;
  background: rgba(15, 23, 42, 0.88);
  border-top: 1px solid rgba(148, 163, 184, 0.14);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.lb-meta-note {
  font-size: 12px;
  color: #cbd5e1;
  max-width: 960px;
  text-align: center;
}
.lb-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-x: auto;
  max-width: 100%;
  padding: 2px 4px;
}
.lb-thumb {
  position: relative;
  width: 60px;
  height: 60px;
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  border: 2px solid transparent;
  background: #1e293b;
  padding: 0;
  cursor: pointer;
  opacity: 0.65;
  transition: opacity 0.15s, border-color 0.15s, transform 0.15s;
}
.lb-thumb:hover { opacity: 0.92; }
.lb-thumb.active {
  opacity: 1;
  border-color: #818cf8;
  transform: translateY(-2px);
}
.lb-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.lb-thumb-tag {
  position: absolute;
  bottom: 2px;
  left: 2px;
  right: 2px;
  font-size: 9px;
  font-weight: 700;
  text-align: center;
  background: rgba(15, 23, 42, 0.85);
  color: #e0e7ff;
  border-radius: 4px;
  padding: 1px 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lb-fade-enter-active, .lb-fade-leave-active { transition: opacity 0.16s ease; }
.lb-fade-enter-from, .lb-fade-leave-to { opacity: 0; }
</style>
