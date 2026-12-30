<template>
  <div v-if="assetDetail.open && assetDetail.item" class="overlay asset-detail-overlay" @click.self="$emit('close')">
    <section
      class="dialog asset-detail-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="t('episode.asset.detailTitle', { type: assetTypeLabel(assetDetail.type) })"
    >
      <header class="dialog-head asset-detail-head">
        <div class="asset-detail-title-block">
          <span class="asset-detail-kicker">{{ assetTypeLabel(assetDetail.type) }}</span>
          <h2 class="asset-detail-title">{{ assetDetailTitle(assetDetail) }}</h2>
        </div>
        <div class="asset-detail-head-actions">
          <span v-if="assetDetail.type === 'character'" class="tag">{{ assetDetail.item.role || t('common.role') }}</span>
          <span v-else-if="assetDetail.type === 'prop'" class="tag">{{ assetDetail.item.type || t('common.prop') }}</span>
          <span v-else class="tag">{{ assetDetail.item.time || t('episode.asset.noTime') }}</span>
          <button class="btn btn-ghost btn-icon" @click="$emit('close')">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </header>

      <div class="dialog-body asset-detail-body">
        <!-- 角色多造型卡切换栏（默认主造型 + 额外造型变体卡 + 快速新建） -->
        <div v-if="assetDetail.type === 'character'" class="char-styling-bar">
          <div class="char-styling-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              :aria-selected="activeStylingId == null"
              :class="['char-styling-tab', { active: activeStylingId == null }]"
              @click="$emit('selectStyling', null)"
            >
              <span :class="['dot', baseImageSrc ? 'ok' : '']" />
              <span>{{ t('episode.styling.defaultTab') }}</span>
            </button>
            <button
              v-for="st in characterStylings"
              :key="st.id"
              type="button"
              role="tab"
              :aria-selected="activeStylingId === st.id"
              :class="['char-styling-tab', { active: activeStylingId === st.id }]"
              @click="$emit('selectStyling', st.id)"
            >
              <span :class="['dot', itemImageSrc(st) ? 'ok' : (pendingStylingIds.includes(st.id) ? 'pending' : '')]" />
              <span>{{ st.name }}</span>
            </button>
          </div>

          <div class="char-styling-creator">
            <template v-if="addingNewCard">
              <input
                v-model="newCardName"
                type="text"
                class="input char-styling-name-inline"
                :placeholder="t('episode.styling.namePlaceholder')"
                @keydown.enter.prevent="submitNewCard"
                @keydown.esc.prevent="cancelNewCard"
              />
              <button type="button" class="btn btn-sm btn-primary" :disabled="creatingStyling" @click="submitNewCard">
                <Loader2 v-if="creatingStyling" :size="11" class="animate-spin" />
                {{ t('common.add') }}
              </button>
              <button type="button" class="btn btn-sm btn-ghost" @click="cancelNewCard">{{ t('common.cancel') }}</button>
            </template>
            <button v-else type="button" class="btn btn-sm char-styling-add-btn" @click="startNewCard">
              <Plus :size="12" />
              {{ t('episode.styling.addCard') }}
            </button>
          </div>
        </div>

        <div class="asset-detail-shell">
          <aside class="asset-detail-preview-panel">
            <div class="asset-detail-section-title">
              <span>{{ activeStylingCard ? `${t('episode.asset.visualPreview')} · ${activeStylingCard.name}` : t('episode.asset.visualPreview') }}</span>
              <span :class="['asset-detail-state', currentPreviewSrc ? 'is-ready' : '']">
                {{ currentPreviewSrc ? t('episode.asset.ready') : t('episode.asset.todo') }}
              </span>
            </div>

            <button
              type="button"
              class="asset-detail-media-frame"
              :disabled="!currentPreviewSrc"
              @click.stop="$emit('openImage', currentPreviewSrc, currentImageTitle)"
            >
              <img
                v-if="currentPreviewSrc"
                :src="thumbOf(currentPreviewSrc)"
                class="previewable-image"
                @error="thumbFallback($event, currentPreviewSrc)"
              />
              <span v-else class="asset-detail-media-empty">
                <svg v-if="assetDetail.type === 'character'" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                <svg v-else-if="assetDetail.type === 'prop'" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>
                <svg v-else width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
              </span>
            </button>

            <!-- 变体造型卡的五官一致性垫图锚定提示 -->
            <div v-if="assetDetail.type === 'character' && activeStylingCard" :class="['char-anchor-banner', baseImageSrc ? 'is-anchored' : 'is-pending']">
              <img
                v-if="baseImageSrc"
                :src="thumbOf(baseImageSrc)"
                class="char-anchor-thumb"
                @error="thumbFallback($event, baseImageSrc)"
              />
              <span>{{ baseImageSrc ? t('episode.styling.anchorReady') : t('episode.styling.anchorPending') }}</span>
            </div>

            <div class="asset-detail-meta-row">
              <div class="asset-detail-meta-item">
                <span>{{ t('episode.asset.kindLabel') }}</span>
                <strong>{{ assetDetail.type === 'character' ? (activeStylingCard ? activeStylingCard.name : t('episode.asset.charPortrait')) : assetDetail.type === 'prop' ? t('common.prop') : t('episode.asset.sceneImage') }}</strong>
              </div>
              <div class="asset-detail-meta-item">
                <span>{{ assetDetail.type === 'character' ? t('episode.asset.roleLabel') : assetDetail.type === 'prop' ? t('episode.asset.propTypeLabel') : t('episode.asset.timeLabel') }}</span>
                <strong>{{ assetDetail.type === 'character' ? (assetDetail.item.role || t('common.role')) : assetDetail.type === 'prop' ? (assetDetail.item.type || t('common.prop')) : (assetDetail.item.time || t('episode.asset.noTime')) }}</strong>
              </div>
            </div>
            <CharacterVoice
              v-if="assetDetail.type === 'character'"
              :key="assetDetail.item.id"
              :character="assetDetail.item"
              @updated="(id, voice) => $emit('voiceUpdated', id, voice)"
            />

            <!-- 火山方舟私域素材库（Seedance asset:// 一键直传 / 同步 / 删云释额） -->
            <div v-if="assetDetail.type === 'character' && currentPreviewSrc" class="char-ark-box">
              <div class="char-ark-head">
                <span class="char-ark-label">
                  <Cloud :size="12" />
                  字节私域素材
                </span>
                <span
                  v-if="currentArkAsset"
                  class="char-ark-pill"
                  :class="`is-${String(currentArkAsset.status || '').toLowerCase()}`"
                  :title="currentArkAsset.asset_uri || currentArkAsset.error_message || currentArkAsset.ark_asset_id"
                >
                  {{ currentArkAsset.status === 'Active' ? 'Active · 可用' : currentArkAsset.status === 'Processing' ? '审核中…' : currentArkAsset.status === 'Failed' ? '审核失败' : currentArkAsset.status }}
                </span>
                <span v-else class="char-ark-pill is-none">未上传</span>
              </div>
              <div v-if="currentArkAsset?.status === 'Failed' && currentArkAsset.error_message" class="char-ark-err">
                {{ currentArkAsset.error_code ? `[${currentArkAsset.error_code}] ` : '' }}{{ currentArkAsset.error_message }}
              </div>
              <div class="char-ark-actions">
                <template v-if="!currentArkAsset">
                  <button type="button" class="btn btn-sm" :disabled="arkBusy" @click="handleCharArkUpload(false)">
                    <Loader2 v-if="arkBusy" :size="11" class="animate-spin" />
                    <UploadCloud v-else :size="11" />
                    上传字节
                  </button>
                </template>
                <template v-else>
                  <button type="button" class="btn btn-sm btn-ghost" :disabled="arkBusy" @click="handleCharArkSync">
                    <RefreshCw :size="11" :class="{ 'animate-spin': arkBusy }" />
                    同步
                  </button>
                  <button type="button" class="btn btn-sm btn-ghost" :disabled="arkBusy" @click="handleCharArkUpload(true)">
                    <UploadCloud :size="11" />
                    重传
                  </button>
                  <button type="button" class="btn btn-sm btn-ghost char-ark-del" :disabled="arkBusy" @click="handleCharArkDelete">
                    <Trash2 :size="11" />
                    删云释额
                  </button>
                </template>
              </div>
            </div>
          </aside>

          <section class="asset-detail-editor-panel">
            <div class="asset-detail-section-title">
              <span>{{ t('episode.asset.editInfo') }}</span>
              <button
                v-if="assetDetail.type === 'character' && activeStylingCard"
                type="button"
                class="btn btn-sm btn-ghost char-styling-del-btn"
                @click="$emit('deleteStyling', activeStylingCard)"
              >
                <Trash2 :size="11" />
                {{ t('episode.styling.deleteCard') }}
              </button>
              <span v-else class="dim">{{ assetDetail.type === 'character' ? t('episode.asset.editHintChar') : assetDetail.type === 'prop' ? t('episode.asset.editHintProp') : t('episode.asset.editHintScene') }}</span>
            </div>

            <div v-if="assetDetail.type === 'prop'" class="asset-detail-edit-grid asset-detail-edit-grid--prop">
              <label class="asset-detail-edit-field">
                <span>{{ t('episode.asset.appearanceOfObject') }}</span>
                <textarea
                  v-model="assetDetailDraft.description"
                  class="textarea asset-detail-textarea"
                  rows="6"
                  :placeholder="t('episode.asset.appearancePlaceholder')"
                />
              </label>
            </div>

            <div v-else :class="['asset-detail-edit-grid', `asset-detail-edit-grid--${assetDetail.type}`]">
              <label v-if="assetDetail.type === 'character'" class="asset-detail-edit-field">
                <span>{{ characterStylings.length ? t('episode.styling.sharedAppearanceLabel') : t('episode.asset.appearanceField') }}</span>
                <textarea
                  v-model="assetDetailDraft.appearance"
                  class="textarea asset-detail-textarea"
                  rows="5"
                  :placeholder="t('episode.asset.appearanceFieldPlaceholder')"
                />
              </label>
              <label v-if="assetDetail.type === 'character' && activeStylingCard" class="asset-detail-edit-field">
                <span>{{ t('episode.styling.nameLabel') }}</span>
                <input
                  v-model="assetDetailDraft.stylingName"
                  type="text"
                  class="input"
                  :placeholder="t('episode.styling.namePlaceholder')"
                />
              </label>
              <label v-if="assetDetail.type === 'character'" class="asset-detail-edit-field">
                <span>{{ activeStylingCard ? t('episode.styling.variantStylingLabel') : t('episode.asset.stylingField') }}</span>
                <textarea
                  v-model="assetDetailDraft.styling"
                  class="textarea asset-detail-textarea"
                  rows="5"
                  :placeholder="t('episode.asset.stylingFieldPlaceholder')"
                />
              </label>
              <label v-if="assetDetail.type === 'scene'" class="asset-detail-edit-field">
                <span>{{ t('episode.asset.sceneDescField') }}</span>
                <textarea
                  v-model="assetDetailDraft.prompt"
                  class="textarea asset-detail-textarea"
                  rows="5"
                  :placeholder="t('episode.asset.sceneDescPlaceholder')"
                />
              </label>
              <label v-if="assetDetail.type === 'scene'" class="asset-detail-edit-field">
                <span>{{ t('episode.asset.sceneLightField') }}</span>
                <textarea
                  v-model="assetDetailDraft.lighting"
                  class="textarea asset-detail-textarea"
                  rows="5"
                  :placeholder="t('episode.asset.sceneLightPlaceholder')"
                />
              </label>
            </div>
          </section>
        </div>

        <section class="asset-detail-prompt-panel">
          <div class="asset-detail-section-title">
            <span>{{ assetDetail.type === 'character' ? (activeStylingCard ? `${t('episode.asset.finalPromptTurnaround')} · ${activeStylingCard.name}` : t('episode.asset.finalPromptTurnaround')) : assetDetail.type === 'scene' ? t('episode.asset.finalPromptFixed') : t('episode.asset.finalPromptWhiteBg') }}</span>
            <div class="asset-detail-prompt-head-actions">
              <button
                class="btn btn-sm"
                :disabled="isGeneratingPrompt || isImagePending"
                @click="$emit('generatePrompt')"
              >
                <Loader2 v-if="isGeneratingPrompt" :size="11" class="animate-spin" />
                {{ isGeneratingPrompt ? t('episode.asset.generating') : (assetFinalPrompt ? t('episode.asset.regenPrompt') : t('episode.asset.genPrompt')) }}
              </button>
              <span :class="['asset-detail-state', assetFinalPrompt && 'is-ready']">
                {{ assetFinalPrompt ? t('episode.asset.ready') : t('episode.asset.todo') }}
              </span>
              <button
                v-if="assetPromptDraft"
                class="btn btn-ghost btn-sm asset-detail-copy-btn"
                @click="$emit('copyPrompt')"
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                {{ t('common.copy') }}
              </button>
            </div>
          </div>
          <textarea
            :value="assetPromptDraft"
            class="textarea asset-detail-prompt-textarea"
            rows="5"
            :placeholder="assetDetail.type === 'character'
              ? t('episode.asset.promptPlaceholderChar')
              : assetDetail.type === 'scene'
                ? t('episode.asset.promptPlaceholderScene')
                : t('episode.asset.promptPlaceholderProp')"
            @input="$emit('promptInput', $event)"
          />
          <p class="asset-detail-prompt-hint">
            {{ assetDetail.type === 'character'
              ? t('episode.asset.promptHintChar')
              : assetDetail.type === 'scene'
                ? t('episode.asset.promptHintScene')
                : t('episode.asset.promptHintProp') }}
          </p>
        </section>
      </div>

      <footer class="dialog-foot asset-detail-foot">
        <div class="asset-detail-secondary-actions">
          <button class="btn btn-danger" @click="$emit('deleteAsset')">{{ t('common.delete') }}</button>
          <button class="btn" @click="$emit('close')">{{ t('common.close') }}</button>
        </div>
        <div class="asset-detail-primary-actions">
          <button
            class="btn"
            :disabled="isUploading"
            @click="$emit('uploadImage')"
          >
            <Loader2 v-if="isUploading" :size="11" class="animate-spin" />
            <svg v-else width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            {{ t('episode.asset.uploadImage') }}
          </button>
          <button
            class="btn"
            :disabled="isImagePending"
            @click="$emit('generateImage')"
          >
            <Loader2 v-if="isImagePending" :size="11" class="animate-spin" />
            {{ generateImageButtonLabel }}
          </button>
          <button class="btn btn-primary" :disabled="saving" @click="$emit('save')">
            <Loader2 v-if="saving" :size="12" class="animate-spin" />
            {{ t('episode.asset.saveChanges') }}
          </button>
        </div>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Cloud, Loader2, Plus, RefreshCw, Trash2, UploadCloud } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { useI18n } from 'vue-i18n'
