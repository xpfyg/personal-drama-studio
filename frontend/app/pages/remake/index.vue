<template>
  <div class="remake-hub-page">
    <div class="hub-wrap">
      <!-- 顶部工作室 Hero 面板（统一工作台明暗主题） -->
      <header class="hub-hero">
        <div class="hero-copy">
          <div class="hero-kicker">
            <Sparkles :size="13" />
            <span>VIDEO EDIT LOCALIZATION · SERIES DIRECTOR MEMORY</span>
          </div>
          <h1 class="hero-title">复刻工作室</h1>
          <p class="hero-sub">
            专注<strong>视频编辑本土化复刻</strong>：支持 <strong>4 款全模态拉片导演模型</strong>（Seed 2.2 Turbo / Coze 2.2 Turbo / Qwen 3.8 Omni / Qwen 3.5 Omni）沉淀全剧人物、场景、道具与跨集衔接记忆；
            严格遵循<strong>所选模型直出（不自动降级）</strong>，分段提示词与参考图 1:1 槽位对照、点击即放大灯箱查验。
          </p>
        </div>
        <button class="btn btn-primary btn-lg" @click="openCreate">
          <Plus :size="16" :stroke-width="2.2" />
          新建复刻剧目
        </button>
      </header>

      <!-- 核心能力矩阵条 -->
      <section class="capability-grid">
        <div class="cap-card">
          <div class="cap-icon indigo"><Brain :size="16" /></div>
          <div class="cap-body">
            <strong>跨集拉片导演记忆</strong>
            <span>4 款全模态模型可选，自动区分无缝衔接、换场跳切与回忆闪回</span>
          </div>
        </div>
        <div class="cap-card">
          <div class="cap-icon blue"><Layers :size="16" /></div>
          <div class="cap-body">
            <strong>全剧资产圣经锁定</strong>
            <span>一角多造型定妆照 · 场景母版 · 核心道具 · 角色样音跨集零漂移</span>
          </div>
        </div>
        <div class="cap-card">
          <div class="cap-icon violet"><ImageIcon :size="16" /></div>
          <div class="cap-body">
            <strong>1:1 参考槽位与高清灯箱</strong>
            <span>提示词内 @图片N/@视频1/@音频N 双向高亮联动，所有参考图点即放大</span>
          </div>
        </div>
        <div class="cap-card">
          <div class="cap-icon emerald"><ShieldCheck :size="16" /></div>
          <div class="cap-body">
            <strong>所选模型直出不降级</strong>
            <span>Seedance 2.6 / 2.5 / 2.0 &amp; HappyWan 精准调用，默认 480p 轻量测试</span>
          </div>
        </div>
      </section>

      <!-- 剧目列表区 -->
      <div class="section-bar">
        <div class="section-title-group">
          <h2>复刻剧目</h2>
          <span class="count-badge">{{ items.length }} 部剧目</span>
        </div>
        <button class="btn btn-ghost btn-sm" :disabled="loading" @click="fetchList">
          <RefreshCw :size="13" :class="{ spin: loading }" />
          刷新列表
        </button>
      </div>

      <div v-if="loading" class="card-grid">
        <div v-for="i in 3" :key="i" class="skeleton-card" />
      </div>

      <div v-else-if="items.length" class="card-grid">
        <article
          v-for="item in items"
          :key="item.id"
          class="project-card"
          @click="navigateTo(`/remake/${item.id}`)"
        >
          <div class="card-cover">
            <img v-if="item.poster_path" :src="remakeMediaUrl(item.poster_path)" :alt="item.title" class="cover-img" />
            <div v-else class="cover-placeholder">
              <Repeat2 :size="30" :stroke-width="1.6" />
              <span>待上传第 1 集原片</span>
            </div>
            <div class="cover-scrim" />
            <div class="cover-top-badges">
              <span class="model-badge">{{ shortModelLabel(item.video_model) }}</span>
              <span v-if="item.exported_count" class="export-badge">已导出 {{ item.exported_count }} 集</span>
            </div>
            <div class="cover-bottom-bar">
              <span class="ep-pill">{{ item.episode_count || 0 }} 集</span>
              <span class="lang-pill">{{ item.target_language }}</span>
              <span v-if="item.director_memory?.episodeLogs?.length" class="mem-pill">
                <Brain :size="11" />
                导演记忆 {{ item.director_memory.episodeLogs.length }} 集
              </span>
            </div>
          </div>

          <div class="card-body">
            <div class="card-head">
              <h3 class="card-title" :title="item.title">{{ item.title }}</h3>
              <button class="icon-del" title="删除项目" @click.stop="handleDelete(item)">
                <Trash2 :size="14" />
              </button>
            </div>

            <div class="director-row">
              <span class="dir-tag">
                <Sparkles :size="11" />
                拉片导演：{{ shortDirectorLabel(item.director_model) }}
              </span>
              <span class="audio-tag">{{ audioStrategyLabel(item.audio_strategy) }}</span>
            </div>

            <div class="kpi-strip">
              <div class="kpi-cell">
                <span>角色</span>
                <strong>{{ item.character_count || 0 }}</strong>
              </div>
              <div class="kpi-cell">
                <span>定妆</span>
                <strong>{{ item.locked_look_count || 0 }}/{{ item.look_count || 0 }}</strong>
              </div>
              <div class="kpi-cell">
                <span>场景</span>
                <strong>{{ item.scene_count || 0 }}</strong>
              </div>
              <div class="kpi-cell">
                <span>道具</span>
                <strong>{{ item.prop_count || 0 }}</strong>
              </div>
            </div>

            <p v-if="item.director_memory?.seriesPremise" class="premise-preview">
              {{ item.director_memory.seriesPremise }}
            </p>

            <div v-if="item.job && item.job.status === 'running'" class="card-job">
              <span class="job-dot" />
              <span class="job-text">{{ item.job.message || '后台执行中…' }} ({{ item.job.progress }}%)</span>
            </div>

            <div class="card-foot">
              <span class="foot-hint">进入分镜拉片与提示词工作台</span>
              <ArrowRight :size="14" class="foot-arrow" />
            </div>
          </div>
        </article>
      </div>

      <div v-else class="empty-box">
        <div class="empty-icon-wrap">
          <Repeat2 :size="28" :stroke-width="1.6" />
        </div>
        <h3>还没有复刻工作室剧目</h3>
        <p>新建一个剧目后，按集上传原片即可用 4 款全模态导演模型建立跨集剧情与资产记忆，自动生成 1:1 参考槽位对齐的分镜视频编辑提示词。</p>
        <button class="btn btn-primary" @click="openCreate">
          <Plus :size="15" />
          新建第一个复刻剧目
        </button>
      </div>
    </div>

    <!-- 新建复刻项目弹窗 -->
    <div v-if="showCreate" class="modal-mask" @click.self="showCreate = false">
      <div class="modal-box">
        <div class="modal-head">
          <div>
            <h3>新建复刻工作室剧目</h3>
            <p class="modal-sub">配置全模态拉片导演、目标视频编辑模型与全剧跨集术语表</p>
          </div>
          <button class="modal-close" @click="showCreate = false">
            <X :size="16" />
          </button>
        </div>

        <div class="form-grid">
          <label class="f-item full">
            <span>剧目名称</span>
            <input v-model.trim="form.title" class="f-input" placeholder="如：鲨口逃生 · 欧美视频编辑复刻" />
          </label>
          <label class="f-item">
            <span>目标语种</span>
            <select v-model="form.target_language" class="f-select">
              <option value="English">English（英语）</option>
              <option value="Spanish">Spanish（西班牙语）</option>
              <option value="Portuguese">Portuguese（葡萄牙语）</option>
              <option value="Japanese">Japanese（日语）</option>
              <option value="Korean">Korean（韩语）</option>
              <option value="French">French（法语）</option>
              <option value="German">German（德语）</option>
              <option value="Arabic">Arabic（阿拉伯语）</option>
              <option value="Indonesian">Indonesian（印尼语）</option>
            </select>
          </label>
          <label class="f-item">
            <span>目标本土化画风定位</span>
            <input v-model.trim="form.target_locale" class="f-input" placeholder="欧美写实电影质感短剧" />
          </label>

          <div class="f-item full">
            <span>全模态拉片导演模型（负责跨集记忆、衔接判定与音画分镜拆解）</span>
            <div class="modal-director-grid">
              <button
                v-for="dm in directorModels"
                :key="dm.id"
                type="button"
                class="modal-dir-card"
                :class="{ active: form.director_model === dm.id }"
                @click="form.director_model = dm.id"
              >
                <div class="mdc-top">
                  <strong>{{ dm.shortLabel }}</strong>
                  <code>{{ dm.id }}</code>
                </div>
                <p>{{ dm.summary }}</p>
              </button>
            </div>
          </div>

          <label class="f-item">
            <span>视频编辑模型（所选即所得，不降级）</span>
            <select v-model="form.video_model" class="f-select">
              <option v-for="m in models" :key="m.id" :value="m.id">{{ m.label }}</option>
            </select>
          </label>
          <label class="f-item">
            <span>生成模式（默认视频编辑，直接改语与嘴型）</span>
            <select v-model="form.reference_mode" class="f-select">
              <option value="edit">视频编辑模式 (edit · 默认推荐)</option>
              <option value="reference">纯分镜复刻模式 (reference)</option>
            </select>
          </label>
          <label class="f-item">
            <span>视频生成分辨率</span>
            <select v-model="form.resolution" class="f-select">
              <option value="480p">480p（默认·省钱提速）</option>
              <option value="720p">720p（高清交付）</option>
              <option value="1080p">1080p（超清）</option>
            </select>
          </label>
          <label class="f-item">
            <span>视频生成并发上限（控制在 5 以下）</span>
            <select v-model.number="form.concurrency" class="f-select">
              <option :value="1">1 路串行</option>
              <option :value="2">2 路并发</option>
              <option :value="3">3 路并发</option>
              <option :value="4">4 路并发（默认上限）</option>
            </select>
          </label>
          <label v-if="form.reference_mode === 'edit'" class="f-item full">
            <span>视频编辑参考输入音轨（默认先换英语音轨再拆镜替换人物）</span>
            <select v-model="form.edit_audio_mode" class="f-select">
              <option value="dubbed">译制英文有声底片（默认推荐 · 先换 DramaDub 英语人声+原BGM/音效，0中文串音+全集锁音色）</option>
              <option value="silent">静音输入 (-an · 纯靠提示词生成声音，无原片 BGM)</option>
              <option value="source">原片中文音轨（易串中文，仅特殊无对白场景手动开启）</option>
            </select>
          </label>
          <label class="f-item full">
            <span>对白口型与音轨策略</span>
            <select v-model="form.audio_strategy" class="f-select">
              <option value="native_all">原生对嘴 + 原片 BGM（默认推荐 · 暂不用外部译制音轨）</option>
              <option value="hybrid_native_spoken">智能混合音轨（正脸开口段保留原生改声对嘴 + 混原片BGM，OS/画外音用外部清晰配音）</option>
              <option value="external_dub_all">全程覆盖外部译制音轨</option>
            </select>
          </label>
          <label class="f-item full">
            <span>全剧跨集术语表（每行：中文名 = 英文名，供多集译制与拉片统一）</span>
            <textarea
              v-model="form.glossary_text"
              rows="4"
              class="f-textarea"
              placeholder="沈念 = Ava&#10;沈珍珠 = Chloe&#10;韩墨 = Adrian&#10;沈氏集团 = Vance Group"
            />
          </label>
        </div>

        <div class="modal-actions">
          <button class="btn btn-ghost" @click="showCreate = false">取消</button>
          <button class="btn btn-primary" :disabled="!form.title || creating" @click="handleCreate">
            {{ creating ? '创建中…' : '创建并进入工作室' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  ArrowRight,
  Brain,
  Image as ImageIcon,
  Layers,
  Plus,
  RefreshCw,
  Repeat2,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'
import {
  remakeAPI,
  remakeMediaUrl,
  type RemakeDirectorModelOption,
  type RemakeModelOption,
  type RemakeProjectItem,
} from '~/composables/useRemakeApi'

const loading = ref(true)
const items = ref<RemakeProjectItem[]>([])
const models = ref<RemakeModelOption[]>([])
const directorModels = ref<RemakeDirectorModelOption[]>([])
const showCreate = ref(false)
const creating = ref(false)

useDismissibleLayer({
  open: showCreate,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!creating.value) showCreate.value = false },
})

