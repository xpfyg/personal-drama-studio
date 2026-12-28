<template>
  <div class="assets-page">
    <div class="assets-wrap">
      <!-- 顶部栏 -->
      <header class="assets-hero">
        <div>
          <h1 class="hero-title">演职员表 · 人物资产库</h1>
          <p class="hero-sub">
            工作台统一人物选角资产库（支持四视图定妆照、默认音色样本与选角阵容管理），可在「视觉替换」与短剧制作中一键导入。
          </p>
        </div>
        <div class="hero-actions">
          <button class="btn btn-secondary" :disabled="syncing" @click="showSyncModal = true">
            <FolderSync :size="15" />
            {{ syncing ? '同步中…' : '本地目录同步' }}
          </button>
          <a href="/api/v1/cast-assets/export" download class="btn btn-secondary">
            <Download :size="15" />
            导出 JSON
          </a>
          <button class="btn btn-primary" @click="showUploadModal = true">
            <Plus :size="15" />
            上传角色资产
          </button>
        </div>
      </header>

      <!-- KPI 与角色分布总览 -->
      <section class="dashboard">
        <div class="kpi-grid">
          <div class="kpi-card">
            <span class="kpi-label">全部角色资产</span>
            <strong class="kpi-val">{{ characters.length }}</strong>
            <span class="kpi-sub">跨 {{ roleStats.length }} 个定位</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">已收藏常用</span>
            <strong class="kpi-val">{{ favoriteCount }}</strong>
            <span class="kpi-sub">高频选角池</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">已绑默认音色</span>
            <strong class="kpi-val">{{ voiceBoundCount }}</strong>
            <span class="kpi-sub">视觉替换可直带音色</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">剧集系列</span>
            <strong class="kpi-val">{{ seriesList.length }}</strong>
            <span class="kpi-sub">{{ seriesList.slice(0, 3).join(' / ') || '通用' }}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">选角阵容</span>
            <strong class="kpi-val">{{ lineups.length }}</strong>
            <span class="kpi-sub">支持同屏对比选角</span>
          </div>
        </div>

        <div class="dist-section" v-if="characters.length">
          <div class="dist-head">
            <span>角色定位分布</span>
            <span>点击色块或标签快速筛选</span>
          </div>
          <div class="stacked-bar">
            <div
              v-for="r in roleStats"
              :key="r.role"
              class="stacked-seg"
              :style="{ width: `${(r.count / characters.length) * 100}%`, background: roleColor(r.role) }"
              :title="`${r.role}: ${r.count} 人`"
              @click="activeRole = activeRole === r.role ? 'ALL' : r.role"
            />
          </div>
          <div class="chip-row">
            <button
              type="button"
              class="chip"
              :class="{ active: activeRole === 'ALL' }"
              @click="activeRole = 'ALL'"
            >
              全部 <span class="chip-count">{{ characters.length }}</span>
            </button>
            <button
              v-for="r in roleStats"
              :key="r.role"
              type="button"
              class="chip"
              :class="{ active: activeRole === r.role }"
              @click="activeRole = activeRole === r.role ? 'ALL' : r.role"
            >
              <span class="chip-dot" :style="{ background: roleColor(r.role) }" />
              {{ r.role }}
              <span class="chip-count">{{ r.count }}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- 选角阵容快捷条 -->
      <section v-if="lineups.length || compareIds.size" class="lineup-bar">
        <div class="lineup-left">
          <span class="lineup-title">选角阵容：</span>
          <button
            type="button"
            class="lineup-pill"
            :class="{ active: activeLineupId === null }"
            @click="activeLineupId = null"
          >
            不限阵容
          </button>
          <button
            v-for="lp in lineups"
            :key="lp.id"
            type="button"
            class="lineup-pill"
            :class="{ active: activeLineupId === lp.id }"
            :title="lp.description || lp.name"
            @click="activeLineupId = activeLineupId === lp.id ? null : lp.id"
          >
            {{ lp.name }} ({{ lp.asset_ids.length }})
          </button>
        </div>
        <div class="lineup-right">
          <button
            v-if="compareIds.size >= 2"
            type="button"
            class="btn btn-primary btn-sm"
            @click="showCompareModal = true"
          >
            <Columns2 :size="13" />
            同屏对比 ({{ compareIds.size }})
          </button>
          <button
            v-if="compareIds.size >= 1"
            type="button"
            class="btn btn-secondary btn-sm"
            @click="openSaveLineupModal"
          >
            保存为阵容 ({{ compareIds.size }})
          </button>
          <button
            v-if="compareIds.size"
            type="button"
            class="btn btn-ghost btn-sm"
            @click="compareIds = new Set()"
          >
            清空勾选
          </button>
        </div>
      </section>

      <!-- 搜索、筛选与视图切换栏 -->
      <section class="toolbar">
        <div class="search-box">
          <Search :size="15" class="search-ico" />
          <input
            v-model.trim="searchQuery"
            class="search-input"
            placeholder="搜索角色中英文名、标签、外貌特征、服饰或备注…"
          />
        </div>

        <select v-model="activeSeries" class="filter-select">
          <option value="ALL">全部系列 ({{ seriesList.length }})</option>
          <option v-for="s in seriesList" :key="s" :value="s">{{ s }}</option>
        </select>

        <select v-model="activeGender" class="filter-select">
          <option value="ALL">全部性别</option>
          <option value="女">女性</option>
          <option value="男">男性</option>
        </select>

        <button
          type="button"
          class="toggle-btn"
          :class="{ active: onlyFavorites }"
          @click="onlyFavorites = !onlyFavorites"
        >
          <Star :size="14" />
          仅收藏
        </button>

        <button
          type="button"
          class="toggle-btn"
          :class="{ active: onlyWithVoice }"
          @click="onlyWithVoice = !onlyWithVoice"
        >
          <Volume2 :size="14" />
          有音色
        </button>

        <div class="view-switch">
          <button
            type="button"
            class="view-btn"
            :class="{ active: cardView === 'headshot' }"
            @click="cardView = 'headshot'"
          >
            特写卡片
          </button>
          <button
            type="button"
            class="view-btn"
            :class="{ active: cardView === 'sheet' }"
            @click="cardView = 'sheet'"
          >
            四视图全览
          </button>
        </div>
      </section>

      <!-- 热门标签过滤 -->
      <div v-if="topTags.length" class="tag-strip">
        <span class="tag-label">标签：</span>
        <button
          type="button"
          class="tag-pill"
          :class="{ active: activeTag === '' }"
          @click="activeTag = ''"
        >
          全部
        </button>
        <button
          v-for="tg in topTags"
          :key="tg.tag"
          type="button"
          class="tag-pill"
          :class="{ active: activeTag === tg.tag }"
          @click="activeTag = activeTag === tg.tag ? '' : tg.tag"
        >
          {{ tg.tag }} ({{ tg.count }})
        </button>
      </div>

      <!-- 角色卡片网格 -->
      <div v-if="loading" class="card-grid">
        <div v-for="i in 8" :key="i" class="skeleton-card" />
      </div>

      <div v-else-if="filteredCharacters.length" class="card-grid" :class="{ 'sheet-grid': cardView === 'sheet' }">
        <article
          v-for="ch in filteredCharacters"
          :key="ch.id"
          class="cast-card"
          :class="{ selected: compareIds.has(ch.id) }"
          @click="openDetail(ch)"
        >
          <div class="card-media" :class="cardView">
            <img
              :src="ch.image_url"
              :alt="ch.name"
              loading="lazy"
              :style="cardView === 'headshot' ? { objectPosition: ch.headshot_pos || '79% 18%' } : {}"
            />
            <span class="role-badge" :style="{ background: roleColor(ch.role) }">{{ ch.role }}</span>
            <span v-if="ch.variant_label" class="variant-badge">{{ ch.variant_label }}</span>
            <span v-if="ch.voice_audio_url" class="voice-badge" title="已绑定默认音色样本">
              <Volume2 :size="11" />
              音色
            </span>
            <div class="card-top-right" @click.stop>
              <button
                type="button"
                class="overlay-ico"
                :class="{ fav: ch.favorite }"
                :title="ch.favorite ? '取消收藏' : '收藏'"
                @click="toggleFavorite(ch)"
              >
                <Star :size="13" :fill="ch.favorite ? 'currentColor' : 'none'" />
              </button>
              <button
                type="button"
                class="overlay-ico"
                :class="{ checked: compareIds.has(ch.id) }"
                title="勾选对比或组建阵容"
                @click="toggleCompare(ch.id)"
              >
                <Check :size="13" />
              </button>
            </div>
          </div>

          <div class="card-body">
            <div class="card-title-row">
              <h3 class="card-name">{{ ch.name }}</h3>
              <span v-if="ch.en_name" class="card-en">{{ ch.en_name }}</span>
            </div>
            <div class="card-sub">
              <span>{{ ch.series }}</span>
              <span>·</span>
              <span>{{ ch.gender }}</span>
              <span v-if="ch.age_range && ch.age_range !== '未知'">· {{ ch.age_range }}</span>
              <span v-if="ch.width && ch.height" class="dim-pill">{{ ch.width }}×{{ ch.height }}</span>
            </div>
            <div v-if="ch.tags.length" class="card-tags">
              <span v-for="t in ch.tags.slice(0, 4)" :key="t" class="mini-tag">{{ t }}</span>
            </div>
            <p v-if="ch.appearance || ch.outfit" class="card-desc">
              {{ ch.appearance || ch.outfit }}
            </p>
          </div>
        </article>
      </div>

      <div v-else class="empty-box">
        <Users :size="36" :stroke-width="1.5" class="empty-icon" />
        <h3>未找到匹配的角色资产</h3>
        <p>可点击「上传角色资产」新增定妆图，或点击「本地目录同步」导入已有演职员表。</p>
        <div class="empty-actions">
          <button class="btn btn-secondary" @click="resetFilters">清空筛选</button>
          <button class="btn btn-primary" @click="showSyncModal = true">从本地目录同步</button>
        </div>
      </div>
    </div>

    <!-- 角色详情与编辑抽屉 -->
    <div v-if="activeAsset" class="modal-mask" @click.self="activeAsset = null">
      <div class="detail-modal">
        <div class="detail-left">
          <img :src="activeAsset.image_url" :alt="activeAsset.name" class="detail-full-img" />
          <div class="detail-meta-strip">
            <span>{{ activeAsset.width }}×{{ activeAsset.height }}</span>
            <span>· {{ activeAsset.ext }}</span>
            <span>· {{ (activeAsset.size_bytes / 1024 / 1024).toFixed(2) }} MB</span>
          </div>
        </div>
        <div class="detail-right">
          <div class="detail-head">
            <div>
              <h3>{{ editForm.name || activeAsset.name }}</h3>
              <span class="detail-sub">{{ activeAsset.source_key }}</span>
            </div>
            <div class="detail-head-btns">
              <button type="button" class="btn btn-ghost btn-sm" @click="handleDeleteAsset(activeAsset)">
                <Trash2 :size="14" />
                删除
              </button>
              <button type="button" class="btn btn-ghost btn-sm" @click="activeAsset = null">关闭</button>
            </div>
          </div>

          <div class="form-grid">
            <label class="f-item">
              <span>中文名</span>
              <input v-model.trim="editForm.name" class="f-input" />
            </label>
            <label class="f-item">
              <span>英文名</span>
              <input v-model.trim="editForm.en_name" class="f-input" placeholder="如 Emily Harrington" />
            </label>
            <label class="f-item">
              <span>角色定位</span>
              <select v-model="editForm.role" class="f-input">
                <option v-for="r in roleChoices" :key="r" :value="r">{{ r }}</option>
              </select>
            </label>
            <label class="f-item">
              <span>所属系列</span>
              <input v-model.trim="editForm.series" class="f-input" placeholder="通用 / 亿万 / 黑道…" />
            </label>
            <label class="f-item">
              <span>性别</span>
              <select v-model="editForm.gender" class="f-input">
                <option value="女">女</option>
                <option value="男">男</option>
                <option value="未知">未知</option>
              </select>
            </label>
            <label class="f-item">
              <span>年龄段</span>
              <input v-model.trim="editForm.age_range" class="f-input" placeholder="如 20s / 30s-40s" />
            </label>
            <label class="f-item">
              <span>变体标签（可选）</span>
              <input v-model.trim="editForm.variant_label" class="f-input" placeholder="如 礼服版 / 夹克版" />
            </label>
            <label class="f-item">
              <span>卡片特写焦点位</span>
              <input v-model.trim="editForm.headshot_pos" class="f-input" placeholder="如 79% 18%" />
            </label>
          </div>

          <label class="f-item full">
            <span>标签（逗号分隔）</span>
            <input v-model="editForm.tagsText" class="f-input" placeholder="知性干练, 都市精英, 棕发绿眸" />
          </label>
          <label class="f-item full">
            <span>外貌特征</span>
            <textarea v-model="editForm.appearance" rows="2" class="f-textarea" />
          </label>
          <label class="f-item full">
            <span>默认服装</span>
            <textarea v-model="editForm.outfit" rows="2" class="f-textarea" />
          </label>
          <label class="f-item full">
            <span>选角备注</span>
            <textarea v-model="editForm.notes" rows="2" class="f-textarea" />
          </label>

          <!-- 默认音色样本（视觉替换一键带入） -->
          <div class="voice-box">
            <div class="voice-head">
              <span>默认角色音色参考（2–6s 干声，导入视觉替换时自动带入）</span>
              <div class="voice-btns">
                <label class="btn btn-secondary btn-sm">
                  {{ uploadingVoice ? '上传中…' : (activeAsset.voice_audio_url ? '替换音色' : '上传音色') }}
                  <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" hidden :disabled="uploadingVoice" @change="onUploadAssetVoice" />
                </label>
                <button
                  v-if="activeAsset.voice_audio_url"
                  type="button"
                  class="btn btn-ghost btn-sm"
                  @click="clearAssetVoice"
                >
                  清除
                </button>
              </div>
            </div>
            <audio v-if="activeAsset.voice_audio_url" :src="activeAsset.voice_audio_url" controls class="voice-player" />
            <p v-else class="voice-empty">暂未绑定默认音色（视觉替换也可从译制干声自动切片提取）。</p>
          </div>

          <div class="detail-footer">
            <label class="fav-check">
              <input v-model="editForm.favorite" type="checkbox" />
              <span>加入收藏常用选角</span>
            </label>
            <button type="button" class="btn btn-primary" :disabled="savingDetail" @click="saveDetail">
              {{ savingDetail ? '保存中…' : '保存修改' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 上传新角色弹窗 -->
    <div v-if="showUploadModal" class="modal-mask" @click.self="showUploadModal = false">
      <div class="modal-box">
        <h3>上传人物资产</h3>
        <label class="upload-drop">
          <UploadCloud :size="22" />
          <span>{{ uploadFile ? uploadFile.name : '点击选择人物设定图 / 四视图（PNG / JPG / WEBP）' }}</span>
          <input type="file" accept="image/*" hidden @change="e => { uploadFile = (e.target as HTMLInputElement).files?.[0] || null }" />
        </label>
        <div class="form-grid" style="margin-top: 12px">
          <label class="f-item">
            <span>角色名 *</span>
            <input v-model.trim="uploadForm.name" class="f-input" placeholder="如 艾米丽" />
          </label>
          <label class="f-item">
            <span>英文名</span>
            <input v-model.trim="uploadForm.en_name" class="f-input" placeholder="如 Emily" />
          </label>
          <label class="f-item">
            <span>角色定位</span>
            <select v-model="uploadForm.role" class="f-input">
              <option v-for="r in roleChoices" :key="r" :value="r">{{ r }}</option>
            </select>
          </label>
          <label class="f-item">
            <span>性别</span>
            <select v-model="uploadForm.gender" class="f-input">
              <option value="女">女</option>
              <option value="男">男</option>
              <option value="未知">未知</option>
            </select>
          </label>
        </div>
        <label class="f-item full" style="margin-top: 8px">
          <span>外貌与服装描述（可选）</span>
          <textarea v-model="uploadForm.appearance" rows="2" class="f-textarea" placeholder="棕色长卷发、绿色眼睛、米白西装…" />
        </label>
        <label class="f-item full" style="margin-top: 8px">
          <span>默认音色样本（可选，MP3/WAV）</span>
          <input type="file" accept="audio/*,.mp3,.wav,.m4a,.aac" @change="e => { uploadVoiceFile = (e.target as HTMLInputElement).files?.[0] || null }" />
        </label>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="showUploadModal = false">取消</button>
          <button class="btn btn-primary" :disabled="!uploadFile || uploadingAsset" @click="handleUploadAsset">
            {{ uploadingAsset ? '上传中…' : '确认入库' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 本地目录同步弹窗 -->
    <div v-if="showSyncModal" class="modal-mask" @click.self="showSyncModal = false">
      <div class="modal-box">
        <h3>从本地演职员表目录同步</h3>
        <p class="modal-tip">扫描目录按子文件夹（女主/男主/女反/男反/女配/男配）自动归类并复制入工作台持久化存储。</p>
        <label class="f-item full">
          <span>本地文件夹路径</span>
          <input v-model.trim="syncDirPath" class="f-input" placeholder="/path/to/演职员表" />
        </label>
        <label class="fav-check" style="margin-top: 10px">
          <input v-model="syncForceOverwrite" type="checkbox" />
          <span>覆盖已存在的同名条目元数据</span>
        </label>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="showSyncModal = false">取消</button>
          <button class="btn btn-primary" :disabled="syncing" @click="handleSyncDir">
            {{ syncing ? '同步中…' : '开始同步' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 同屏选角对比弹窗 -->
    <div v-if="showCompareModal" class="modal-mask" @click.self="showCompareModal = false">
      <div class="compare-modal">
        <div class="detail-head">
          <h3>同屏选角对比 ({{ comparedAssets.length }} 人)</h3>
          <button class="btn btn-ghost btn-sm" @click="showCompareModal = false">关闭</button>
        </div>
        <div class="compare-grid">
          <div v-for="ch in comparedAssets" :key="ch.id" class="compare-card">
            <img :src="ch.image_url" :alt="ch.name" class="compare-img" />
            <div class="compare-info">
              <strong>{{ ch.name }} <span v-if="ch.en_name">({{ ch.en_name }})</span></strong>
              <span class="role-pill-mini" :style="{ background: roleColor(ch.role) }">{{ ch.role }}</span>
              <p>{{ ch.appearance }}</p>
              <p class="muted">{{ ch.outfit }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  Check, Columns2, Download, FolderSync, Plus, Search, Star, Trash2, UploadCloud, Users, Volume2,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { castAssetsAPI, type CastAssetItem, type CastLineupItem } from '~/composables/useCastAssetsApi'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const ROLE_COLORS: Record<string, string> = {
  女主: '#c84b5b',
  男主: '#255387',
  女反: '#8e3068',
  男反: '#9a5b13',
  女配: '#2f7d6b',
  男配: '#526072',
  场景: '#0e7490',
  道具: '#b45309',
}
const roleChoices = ['女主', '男主', '女反', '男反', '女配', '男配', '场景', '道具', '未分类']

function roleColor(role: string): string {
  return ROLE_COLORS[role] || '#6366f1'
}

const loading = ref(true)
const characters = ref<CastAssetItem[]>([])
const lineups = ref<CastLineupItem[]>([])
const defaultSourceDir = ref('')

const activeRole = ref('ALL')
const activeSeries = ref('ALL')
const activeGender = ref('ALL')
const activeTag = ref('')
const activeLineupId = ref<number | null>(null)
const onlyFavorites = ref(false)
const onlyWithVoice = ref(false)
const searchQuery = ref('')
const cardView = ref<'headshot' | 'sheet'>('headshot')
const compareIds = ref<Set<number>>(new Set())

const activeAsset = ref<CastAssetItem | null>(null)
const editForm = ref<any>({})
const savingDetail = ref(false)
const uploadingVoice = ref(false)

const showUploadModal = ref(false)
const uploadFile = ref<File | null>(null)
const uploadVoiceFile = ref<File | null>(null)
const uploadingAsset = ref(false)
const uploadForm = ref({
  name: '',
  en_name: '',
  role: '女主',
  gender: '女',
  appearance: '',
})

const showSyncModal = ref(false)
const syncDirPath = ref('')
const syncForceOverwrite = ref(false)
const syncing = ref(false)

const showCompareModal = ref(false)

useDismissibleLayer({
  open: () => Boolean(activeAsset.value),
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!savingDetail.value) activeAsset.value = null },
})
useDismissibleLayer({
  open: showUploadModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!uploadingAsset.value) showUploadModal.value = false },
})
useDismissibleLayer({
  open: showSyncModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!syncing.value) showSyncModal.value = false },
})
useDismissibleLayer({
  open: showCompareModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { showCompareModal.value = false },
})

const roleStats = computed(() => {
  const counts = new Map<string, number>()
  for (const ch of characters.value) {
    counts.set(ch.role, (counts.get(ch.role) || 0) + 1)
  }
  const order = ['女主', '男主', '女反', '男反', '女配', '男配']
  return Array.from(counts.entries())
    .sort((a, b) => {
      const ia = order.indexOf(a[0])
      const ib = order.indexOf(b[0])
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
    })
    .map(([role, count]) => ({ role, count }))
})

const seriesList = computed(() => {
  const set = new Set<string>()
  for (const ch of characters.value) {
    if (ch.series) set.add(ch.series)
  }
  return Array.from(set)
})

const favoriteCount = computed(() => characters.value.filter(c => c.favorite).length)
const voiceBoundCount = computed(() => characters.value.filter(c => Boolean(c.voice_audio_url)).length)

const topTags = computed(() => {
  const map = new Map<string, number>()
  for (const ch of characters.value) {
    for (const tg of ch.tags || []) {
      map.set(tg, (map.get(tg) || 0) + 1)
    }
  }
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([tag, count]) => ({ tag, count }))
})