import CharacterVoice from '~/components/CharacterVoice.vue'
import { characterAPI } from '~/composables/useApi'
import { thumbFallback, thumbOf } from '~/composables/useMedia'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = withDefaults(defineProps<{
  assetDetail: { open: boolean; type: string; item: any }
  assetDetailDraft: Record<string, any>
  assetPromptDraft: string
  assetFinalPrompt: string
  activeStylingId?: number | null
  pendingStylingIds?: number[]
  creatingStyling?: boolean
  isGeneratingPrompt: boolean
  isImagePending: boolean
  isUploading: boolean
  saving: boolean
}>(), {
  activeStylingId: null,
  pendingStylingIds: () => [],
  creatingStyling: false,
})

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'openImage', src: string, title: string): void
  (e: 'voiceUpdated', id: number, voice: any): void
  (e: 'selectStyling', stylingId: number | null): void
  (e: 'createStyling', name: string): void
  (e: 'deleteStyling', stylingCard: any): void
  (e: 'generatePrompt'): void
  (e: 'copyPrompt'): void
  (e: 'promptInput', ev: Event): void
  (e: 'deleteAsset'): void
  (e: 'uploadImage'): void
  (e: 'generateImage'): void
  (e: 'save'): void
}>()

const { t } = useI18n()

const addingNewCard = ref(false)
const newCardName = ref('')
const arkBusy = ref(false)