const form = reactive({
  title: '',
  target_language: 'English',
  target_locale: '欧美写实电影质感短剧',
  director_model: 'seed-2-2-turbo-261215',
  video_model: 'happywan',
  reference_mode: 'edit' as 'edit' | 'reference',
  edit_audio_mode: 'dubbed' as 'dubbed' | 'silent' | 'source',
  resolution: '480p' as '480p' | '720p' | '1080p',
  concurrency: 4,
  audio_strategy: 'native_all',
  glossary_text: '',
  allow_privacy_fallback: false,
})

function shortDirectorLabel(id?: string): string {
  if (!id) return 'Seed 2.2 Turbo'
  if (id.includes('coze')) return 'Coze 2.2 Turbo'
  if (id.includes('qwen3.5-omni-plus')) return 'Qwen 3.5 Omni Plus'
  if (id.includes('qwen3.8-omni-flash')) return 'Qwen 3.8 Omni Flash'
  return 'Seed 2.2 Turbo'
}

function shortModelLabel(id: string): string {
  if (id.includes('seedance-2-6-flash')) return 'Seedance 2.6 Flash'
  if (id.includes('seedance-2-6')) return 'Seedance 2.6'
  if (id.includes('seedance-2-0-fast')) return 'Seedance 2.0 Fast'
  if (id.includes('seedance-2-0-mini')) return 'Seedance 2.0 Mini'
  if (id.includes('seedance-2-0')) return 'Seedance 2.0'
  if (id.includes('seedance-2-5')) return 'Seedance 2.5'
  if (id.includes('happywan-prime')) return 'HappyWan Prime'
  return 'HappyWan Edit'
}