const filteredCharacters = computed(() => {
  const q = searchQuery.value.toLowerCase()
  const activeLineup = activeLineupId.value
    ? lineups.value.find(l => l.id === activeLineupId.value)
    : null
  const lineupSet = activeLineup ? new Set(activeLineup.asset_ids) : null

  return characters.value.filter(ch => {
    if (activeRole.value !== 'ALL' && ch.role !== activeRole.value) return false
    if (activeSeries.value !== 'ALL' && ch.series !== activeSeries.value) return false
    if (activeGender.value !== 'ALL' && ch.gender !== activeGender.value) return false
    if (onlyFavorites.value && !ch.favorite) return false
    if (onlyWithVoice.value && !ch.voice_audio_url) return false
    if (activeTag.value && !(ch.tags || []).includes(activeTag.value)) return false
    if (lineupSet && !lineupSet.has(ch.id)) return false
    if (q) {
      const hay = `${ch.name} ${ch.en_name} ${ch.role} ${ch.series} ${(ch.tags || []).join(' ')} ${ch.appearance} ${ch.outfit} ${ch.notes}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

const comparedAssets = computed(() =>
  characters.value.filter(c => compareIds.value.has(c.id)),
)

async function loadAssets() {
  loading.value = true
  try {
    const res = await castAssetsAPI.list()
    characters.value = res.characters || []
    lineups.value = res.lineups || []
    if (res.default_source_dir) {
      defaultSourceDir.value = res.default_source_dir
      syncDirPath.value = res.default_source_dir
    }
  } catch (err: any) {
    toast.error(err?.message || '加载资产库失败')
  } finally {
    loading.value = false
  }
}

function resetFilters() {
  activeRole.value = 'ALL'
  activeSeries.value = 'ALL'
  activeGender.value = 'ALL'
  activeTag.value = ''
  activeLineupId.value = null
  onlyFavorites.value = false
  onlyWithVoice.value = false
  searchQuery.value = ''
}

function toggleCompare(id: number) {
  const next = new Set(compareIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  compareIds.value = next
}

async function toggleFavorite(ch: CastAssetItem) {
  try {
    const updated = await castAssetsAPI.patch(ch.id, { favorite: !ch.favorite })
    const idx = characters.value.findIndex(c => c.id === ch.id)
    if (idx >= 0) characters.value[idx] = updated
  } catch (err: any) {
    toast.error(err?.message || '更新收藏失败')
  }
}

function openDetail(ch: CastAssetItem) {
  activeAsset.value = ch
  editForm.value = {
    name: ch.name,
    en_name: ch.en_name,
    role: ch.role,
    series: ch.series,
    gender: ch.gender,
    age_range: ch.age_range,
    variant_label: ch.variant_label,
    headshot_pos: ch.headshot_pos || '79% 18%',
    tagsText: (ch.tags || []).join(', '),
    appearance: ch.appearance,
    outfit: ch.outfit,
    notes: ch.notes,
    favorite: ch.favorite,
  }
}

async function saveDetail() {
  if (!activeAsset.value) return
  savingDetail.value = true
  try {
    const tags = String(editForm.value.tagsText || '')
      .split(/[,，、]/)
      .map(s => s.trim())
      .filter(Boolean)
    const updated = await castAssetsAPI.patch(activeAsset.value.id, {
      name: editForm.value.name,
      en_name: editForm.value.en_name,
      role: editForm.value.role,
      series: editForm.value.series,
      gender: editForm.value.gender,
      age_range: editForm.value.age_range,
      variant_label: editForm.value.variant_label,
      headshot_pos: editForm.value.headshot_pos,
      tags,
      appearance: editForm.value.appearance,
      outfit: editForm.value.outfit,
      notes: editForm.value.notes,
      favorite: editForm.value.favorite,
    })
    activeAsset.value = updated
    const idx = characters.value.findIndex(c => c.id === updated.id)
    if (idx >= 0) characters.value[idx] = updated
    toast.success('角色资产已保存')
  } catch (err: any) {
    toast.error(err?.message || '保存失败')
  } finally {
    savingDetail.value = false
  }
}

async function onUploadAssetVoice(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file || !activeAsset.value) return
  uploadingVoice.value = true
  try {
    const updated = await castAssetsAPI.uploadVoice(activeAsset.value.id, file)
    activeAsset.value = updated
    const idx = characters.value.findIndex(c => c.id === updated.id)
    if (idx >= 0) characters.value[idx] = updated
    toast.success('默认音色已绑定')
  } catch (err: any) {
    toast.error(err?.message || '音色上传失败')
  } finally {
    uploadingVoice.value = false
  }
}

async function clearAssetVoice() {
  if (!activeAsset.value) return
  try {
    const updated = await castAssetsAPI.patch(activeAsset.value.id, { voice_audio_path: null })
    activeAsset.value = updated
    const idx = characters.value.findIndex(c => c.id === updated.id)
    if (idx >= 0) characters.value[idx] = updated
    toast.success('已清除默认音色')
  } catch (err: any) {
    toast.error(err?.message || '操作失败')
  }
}

async function handleDeleteAsset(ch: CastAssetItem) {
  if (!window.confirm(`确定删除人物资产「${ch.name}」吗？`)) return
  try {
    await castAssetsAPI.del(ch.id)
    characters.value = characters.value.filter(c => c.id !== ch.id)
    activeAsset.value = null
    toast.success('已删除角色资产')
  } catch (err: any) {
    toast.error(err?.message || '删除失败')
  }
}

async function handleUploadAsset() {
  if (!uploadFile.value) return
  uploadingAsset.value = true
  try {
    const fd = new FormData()
    fd.append('file', uploadFile.value, uploadFile.value.name)
    fd.append('name', uploadForm.value.name || uploadFile.value.name.replace(/\.[^.]+$/, ''))
    fd.append('en_name', uploadForm.value.en_name)
    fd.append('role', uploadForm.value.role)
    fd.append('gender', uploadForm.value.gender)
    fd.append('appearance', uploadForm.value.appearance)
    if (uploadVoiceFile.value) {
      fd.append('voice_file', uploadVoiceFile.value, uploadVoiceFile.value.name)
    }
    const created = await castAssetsAPI.upload(fd)
    characters.value.unshift(created)
    showUploadModal.value = false
    uploadFile.value = null
    uploadVoiceFile.value = null
    uploadForm.value = { name: '', en_name: '', role: '女主', gender: '女', appearance: '' }
    toast.success(`已入库「${created.name}」`)
  } catch (err: any) {
    toast.error(err?.message || '入库失败')
  } finally {
    uploadingAsset.value = false
  }
}

async function handleSyncDir() {
  syncing.value = true
  try {
    const res = await castAssetsAPI.importDir({
      source_dir: syncDirPath.value,
      force_overwrite: syncForceOverwrite.value,
    })
    characters.value = res.characters || []
    lineups.value = res.lineups || []
    showSyncModal.value = false
    toast.success(`同步完成：新增 ${res.imported} 人，更新 ${res.updated} 人，跳过 ${res.skipped} 人`)
  } catch (err: any) {
    toast.error(err?.message || '同步失败')
  } finally {
    syncing.value = false
  }
}

async function openSaveLineupModal() {
  const name = window.prompt('请输入新选角阵容名称：', `选角阵容 ${lineups.value.length + 1}`)
  if (!name || !name.trim()) return
  try {
    const created = await castAssetsAPI.createLineup({
      name: name.trim(),
      asset_ids: Array.from(compareIds.value),
    })
    lineups.value.unshift(created)
    toast.success(`已保存选角阵容「${created.name}」`)
  } catch (err: any) {
    toast.error(err?.message || '保存阵容失败')
  }
}

onMounted(loadAssets)
</script>

<style scoped>
.assets-page {
  height: 100%;
  overflow-y: auto;
  padding: 24px 28px 64px;
}
.assets-wrap {
  max-width: 1400px;
  margin: 0 auto;
}
.assets-hero {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
  margin-bottom: 20px;
  flex-wrap: wrap;
}
.hero-title {
  margin: 0 0 4px;
  font-size: 24px;
  font-weight: 700;
  color: var(--text-0);
}
.hero-sub {
  margin: 0;
  font-size: 13px;
  color: var(--text-2);
}
.hero-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.dashboard {
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 16px 18px;
  margin-bottom: 14px;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.kpi-card {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.kpi-label { font-size: 11px; color: var(--text-3); }
.kpi-val { font-size: 22px; font-weight: 700; color: var(--text-0); line-height: 1.1; }
.kpi-sub { font-size: 11px; color: var(--text-2); }
.dist-head {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-3);
  margin-bottom: 6px;
}
.stacked-bar {
  height: 10px;
  border-radius: 999px;
  overflow: hidden;
  display: flex;
  gap: 2px;
  background: var(--bg-2);
  margin-bottom: 10px;
}
.stacked-seg { height: 100%; cursor: pointer; transition: opacity 0.14s; }
.stacked-seg:hover { opacity: 0.8; }
.chip-row { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12px;
  cursor: pointer;
}
.chip.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.chip-dot { width: 8px; height: 8px; border-radius: 50%; }
.chip-count { font-size: 11px; opacity: 0.78; }

.lineup-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.lineup-left, .lineup-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lineup-title { font-size: 12px; font-weight: 600; color: var(--text-2); }
.lineup-pill {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 12px;
  cursor: pointer;
}
.lineup-pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.search-box {
  position: relative;
  flex: 1;
  min-width: 220px;
}
.search-ico {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text-3);
}
.search-input {
  width: 100%;
  height: 34px;
  padding: 0 12px 0 32px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-0);
  font-size: 13px;
}
.filter-select {
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 12.5px;
}
.toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 34px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 12.5px;
  cursor: pointer;
}
.toggle-btn.active {
  border-color: var(--accent);
  background: rgba(79, 70, 229, 0.12);
  color: var(--accent);
  font-weight: 600;
}
.view-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
}
.view-btn {
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.view-btn.active {
  background: var(--bg-0);
  color: var(--text-0);
  font-weight: 600;
}

.tag-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.tag-label { font-size: 11.5px; color: var(--text-3); }
.tag-pill {
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
}
.tag-pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(235px, 1fr));
  gap: 14px;
}
.card-grid.sheet-grid {
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
}
.skeleton-card {
  height: 300px;
  border-radius: 14px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  opacity: 0.6;
}
.cast-card {
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
  cursor: pointer;
  transition: transform 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.cast-card:hover {
  transform: translateY(-2px);
  border-color: var(--accent);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.08);
}
.cast-card.selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.28);
}
.card-media {
  position: relative;
  background: var(--bg-2);
  overflow: hidden;
}
.card-media.headshot {
  aspect-ratio: 4 / 5;
}
.card-media.headshot img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transform: scale(1.65);
  transform-origin: 80% 18%;
}
.card-media.sheet {
  aspect-ratio: 16 / 9;
}
.card-media.sheet img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #f5f5f5;
}
.role-badge {
  position: absolute;
  left: 8px;
  top: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  color: #fff;
  font-size: 11px;
  font-weight: 600;
}
.variant-badge {
  position: absolute;
  left: 8px;
  bottom: 8px;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: 10.5px;
}
.voice-badge {
  position: absolute;
  right: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.9);
  color: #fff;
  font-size: 10.5px;
  font-weight: 600;
}
.card-top-right {
  position: absolute;
  right: 8px;
  top: 8px;
  display: flex;
  gap: 5px;
}
.overlay-ico {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: none;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.overlay-ico.fav { color: #fbbf24; }
.overlay-ico.checked { background: var(--accent); color: #fff; }
.card-body { padding: 11px 13px 13px; }
.card-title-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
}
.card-name { margin: 0; font-size: 15px; font-weight: 700; color: var(--text-0); }
.card-en { font-size: 12px; color: var(--text-3); }
.card-sub {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--text-2);
  flex-wrap: wrap;
}
.dim-pill {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--text-3);
}
.card-tags {
  margin-top: 7px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.mini-tag {
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  font-size: 10.5px;
  color: var(--text-2);
}
.card-desc {
  margin: 7px 0 0;
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.empty-box {
  margin-top: 32px;
  padding: 48px 24px;
  text-align: center;
  border-radius: 16px;
  border: 1px dashed var(--border);
  background: var(--bg-0);
}
.empty-icon { color: var(--accent); margin-bottom: 8px; }
.empty-actions { display: flex; justify-content: center; gap: 10px; margin-top: 14px; }

.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.56);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 80;
  padding: 20px;
}
.modal-box {
  width: 520px;
  max-width: 95vw;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
}
.modal-box h3 { margin: 0 0 12px; font-size: 16px; color: var(--text-0); }
.modal-tip { margin: 0 0 12px; font-size: 12.5px; color: var(--text-2); }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }

.detail-modal {
  width: 1120px;
  max-width: 96vw;
  max-height: 90vh;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 16px;
  display: grid;
  grid-template-columns: 1.25fr 1fr;
  overflow: hidden;
}
.detail-left {
  background: #141418;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px;
  min-height: 0;
}
.detail-full-img {
  max-width: 100%;
  max-height: 76vh;
  object-fit: contain;
  border-radius: 8px;
}
.detail-meta-strip {
  margin-top: 10px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.7);
  display: flex;
  gap: 6px;
}
.detail-right {
  padding: 18px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.detail-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.detail-head h3 { margin: 0; font-size: 17px; color: var(--text-0); }
.detail-sub { font-size: 11px; color: var(--text-3); }
.detail-head-btns { display: flex; gap: 6px; }
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.f-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-2);
}
.f-item.full { width: 100%; }
.f-input, .f-textarea {
  width: 100%;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-0);
  font-size: 12.5px;
}
.voice-box {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
}
.voice-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-1);
  margin-bottom: 6px;
}
.voice-btns { display: flex; gap: 6px; }
.voice-player { width: 100%; height: 32px; }
.voice-empty { margin: 0; font-size: 11.5px; color: var(--text-3); }
.detail-footer {
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.fav-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-1);
  cursor: pointer;
}
.upload-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 22px;
  border-radius: 10px;
  border: 1.5px dashed var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 12.5px;
  cursor: pointer;
}
.compare-modal {
  width: 1200px;
  max-width: 96vw;
  max-height: 90vh;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 18px 20px;
  overflow-y: auto;
}
.compare-grid {
  margin-top: 14px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 14px;
}
.compare-card {
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  background: var(--bg-1);
}
.compare-img {
  width: 100%;
  aspect-ratio: 16 / 9;
  object-fit: contain;
  background: #f5f5f5;
}
.compare-info {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--text-1);
}
.compare-info p { margin: 6px 0 0; line-height: 1.45; }
.compare-info .muted { color: var(--text-2); }
.role-pill-mini {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  color: #fff;
  font-size: 10.5px;
}
@media (max-width: 900px) {
  .kpi-grid { grid-template-columns: repeat(2, 1fr); }
  .detail-modal { grid-template-columns: 1fr; }
}
</style>
