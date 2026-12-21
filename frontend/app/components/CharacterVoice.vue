<template>
  <section class="character-voice" :aria-label="t('characterVoice.forCharacter', { name: character.name })" @click.stop @keydown="onSectionKeydown">
    <div class="voice-heading">
      <div class="voice-label"><AudioLines :size="14" /><span>{{ t('characterVoice.title') }}</span></div>
      <div class="voice-actions">
        <button type="button" class="btn btn-sm" :disabled="busy" @click="openPicker">
          <Library :size="12" />
          {{ isZh ? '音色库' : 'Library' }}
        </button>
        <button type="button" class="btn btn-sm" :disabled="busy" @click="fileInput?.click()">
          <Loader2 v-if="busy" :size="12" class="animate-spin" />
          <Upload v-else :size="12" />
          {{ busy ? t('characterVoice.saving') : voiceUrl ? t('characterVoice.replace') : t('characterVoice.upload') }}
        </button>
      </div>
      <input ref="fileInput" class="voice-file-input" type="file" accept=".mp3,.wav,.m4a,.aac,audio/mpeg,audio/wav,audio/mp4,audio/aac" :disabled="busy" :aria-label="t('characterVoice.upload')" @change="upload" />
    </div>
    <template v-if="voiceUrl">
      <div class="voice-file-row">
        <span class="voice-filename" :title="voiceName">{{ voiceName }}</span>
        <button type="button" class="voice-remove" :disabled="busy" @click="remove">{{ t('characterVoice.remove') }}</button>
      </div>
      <audio :key="voiceUrl" :src="voiceUrl" controls preload="none" data-character-voice :aria-label="t('characterVoice.preview', { name: character.name })" @play="onPlay" @error="playbackError = true" />
      <p v-if="playbackError" class="voice-error" role="alert">{{ t('characterVoice.playbackError') }}</p>
    </template>
    <p v-else class="voice-hint">{{ t('characterVoice.empty') }}</p>
    <p class="voice-formats">{{ isZh ? '支持上传（自动录入音色库）或从跨剧音色库一键选用' : t('characterVoice.formats') }}</p>

    <!-- 跨剧音色库选择弹窗 -->
    <Teleport to="body">
      <div v-if="pickerOpen" class="voice-picker-mask" @click.self="closePicker">
        <div class="voice-picker-dialog" @click.stop>
          <div class="vp-head">
            <div>
              <div class="vp-title">{{ isZh ? `为「${character.name || '角色'}」选择音色` : `Select Voice for ${character.name || 'Character'}` }}</div>
              <div class="vp-sub">{{ isZh ? '同一个音色可跨多部剧、多个角色复用；也可直接上传新音色自动入库。' : 'Reuse any voice across dramas & characters, or upload a new one.' }}</div>
            </div>
            <button type="button" class="btn btn-icon btn-sm btn-ghost" @click="closePicker">
              <X :size="14" />
            </button>
          </div>

          <div class="vp-toolbar">
            <div class="vp-pills">
              <button type="button" :class="['vp-pill', { on: filterGender === 'all' }]" @click="filterGender = 'all'">{{ isZh ? '全部' : 'All' }}</button>
              <button type="button" :class="['vp-pill', { on: filterGender === 'male' }]" @click="filterGender = 'male'">{{ isZh ? '男声' : 'Male' }}</button>
              <button type="button" :class="['vp-pill', { on: filterGender === 'female' }]" @click="filterGender = 'female'">{{ isZh ? '女声' : 'Female' }}</button>
              <button type="button" :class="['vp-pill', { on: filterGender === 'child' }]" @click="filterGender = 'child'">{{ isZh ? '少年/童声' : 'Youth' }}</button>
              <button type="button" :class="['vp-pill', { on: filterGender === 'elder' }]" @click="filterGender = 'elder'">{{ isZh ? '长辈' : 'Elder' }}</button>
            </div>
            <input ref="searchInputEl" v-model.trim="searchKw" class="input vp-search" :placeholder="isZh ? '搜音色名 / 标签 / 剧名角色…' : 'Search voices…'" />
            <button type="button" class="btn btn-sm" :disabled="busy" @click="fileInput?.click()">
              <Upload :size="12" /> {{ isZh ? '上传并绑定' : 'Upload' }}
            </button>
          </div>

          <div class="vp-list">
            <div v-if="loadingVoices" class="vp-empty"><Loader2 :size="14" class="animate-spin" /> {{ isZh ? '加载音色库中…' : 'Loading…' }}</div>
            <div v-else-if="!filteredVoices.length" class="vp-empty">{{ isZh ? '暂无匹配音色，可调整筛选或在「设置 → 配乐与音色 → 音色库」上传本地参考音色。' : 'No voices found.' }}</div>
            <div v-for="v in filteredVoices" :key="v.id" class="vp-row" :class="{ current: isCurrentVoice(v) }">
              <button type="button" class="btn btn-icon btn-sm" @click="togglePreview(v)">
                <Pause v-if="previewingId === v.id" :size="13" />
                <Play v-else :size="13" />
              </button>
              <div class="vp-info">
                <div class="vp-line">
                  <span class="vp-name">{{ v.title }}</span>
                  <span class="tag">{{ genderLabel(v.gender) }}</span>
                  <span class="tag mono">{{ v.language === 'en' ? 'EN' : v.language === 'zh' ? 'ZH' : 'MULTI' }} · {{ Number(v.durationSec || 3.5).toFixed(1) }}s</span>
                </div>
                <div v-if="v.used_by?.length" class="vp-usage">
                  <span class="vp-usage-label">{{ isZh ? '使用过：' : 'Used by:' }}</span>
                  <span v-for="u in v.used_by.slice(0, 5)" :key="`${u.drama_id}-${u.character_id}`" class="vp-usage-chip">
                    《{{ u.drama_title }}》{{ u.character_name }}
                  </span>
                  <span v-if="v.used_by.length > 5" class="vp-usage-more">+{{ v.used_by.length - 5 }}</span>
                </div>
                <div v-else-if="v.tags" class="vp-tags truncate">{{ v.tags }}</div>
              </div>
              <button
                type="button"
                class="btn btn-sm"
                :class="isCurrentVoice(v) ? 'btn-ghost' : 'btn-primary'"
                :disabled="busy || isCurrentVoice(v)"
                @click="selectFromLibrary(v)"
              >
                <Check v-if="isCurrentVoice(v)" :size="12" />
                {{ isCurrentVoice(v) ? (isZh ? '当前使用' : 'Active') : (isZh ? '选用' : 'Use') }}
              </button>
            </div>
          </div>
          <audio ref="pickerAudioEl" style="display:none" @ended="previewingId = null" />
        </div>
      </div>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { AudioLines, Check, Library, Loader2, Pause, Play, Upload, X } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { characterAPI, voiceLibraryAPI, type CharacterVoice } from '~/composables/useApi'