const currentArkAsset = computed<any>(() => {
  if (props.assetDetail.type !== 'character' || !props.assetDetail.item) return null
  if (activeStylingCard.value) return activeStylingCard.value.ark_asset || null
  return props.assetDetail.item.ark_asset || null
})

function applyCharArkAsset(ark: any) {
  if (props.assetDetail.type !== 'character' || !props.assetDetail.item) return
  if (activeStylingCard.value) {
    activeStylingCard.value.ark_asset = ark
  } else {
    props.assetDetail.item.ark_asset = ark
  }
}

async function handleCharArkUpload(replaceExisting: boolean) {
  const charId = Number(props.assetDetail.item?.id)
  if (!charId) return
  if (replaceExisting && currentArkAsset.value) {
    if (!window.confirm(`确定先删除旧字节资产 ${currentArkAsset.value.ark_asset_id} 释放额度，再重新上传当前角色图吗？`)) return
  }
  arkBusy.value = true
  try {
    const res = await characterAPI.arkUpload(charId, {
      styling_id: activeStylingCard.value?.id ?? null,
      replace_existing: replaceExisting,
    })
    applyCharArkAsset(res?.ark_asset || null)
    toast.success('已上传至火山方舟，等待状态变为 Active 后 Seedance 将自动使用 asset:// 引用')
    // 4 秒后自动同步一次状态，方便快速看到变为 Active
    setTimeout(() => { void handleCharArkSync(true) }, 4000)
  } catch (err: any) {
    toast.error(err?.message || '上传至火山方舟失败')
  } finally {
    arkBusy.value = false
  }
}