function audioStrategyLabel(s: string): string {
  if (s === 'native_all') return '原生对嘴 + 原片BGM'
  if (s === 'hybrid_native_spoken') return '开口原生 + OS外配'
  return '全程外部音轨'
}

async function fetchList() {
  loading.value = true
  try {
    const res = await remakeAPI.list()
    items.value = res.items || []
    models.value = res.models || []
    directorModels.value = res.director_models || []
  } catch (e: any) {
    toast.error(e?.message || '加载复刻工作室列表失败')
  } finally {
    loading.value = false
  }
}

function openCreate() {
  form.title = ''
  showCreate.value = true
}

async function handleCreate() {
  if (!form.title.trim()) return
  creating.value = true
  try {
    const { resolution, reference_mode, edit_audio_mode, concurrency, ...rest } = form
    const created = await remakeAPI.create({
      ...rest,
      settings: {
        resolution,
        referenceMode: reference_mode,
        editAudioMode: edit_audio_mode,
        keepSourceAudioInEdit: edit_audio_mode === 'source',
        concurrency: Math.min(4, Math.max(1, Number(concurrency) || 4)),
      },
    })
    showCreate.value = false
    toast.success(`已创建复刻项目「${created.title}」`)
    navigateTo(`/remake/${created.id}`)
  } catch (e: any) {
    toast.error(e?.message || '创建失败')
  } finally {
    creating.value = false
  }
}