import { toastError } from '~/composables/useToast'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  character: {
    id: number
    name?: string
    voice_audio_url?: string | null
    voice_audio_name?: string | null
    voiceAudioUrl?: string | null
    voiceAudioName?: string | null
  }
}>()
const emit = defineEmits<{ updated: [id: number, voice: CharacterVoice] }>()
const { t, locale } = useI18n()
const isZh = computed(() => String(locale.value || 'zh').startsWith('zh'))
const fileInput = ref<HTMLInputElement | null>(null)
// 卡片与详情弹窗共用同一个角色的上传锁。
const busyIds = useState<number[]>('character-voice-busy', () => [])
const busy = computed(() => busyIds.value.includes(props.character.id))
const playbackError = ref(false)
const voiceUrl = computed(() => {
  const value = props.character.voice_audio_url ?? props.character.voiceAudioUrl ?? ''
  return value && !value.startsWith('/') && !/^https?:\/\//i.test(value) ? `/${value}` : value
})
const voiceName = computed(() => props.character.voice_audio_name || props.character.voiceAudioName || t('characterVoice.sample'))
watch(voiceUrl, () => { playbackError.value = false })

const pickerOpen = ref(false)
const loadingVoices = ref(false)
const libraryVoices = ref<any[]>([])
const filterGender = ref('all')
const searchKw = ref('')
const previewingId = ref<number | null>(null)
const pickerAudioEl = ref<HTMLAudioElement | null>(null)
const searchInputEl = ref<HTMLInputElement | null>(null)