async function handleCharArkSync(silent = false) {
  const charId = Number(props.assetDetail.item?.id)
  if (!charId) return
  if (!silent) arkBusy.value = true
  try {
    const res = await characterAPI.arkSync(charId, {
      styling_id: activeStylingCard.value?.id ?? null,
    })
    applyCharArkAsset(res?.ark_asset || null)
    if (!silent) {
      const st = res?.ark_asset?.status
      toast.success(st === 'Active' ? '字节素材已就绪（Active）' : `当前状态：${st || '未知'}`)
    }
  } catch (err: any) {
    if (!silent) toast.error(err?.message || '同步字节状态失败')
  } finally {
    if (!silent) arkBusy.value = false
  }
}

async function handleCharArkDelete() {
  const charId = Number(props.assetDetail.item?.id)
  if (!charId || !currentArkAsset.value) return
  if (!window.confirm(`确定删除火山方舟云端资产 ${currentArkAsset.value.ark_asset_id} 以释放额度吗？（保留本地角色图）`)) return
  arkBusy.value = true
  try {
    await characterAPI.arkDelete(charId, activeStylingCard.value?.id ?? null)
    applyCharArkAsset(null)
    toast.success('已删除字节云端资产并释放额度')
  } catch (err: any) {
    toast.error(err?.message || '删除字节云端资产失败')
  } finally {
    arkBusy.value = false
  }
}

