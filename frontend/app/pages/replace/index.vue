<template>
  <div class="replace-list-page">
    <div class="list-wrap">
      <header class="list-hero">
        <div>
          <h1 class="hero-title">替换工作室</h1>
          <p class="hero-sub">基于 HappyWan 官方视频编辑（edit）能力，对已有短剧成片进行人物与场景一致性替换，保留原片运镜、动作时序与音轨。</p>
        </div>
        <button class="btn btn-primary btn-lg" @click="showCreate = true">
          <Plus :size="16" :stroke-width="2.2" />
          新建替换项目
        </button>
      </header>

      <div v-if="loading" class="card-grid">
        <div v-for="i in 4" :key="i" class="skeleton-card" />
      </div>

      <div v-else-if="items.length" class="card-grid">
        <article
          v-for="item in items"
          :key="item.id"
          class="project-card"
          @click="navigateTo(`/replace/${item.id}`)"
        >
          <div class="card-cover">
            <img v-if="item.poster_path" :src="mediaUrl(item.poster_path)" :alt="item.title" class="cover-img" />
            <div v-else class="cover-placeholder">
              <Film :size="28" :stroke-width="1.6" />
              <span>待上传原片</span>
            </div>
            <span v-if="item.duration_sec" class="dur-badge">{{ formatSec(item.duration_sec) }}</span>
            <span v-if="item.export_path" class="export-badge">已导出</span>
          </div>
          <div class="card-body">
            <div class="card-head">
              <h3 class="card-title">{{ item.title }}</h3>
              <button class="icon-del" title="删除项目" @click.stop="confirmDelete(item)">
                <Trash2 :size="14" />
              </button>
            </div>
            <div class="card-meta">
              <span>{{ item.episode_count || 1 }} 集</span>
              <span>·</span>
              <span>{{ item.segment_count }} 分段</span>
              <span>·</span>
              <span>已采用 {{ item.adopted_count }}/{{ item.segment_count }}</span>
              <span v-if="item.aspect_ratio">· {{ item.aspect_ratio }}</span>
            </div>
            <div v-if="item.job && item.job.status === 'running'" class="card-job">
              {{ item.job.message || '后台处理中…' }}
            </div>
          </div>
        </article>
      </div>

      <div v-else class="empty-box">
        <Sparkles :size="36" :stroke-width="1.5" class="empty-icon" />
        <h3>还没有替换项目</h3>
        <p>上传一段已有短剧视频，自动切镜、识别人物朝向与场景，即可使用 HappyWan 进行高一致性换人与换场景。</p>
        <button class="btn btn-primary" @click="showCreate = true">
          <Plus :size="15" />
          新建第一个替换项目
        </button>
      </div>
    </div>

    <!-- 新建弹窗 -->
    <div v-if="showCreate" class="modal-mask" @click.self="showCreate = false">
      <div class="modal-box">
        <h3>新建替换项目</h3>
        <label class="field-label">项目名称</label>
        <input
          v-model.trim="newTitle"
          class="text-input"
          placeholder="例如：第01集 · 赛博朋克角色替换"
          @keydown.enter="handleCreate"
        />
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="showCreate = false">取消</button>
          <button class="btn btn-primary" :disabled="creating" @click="handleCreate">
            {{ creating ? '创建中…' : '创建并进入工作台' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Film, Plus, Sparkles, Trash2 } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { formatSec, mediaUrl, replaceAPI } from '~/composables/useReplaceApi'

const loading = ref(true)
const items = ref<any[]>([])
const showCreate = ref(false)
const newTitle = ref('')
const creating = ref(false)

async function loadList() {
  loading.value = true
  try {
    const res = await replaceAPI.list()
    items.value = res.items || []
  } catch (err: any) {
    toast.error(err?.message || '加载项目列表失败')
  } finally {
    loading.value = false
  }
}

async function handleCreate() {
  creating.value = true
  try {
    const title = newTitle.value.trim() || `替换项目 ${new Date().toLocaleDateString('zh-CN')}`
    const created = await replaceAPI.create(title)
    showCreate.value = false
    newTitle.value = ''
    navigateTo(`/replace/${created.id}`)
  } catch (err: any) {
    toast.error(err?.message || '创建失败')
  } finally {
    creating.value = false
  }
}

async function confirmDelete(item: any) {
  if (!window.confirm(`确定删除替换项目「${item.title}」及其全部视频素材吗？`)) return
  try {
    await replaceAPI.del(item.id)
    toast.success('已删除项目')
    await loadList()
  } catch (err: any) {
    toast.error(err?.message || '删除失败')
  }
}

onMounted(loadList)
</script>

<style scoped>
.replace-list-page {
  height: 100%;
  overflow-y: auto;
  padding: 28px 32px 60px;
}
.list-wrap {
  max-width: 1200px;
  margin: 0 auto;
}
.list-hero {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  gap: 20px;
  margin-bottom: 28px;
}
.hero-title {
  margin: 0 0 6px;
  font-size: 26px;
  font-weight: 700;
  color: var(--text-1);
}
.hero-sub {
  margin: 0;
  font-size: 13.5px;
  color: var(--text-2);
  max-width: 680px;
}
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 18px;
}
.skeleton-card {
  height: 230px;
  border-radius: 14px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  opacity: 0.6;
}
.project-card {
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
  cursor: pointer;
  transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.project-card:hover {
  transform: translateY(-2px);
  border-color: var(--accent);
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.08);
}
.card-cover {
  position: relative;
  aspect-ratio: 16 / 9;
  background: var(--bg-2);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.cover-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  color: var(--text-3);
  font-size: 12px;
}
.dur-badge {
  position: absolute;
  right: 8px;
  bottom: 8px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
}
.export-badge {
  position: absolute;
  left: 8px;
  top: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: #16a34a;
  color: #fff;
}
.card-body {
  padding: 12px 14px 14px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.icon-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  padding: 4px;
  border-radius: 6px;
  cursor: pointer;
}
.icon-del:hover {
  color: #ef4444;
  background: rgba(239, 68, 68, 0.1);
}
.card-meta {
  display: flex;
  gap: 6px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-2);
}
.card-job {
  margin-top: 8px;
  font-size: 12px;
  color: var(--accent);
}
.empty-box {
  margin-top: 48px;
  padding: 48px 24px;
  text-align: center;
  border-radius: 16px;
  border: 1px dashed var(--border);
  background: var(--bg-0);
}
.empty-icon {
  color: var(--accent);
  margin-bottom: 10px;
}
.empty-box h3 {
  margin: 0 0 8px;
  font-size: 17px;
  color: var(--text-1);
}
.empty-box p {
  margin: 0 auto 18px;
  max-width: 460px;
  font-size: 13px;
  color: var(--text-2);
}
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 60;
}
.modal-box {
  width: 420px;
  max-width: 92vw;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
}
.modal-box h3 {
  margin: 0 0 14px;
  font-size: 16px;
  color: var(--text-1);
}
.field-label {
  display: block;
  font-size: 12.5px;
  color: var(--text-2);
  margin-bottom: 6px;
}
.text-input {
  width: 100%;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-1);
  font-size: 13.5px;
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