function onSectionKeydown(e: KeyboardEvent) {
  // 放行 Escape 以便焦点停留在「音色库」触发按钮上时也能冒泡至全局 useLayerStack 关闭弹窗
  if (e.key === 'Escape') return
  e.stopPropagation()
}

const filteredVoices = computed(() => {
  const kw = searchKw.value.trim().toLowerCase()
  return libraryVoices.value.filter((v) => {
    if (filterGender.value !== 'all' && v.gender !== filterGender.value) return false
    if (!kw) return true
    const usedText = (v.used_by || []).map((u: any) => `${u.drama_title} ${u.character_name}`).join(' ')
    const hay = `${v.title || ''} ${v.tags || ''} ${v.sampleText || ''} ${usedText}`.toLowerCase()
    return hay.includes(kw)
  })
})

function genderLabel(g: string) {
  if (!isZh.value) return g || 'neutral'
  if (g === 'male') return '男声'
  if (g === 'female') return '女声'
  if (g === 'child') return '少年/童声'
  if (g === 'elder') return '长辈'
  return '中性/旁白'
}

function isCurrentVoice(v: any) {
  const cur = (props.character.voice_audio_url ?? props.character.voiceAudioUrl ?? '').replace(/^\//, '')
  const target = String(v.audioUrl || '').replace(/^\//, '')
  return Boolean(cur && target && cur === target)
}

async function openPicker() {
  pickerOpen.value = true
  loadingVoices.value = true
  void nextTick(() => searchInputEl.value?.focus({ preventScroll: true }))
  try {
    libraryVoices.value = await voiceLibraryAPI.list()
  } catch (e) {
    toastError(e)
  } finally {
    loadingVoices.value = false
  }
}

function closePicker() {
  pickerAudioEl.value?.pause()
  previewingId.value = null
  pickerOpen.value = false
}

useDismissibleLayer({
  open: pickerOpen,
  priority: LAYER_PRIORITY.LIGHTBOX,
  onDismiss: () => closePicker(),
})

function togglePreview(v: any) {
  const el = pickerAudioEl.value
  if (!el) return
  if (previewingId.value === v.id) {
    el.pause()
    previewingId.value = null
    return
  }
  const url = String(v.audioUrl || '')
  el.src = url.startsWith('/') || /^https?:\/\//i.test(url) ? url : `/${url}`
  void el.play().catch(() => {})
  previewingId.value = v.id
}

async function selectFromLibrary(v: any) {
  if (busy.value) return
  const id = props.character.id
  busyIds.value = [...busyIds.value, id]
  try {
    const voice = await characterAPI.selectVoice(id, v.id)
    emit('updated', id, voice)
    toast.success(isZh.value ? `已绑定音色「${v.title}」` : `Bound voice ${v.title}`)
    closePicker()
  } catch (error) {
    toastError(error)
  } finally {
    busyIds.value = busyIds.value.filter(value => value !== id)
  }
}

async function upload(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || busy.value) return
  if (!/\.(mp3|wav|m4a|aac)$/i.test(file.name)) { toast.error(t('characterVoice.invalidFormat')); return }
  if (!file.size) { toast.error(t('characterVoice.emptyFile')); return }
  if (file.size > 20 * 1024 * 1024) { toast.error(t('characterVoice.tooLarge')); return }
  const id = props.character.id
  busyIds.value = [...busyIds.value, id]
  try {
    const voice = await characterAPI.uploadVoice(id, file)
    emit('updated', id, voice)
    toast.success(isZh.value ? '已保存并自动录入全局音色库' : t('characterVoice.saved'))
    if (pickerOpen.value) closePicker()
  } catch (error) {
    toastError(error)
  } finally {
    busyIds.value = busyIds.value.filter(value => value !== id)
  }
}

async function remove() {
  if (busy.value) return
  const id = props.character.id
  busyIds.value = [...busyIds.value, id]
  try {
    const voice = await characterAPI.removeVoice(id)
    emit('updated', id, voice)
    toast.success(t('characterVoice.removed'))
  } catch (error) {
    toastError(error)
  } finally {
    busyIds.value = busyIds.value.filter(value => value !== id)
  }
}

function onPlay(event: Event) {
  playbackError.value = false
  document.querySelectorAll<HTMLAudioElement>('audio[data-character-voice]').forEach(audio => {
    if (audio !== event.target) audio.pause()
  })
}
</script>

<style scoped>
.character-voice {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-top: 1px solid var(--border);
  padding-top: 9px;
  margin-top: 2px;
  cursor: default;
}
.voice-heading, .voice-label, .voice-file-row, .voice-actions { display: flex; align-items: center; gap: 6px; min-width: 0; }
.voice-heading, .voice-file-row { justify-content: space-between; }
.voice-label { color: var(--text-2); font-size: 11.5px; font-weight: 600; }
.voice-label svg { color: var(--accent-text); flex-shrink: 0; }
.voice-heading .btn { flex-shrink: 0; }
.voice-file-input { display: none; }
.voice-filename { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-family: var(--font-mono); color: var(--text-1); }
.voice-remove { flex-shrink: 0; background: none; border: none; padding: 2px 4px; color: var(--text-3); font: inherit; font-size: 11px; cursor: pointer; transition: color 0.15s; }
.voice-remove:hover { color: var(--action-danger); }
.voice-remove:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
.voice-remove:disabled { opacity: 0.5; cursor: default; }
.character-voice audio { display: block; width: 100%; min-width: 0; height: 30px; border-radius: 6px; }
.voice-hint, .voice-formats, .voice-error { margin: 0; font-size: 10.5px; line-height: 1.45; }
.voice-hint { color: var(--text-3); }
.voice-formats { color: var(--text-3); opacity: 0.72; }
.voice-error { color: var(--action-danger); }

.voice-picker-mask {
  position: fixed; inset: 0; z-index: 1200;
  background: rgba(10, 14, 24, 0.58); backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center; padding: 20px;
}
.voice-picker-dialog {
  width: min(680px, 95vw); max-height: 82vh;
  background: var(--bg-0); border: 1px solid var(--border); border-radius: 16px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35);
  display: flex; flex-direction: column; overflow: hidden;
}
.vp-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 16px 18px 12px; border-bottom: 1px solid var(--border-subtle);
}
.vp-title { font-size: 15px; font-weight: 700; color: var(--text-0); }
.vp-sub { font-size: 12px; color: var(--text-3); margin-top: 2px; }
.vp-toolbar {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 18px; border-bottom: 1px solid var(--border-subtle); background: var(--bg-1);
}
.vp-pills { display: flex; gap: 5px; flex-wrap: wrap; }
.vp-pill {
  border: 1px solid var(--border); background: var(--bg-0); color: var(--text-2);
  border-radius: 999px; padding: 3px 9px; font-size: 11.5px; cursor: pointer;
}
.vp-pill.on { background: var(--accent-bg); color: var(--accent); border-color: var(--accent); font-weight: 600; }
.vp-search { flex: 1; min-width: 150px; height: 30px; font-size: 12px; }
.vp-list { overflow-y: auto; padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
.vp-empty { padding: 28px 12px; text-align: center; font-size: 12.5px; color: var(--text-3); display: flex; align-items: center; justify-content: center; gap: 6px; }
.vp-row {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border-subtle); background: var(--bg-1);
}
.vp-row.current { border-color: var(--accent); background: var(--accent-bg); }
.vp-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.vp-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.vp-name { font-size: 13px; font-weight: 600; color: var(--text-0); }
.vp-usage { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 11px; }
.vp-usage-label { color: var(--text-3); }
.vp-usage-chip { padding: 1px 7px; border-radius: 999px; background: var(--bg-2); color: var(--text-1); font-size: 10.5px; }
.vp-usage-more { color: var(--text-3); font-size: 10.5px; }
.vp-tags { font-size: 11px; color: var(--text-3); }
</style>