useDismissibleLayer({
  open: () => Boolean(props.assetDetail?.open && props.assetDetail?.item),
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => {
    if (addingNewCard.value) {
      cancelNewCard()
      return
    }
    if (!props.saving) emit('close')
  },
})

watch(() => [props.assetDetail.open, props.assetDetail.item?.id], () => {
  addingNewCard.value = false
  newCardName.value = ''
})

function startNewCard() {
  addingNewCard.value = true
  newCardName.value = ''
}

function cancelNewCard() {
  addingNewCard.value = false
  newCardName.value = ''
}

function submitNewCard() {
  const name = newCardName.value.trim()
  if (!name) return
  emit('createStyling', name)
  addingNewCard.value = false
  newCardName.value = ''
}

function itemImageSrc(item: any) {
  const raw = item?.image_url || item?.imageUrl || ''
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) return raw
  return `/${raw}`
}

const characterStylings = computed<any[]>(() => {
  if (props.assetDetail.type !== 'character') return []
  return Array.isArray(props.assetDetail.item?.stylings) ? props.assetDetail.item.stylings : []
})

const activeStylingCard = computed(() => {
  if (props.assetDetail.type !== 'character' || props.activeStylingId == null) return null
  return characterStylings.value.find(s => Number(s.id) === Number(props.activeStylingId)) || null
})