async function handleDelete(item: RemakeProjectItem) {
  if (!confirm(`确认删除复刻剧目「${item.title}」及其全部剧集和资产记录？`)) return
  try {
    await remakeAPI.remove(item.id)
    items.value = items.value.filter(x => x.id !== item.id)
    toast.success('已删除')
  } catch (e: any) {
    toast.error(e?.message || '删除失败')
  }
}

onMounted(fetchList)
</script>

<style scoped>
.remake-hub-page {
  flex: 1;
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 28px 32px 64px;
  background: var(--bg-1, #f6f7fb);
  color: var(--text-1, #0f172a);
}
.hub-wrap {
  max-width: 1280px;
  margin: 0 auto;
}

/* 顶部 Hero 面板 */
.hub-hero {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 24px;
  flex-wrap: wrap;
  padding: 24px 28px;
  border-radius: 16px;
  background: var(--bg-0, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  margin-bottom: 18px;
}
.hero-copy { flex: 1; min-width: 300px; }
.hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  letter-spacing: 0.09em;
  color: var(--accent, #4f46e5);
  background: rgba(79, 70, 229, 0.08);
  padding: 4px 10px;
  border-radius: 999px;
  font-weight: 700;
  margin-bottom: 10px;
}
.hero-title {
  font-size: 26px;
  font-weight: 750;
  margin: 0 0 8px;
  color: var(--text-1, #0f172a);
  letter-spacing: -0.01em;
}
.hero-sub {
  margin: 0;
  font-size: 13.5px;
  color: var(--text-2, #475569);
  max-width: 820px;
  line-height: 1.65;
}
.hero-sub strong { color: var(--text-1, #0f172a); font-weight: 600; }

/* 四大核心能力卡 */
.capability-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 26px;
}
.cap-card {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  padding: 13px 14px;
  border-radius: 12px;
  background: var(--bg-0, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.cap-card:hover {
  border-color: rgba(79, 70, 229, 0.35);
  box-shadow: 0 4px 12px rgba(79, 70, 229, 0.06);
}
.cap-icon {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.cap-icon.indigo { background: rgba(79, 70, 229, 0.1); color: #4f46e5; }
.cap-icon.blue { background: rgba(2, 132, 199, 0.1); color: #0284c7; }
.cap-icon.violet { background: rgba(124, 58, 237, 0.1); color: #7c3aed; }
.cap-icon.emerald { background: rgba(5, 150, 105, 0.1); color: #059669; }
.cap-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.cap-body strong { font-size: 13px; color: var(--text-1, #0f172a); font-weight: 650; }
.cap-body span { font-size: 11.5px; color: var(--text-2, #64748b); line-height: 1.45; }

/* 列表标题栏 */
.section-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 14px;
}
.section-title-group { display: flex; align-items: center; gap: 10px; }
.section-title-group h2 { margin: 0; font-size: 16px; font-weight: 700; color: var(--text-1, #0f172a); }
.count-badge {
  font-size: 11.5px;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--bg-0, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  color: var(--text-2, #64748b);
  font-weight: 600;
}

/* 剧目卡片网格 */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
  gap: 18px;
}
.skeleton-card {
  height: 330px;
  border-radius: 16px;
  background: var(--bg-0, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  animation: pulse 1.4s infinite;
}
@keyframes pulse { 0%, 100% { opacity: 0.65; } 50% { opacity: 1; } }

.project-card {
  border-radius: 16px;
  overflow: hidden;
  border: 1px solid var(--border, #e2e8f0);
  background: var(--bg-0, #ffffff);
  cursor: pointer;
  transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
  display: flex;
  flex-direction: column;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
}
.project-card:hover {
  transform: translateY(-3px);
  border-color: var(--accent, #4f46e5);
  box-shadow: 0 12px 28px rgba(79, 70, 229, 0.12);
}
.project-card:hover .foot-arrow { transform: translateX(3px); color: var(--accent, #4f46e5); }
.project-card:hover .cover-img { transform: scale(1.03); }

.card-cover {
  position: relative;
  aspect-ratio: 16 / 9;
  background: #0f172a;
  overflow: hidden;
}
.cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.35s ease;
}
.cover-scrim {
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(15, 23, 42, 0.25) 0%, rgba(15, 23, 42, 0) 42%, rgba(15, 23, 42, 0.72) 100%);
  pointer-events: none;
}
.cover-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: #94a3b8;
  font-size: 12.5px;
}
.cover-top-badges {
  position: absolute;
  top: 10px;
  left: 10px;
  right: 10px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.model-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 4px 9px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.78);
  backdrop-filter: blur(6px);
  border: 1px solid rgba(255, 255, 255, 0.18);
  color: #f8fafc;
}
.export-badge {
  font-size: 11px;
  padding: 4px 9px;
  border-radius: 7px;
  background: rgba(16, 185, 129, 0.92);
  color: #fff;
  font-weight: 600;
}
.cover-bottom-bar {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ep-pill, .lang-pill, .mem-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 6px;
  backdrop-filter: blur(6px);
}
.ep-pill, .lang-pill {
  background: rgba(15, 23, 42, 0.65);
  color: #f1f5f9;
}
.mem-pill {
  background: rgba(79, 70, 229, 0.88);
  color: #ffffff;
}

.card-body {
  padding: 15px 16px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.card-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  color: var(--text-1, #0f172a);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.icon-del {
  background: transparent;
  border: none;
  color: var(--text-3, #94a3b8);
  cursor: pointer;
  padding: 5px;
  border-radius: 7px;
  flex-shrink: 0;
}
.icon-del:hover { color: #ef4444; background: rgba(239, 68, 68, 0.1); }

.director-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dir-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(79, 70, 229, 0.08);
  color: var(--accent, #4f46e5);
}
.audio-tag {
  font-size: 11px;
  color: var(--text-2, #64748b);
}

.kpi-strip {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
}
.kpi-cell {
  padding: 7px 8px;
  border-radius: 9px;
  background: var(--bg-1, #f8fafc);
  border: 1px solid var(--border, #e2e8f0);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.kpi-cell span { font-size: 10.5px; color: var(--text-3, #64748b); }
.kpi-cell strong { font-size: 13px; font-weight: 700; color: var(--text-1, #0f172a); }

.premise-preview {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-2, #64748b);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.card-job {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--accent, #4f46e5);
  padding: 7px 10px;
  border-radius: 8px;
  background: rgba(79, 70, 229, 0.08);
  font-weight: 500;
}
.job-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent, #4f46e5);
  animation: pulse 1.1s infinite;
  flex-shrink: 0;
}
.job-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.card-foot {
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--border, #e2e8f0);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-2, #64748b);
  font-weight: 500;
}
.foot-arrow { transition: transform 0.15s ease, color 0.15s ease; }

/* 空状态 */
.empty-box {
  margin-top: 24px;
  padding: 56px 24px;
  border-radius: 16px;
  border: 1px dashed var(--border, #cbd5e1);
  background: var(--bg-0, #ffffff);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.empty-icon-wrap {
  width: 56px;
  height: 56px;
  border-radius: 16px;
  background: rgba(79, 70, 229, 0.1);
  color: var(--accent, #4f46e5);
  display: flex;
  align-items: center;
  justify-content: center;
}
.empty-box h3 { margin: 0; font-size: 18px; color: var(--text-1, #0f172a); }
.empty-box p { margin: 0 0 8px; font-size: 13px; color: var(--text-2, #64748b); max-width: 560px; line-height: 1.65; }

/* 按钮 */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  padding: 8px 14px;
  transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.btn-sm { padding: 6px 11px; font-size: 12px; border-radius: 8px; }
.btn-lg { padding: 10px 18px; font-size: 13.5px; }
.btn-primary {
  background: var(--accent, #4f46e5);
  color: #fff;
  box-shadow: 0 2px 8px rgba(79, 70, 229, 0.24);
}
.btn-primary:hover:not(:disabled) { background: #4338ca; }
.btn-primary:disabled { opacity: 0.5; cursor: not-allowed; box-shadow: none; }
.btn-ghost {
  background: var(--bg-0, #ffffff);
  border-color: var(--border, #cbd5e1);
  color: var(--text-1, #334155);
}
.btn-ghost:hover:not(:disabled) { border-color: var(--accent, #4f46e5); color: var(--accent, #4f46e5); }
.spin { animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 新建弹窗 */
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 60;
  padding: 20px;
}
.modal-box {
  width: 100%;
  max-width: 680px;
  border-radius: 16px;
  background: var(--bg-0, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.18);
  padding: 22px 24px;
  max-height: 90vh;
  overflow-y: auto;
}
.modal-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 16px;
}
.modal-head h3 { margin: 0 0 3px; font-size: 17px; font-weight: 700; color: var(--text-1, #0f172a); }
.modal-sub { margin: 0; font-size: 12.5px; color: var(--text-2, #64748b); }
.modal-close {
  border: 1px solid var(--border, #e2e8f0);
  background: var(--bg-1, #f8fafc);
  color: var(--text-2, #64748b);
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.modal-close:hover { color: var(--text-1, #0f172a); border-color: #94a3b8; }

.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.f-item { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; font-weight: 500; color: var(--text-2, #475569); }
.f-item.full { grid-column: 1 / -1; }
.f-check-card {
  flex-direction: row;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border, #cbd5e1);
  background: var(--bg-1, #f8fafc);
  cursor: pointer;
}
.f-check-card input { margin-top: 3px; accent-color: var(--accent, #4f46e5); cursor: pointer; }
.f-check-card strong { display: block; font-size: 12.5px; color: var(--text-1, #0f172a); margin-bottom: 2px; }
.f-check-sub { display: block; font-size: 11.5px; font-weight: 400; color: var(--text-2, #64748b); line-height: 1.45; }
.f-input, .f-select, .f-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 11px;
  border-radius: 9px;
  border: 1px solid var(--border, #cbd5e1);
  background: var(--bg-1, #f8fafc);
  color: var(--text-1, #0f172a);
  font-size: 13px;
  font-weight: 400;
}
.f-input:focus, .f-select:focus, .f-textarea:focus {
  outline: none;
  border-color: var(--accent, #4f46e5);
  background: var(--bg-0, #ffffff);
  box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.12);
}

.modal-director-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.modal-dir-card {
  text-align: left;
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px solid var(--border, #cbd5e1);
  background: var(--bg-1, #f8fafc);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.modal-dir-card:hover { border-color: var(--accent, #4f46e5); }
.modal-dir-card.active {
  border-color: var(--accent, #4f46e5);
  background: rgba(79, 70, 229, 0.07);
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.14);
}
.mdc-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }
.mdc-top strong { font-size: 12.5px; color: var(--text-1, #0f172a); }
.mdc-top code { font-size: 10px; color: var(--accent, #4f46e5); background: rgba(79, 70, 229, 0.08); padding: 1px 5px; border-radius: 4px; }
.modal-dir-card p { margin: 0; font-size: 11px; color: var(--text-2, #64748b); line-height: 1.4; font-weight: 400; }

.modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }

@media (max-width: 1040px) {
  .capability-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .remake-hub-page { padding: 18px 16px 48px; }
  .capability-grid, .form-grid, .modal-director-grid { grid-template-columns: 1fr; }
}
</style>