const baseImageSrc = computed(() => itemImageSrc(props.assetDetail.item))

const currentPreviewSrc = computed(() => {
  if (props.assetDetail.type === 'character' && activeStylingCard.value) {
    return itemImageSrc(activeStylingCard.value)
  }
  return itemImageSrc(props.assetDetail.item)
})

function assetTypeLabel(type: string) {
  return ({ character: t('episode.asset.typeChar'), scene: t('episode.asset.typeScene'), prop: t('episode.asset.typeProp') } as Record<string, string>)[type] || t('episode.asset.fallbackType')
}

function assetDetailTitle(detail: { type: string; item: any }) {
  if (!detail?.item) return ''
  if (detail.type === 'character') return detail.item.name || t('episode.asset.unnamedChar')
  if (detail.type === 'prop') return detail.item.name || t('episode.asset.unnamedProp')
  return detail.item.location || t('episode.asset.unnamedScene')
}

const currentImageTitle = computed(() => {
  const detail = props.assetDetail
  if (!detail?.item) return ''
  if (detail.type === 'character' && activeStylingCard.value) {
    return `${assetDetailTitle(detail)} · ${activeStylingCard.value.name}`
  }
  const kindLabel = detail.type === 'character' ? t('episode.asset.charPortrait') : detail.type === 'scene' ? t('episode.asset.sceneImage') : t('common.prop')
  return `${assetDetailTitle(detail)} ${kindLabel}`
})

const generateImageButtonLabel = computed(() => {
  const hasImg = !!currentPreviewSrc.value
  if (props.assetDetail.type === 'character') {
    return hasImg ? t('episode.asset.regenPortrait') : (props.isImagePending ? t('episode.asset.generating') : t('episode.asset.genPortrait'))
  }
  if (props.assetDetail.type === 'scene') {
    return hasImg ? t('episode.asset.regenScene') : (props.isImagePending ? t('episode.asset.generating') : t('episode.asset.genScene'))
  }
  return hasImg ? t('episode.asset.regenProp') : (props.isImagePending ? t('episode.asset.generating') : t('episode.asset.genProp'))
})
</script>

<style scoped>
.char-ark-box {
  margin-top: 8px;
  padding: 9px 10px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.char-ark-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.char-ark-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-1);
}
.char-ark-pill {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
}
.char-ark-pill.is-active { background: rgba(16, 185, 129, 0.14); color: #059669; }
.char-ark-pill.is-processing { background: rgba(245, 158, 11, 0.16); color: #d97706; }
.char-ark-pill.is-failed { background: rgba(239, 68, 68, 0.14); color: #dc2626; }
.char-ark-pill.is-none { background: var(--bg-2); color: var(--text-3); }
.char-ark-err {
  font-size: 11px;
  color: #dc2626;
  line-height: 1.35;
  user-select: text;
}
.char-ark-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.char-ark-del { color: #dc2626; }
</style>
