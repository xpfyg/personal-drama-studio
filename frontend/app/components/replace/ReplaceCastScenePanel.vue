<template>
  <div class="cast-panel">
    <div class="sub-tabs">
      <button class="sub-tab" :class="{ on: tab === 'chars' }" @click="tab = 'chars'">
        角色清单 ({{ characters.length }})
      </button>
      <button class="sub-tab" :class="{ on: tab === 'scenes' }" @click="tab = 'scenes'">
        场景清单 ({{ scenes.length }})
      </button>
      <button class="sub-tab" :class="{ on: tab === 'segment' }" @click="tab = 'segment'">
        当前段绑定
      </button>
    </div>

    <!-- 角色清单 -->
    <div v-if="tab === 'chars'" class="tab-body">
      <div class="section-bar">
        <span class="hint-text">全剧各集共享角色定妆，后集 AI 识别同人将自动复用已绑形象</span>
        <button class="mini-btn" @click="$emit('addCharacter')">+ 新增角色</button>
      </div>

      <div v-if="!characters.length" class="empty-tip">
        暂无角色。可在步骤 ① 运行「AI 识别人物与场景」，或点击上方手动新增。
      </div>

      <div v-for="ch in characters" :key="ch.id" class="entity-card">
        <div class="entity-top">
          <button
            v-if="ch.thumb_path || ch.appearances?.length"
            type="button"
            class="avatar-btn"
            title="点击查看 1080P 高清出场帧与定位框"
            @click="openCharacterLightbox(ch)"
          >
            <img v-if="ch.thumb_path" :src="mediaUrl(ch.thumb_path)" class="avatar" />
            <div v-else class="avatar placeholder">{{ ch.name.slice(0, 1) }}</div>
            <span class="zoom-badge"><ZoomIn :size="12" /></span>
          </button>
          <div v-else class="avatar placeholder">{{ ch.name.slice(0, 1) }}</div>

          <div class="entity-meta">
            <input
              :value="ch.name"
              class="inline-name"
              @blur="e => patchChar(ch.id, { name: (e.target as HTMLInputElement).value })"
            />
            <div class="entity-sub">
              <button
                v-if="ch.appearances?.length"
                type="button"
                class="app-link"
                title="点击放大查看角色出场高清画面"
                @click="openCharacterLightbox(ch)"
              >
                {{ appearanceSummary(ch) }} · 看大图
              </button>
              <span v-else>出场 0 次</span>
              <label class="switch-inline">
                <input
                  type="checkbox"
                  :checked="ch.replace_enabled"
                  @change="e => patchChar(ch.id, { replace_enabled: (e.target as HTMLInputElement).checked })"
                />
                启用替换
              </label>
            </div>
          </div>

          <button class="icon-del" title="删除角色" @click="$emit('deleteCharacter', ch.id)">
            <Trash2 :size="13" />
          </button>
        </div>

        <input
          :value="ch.original_appearance"
          class="field-input"
          placeholder="原片衣着/外貌特征（用于 HappyWan 开场认人定位）"
          @blur="e => patchChar(ch.id, { original_appearance: (e.target as HTMLInputElement).value })"
        />

        <div v-if="characters.length > 1" class="merge-row">
          <span>合并到：</span>
          <select class="mini-select" @change="e => onMergeChar(ch.id, e)">
            <option value="">选择同一人物…</option>
            <option v-for="other in characters.filter(x => x.id !== ch.id)" :key="other.id" :value="other.id">
              {{ other.name }}
            </option>
          </select>
        </div>

        <div v-if="ch.replace_enabled" class="target-box">
          <div
            class="target-preview"
            :class="{ zoomable: Boolean(ch.target_image_path) }"
            :title="ch.target_image_path ? '点击查看目标定妆大图' : ''"
            @click="ch.target_image_path && openImageLightbox(ch.target_image_path, `${ch.name} · 目标定妆图`, ch.target_description)"
          >
            <img v-if="ch.target_image_path" :src="mediaUrl(ch.target_image_path)" class="target-img" />
            <span v-if="ch.target_image_path" class="zoom-badge"><ZoomIn :size="12" /></span>
            <div v-else class="target-empty">
              {{ ch.target_task_id ? 'AI 生图中…' : '待设置目标定妆图' }}
            </div>
          </div>
          <div class="target-controls">
            <textarea
              :value="ch.target_description"
              rows="2"
              class="field-textarea"
              placeholder="目标角色形象描述（如：银发未来感机能夹克青年）"
              @blur="e => patchChar(ch.id, { target_description: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="target-btns">
              <label class="mini-btn">
                上传图
                <input type="file" accept="image/*" hidden @change="e => onUploadTarget('char', ch.id, e)" />
              </label>
              <button class="mini-btn" :disabled="Boolean(ch.target_task_id)" @click="onGenerateTarget('char', ch)">
                {{ ch.target_task_id ? '生成中…' : 'AI 生成定妆图' }}
              </button>
              <button class="mini-btn" @click="openLibraryPicker('char', ch.id)">从角色库导入</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 场景清单（可选） -->
    <div v-else-if="tab === 'scenes'" class="tab-body">
      <div class="section-bar">
        <span class="hint-text">场景替换默认关闭；关闭时将保留原片场景与陈设。</span>
        <button class="mini-btn" @click="$emit('addScene')">+ 新增场景</button>
      </div>

      <div v-if="!scenes.length" class="empty-tip">
        暂无场景。可在步骤 ① 运行 AI 识别，或手动新增。
      </div>

      <div v-for="sc in scenes" :key="sc.id" class="entity-card">
        <div class="entity-top">
          <button
            v-if="sc.thumb_path"
            type="button"
            class="avatar-btn"
            title="点击查看原片场景高清大图"
            @click="openImageLightbox(sc.thumb_path, `${sc.name} · 原片场景`, sc.original_description)"
          >
            <img :src="mediaUrl(sc.thumb_path)" class="avatar" />
            <span class="zoom-badge"><ZoomIn :size="12" /></span>
          </button>
          <div v-else class="avatar placeholder">景</div>

          <div class="entity-meta">
            <input
              :value="sc.name"
              class="inline-name"
              @blur="e => patchScene(sc.id, { name: (e.target as HTMLInputElement).value })"
            />
            <div class="entity-sub">
              <label class="switch-inline">
                <input
                  type="checkbox"
                  :checked="sc.replace_enabled"
                  @change="e => patchScene(sc.id, { replace_enabled: (e.target as HTMLInputElement).checked })"
                />
                启用场景替换
              </label>
            </div>
          </div>

          <button class="icon-del" title="删除场景" @click="$emit('deleteScene', sc.id)">
            <Trash2 :size="13" />
          </button>
        </div>

        <div v-if="sc.replace_enabled" class="target-box">
          <div
            class="target-preview"
            :class="{ zoomable: Boolean(sc.target_image_path) }"
            :title="sc.target_image_path ? '点击查看目标场景大图' : ''"
            @click="sc.target_image_path && openImageLightbox(sc.target_image_path, `${sc.name} · 目标场景图`, sc.target_description)"
          >
            <img v-if="sc.target_image_path" :src="mediaUrl(sc.target_image_path)" class="target-img" />
            <span v-if="sc.target_image_path" class="zoom-badge"><ZoomIn :size="12" /></span>
            <div v-else class="target-empty">
              {{ sc.target_task_id ? 'AI 生图中…' : '待设置目标场景图' }}
            </div>
          </div>
          <div class="target-controls">
            <textarea
              :value="sc.target_description"
              rows="2"
              class="field-textarea"
              placeholder="目标场景描述（如：雨夜赛博朋克霓虹街头，冷蓝湿滑反光）"
              @blur="e => patchScene(sc.id, { target_description: (e.target as HTMLTextAreaElement).value })"
            />
            <div class="target-btns">
              <label class="mini-btn">
                上传图
                <input type="file" accept="image/*" hidden @change="e => onUploadTarget('scene', sc.id, e)" />
              </label>
              <button class="mini-btn" :disabled="Boolean(sc.target_task_id)" @click="onGenerateTarget('scene', sc)">
                {{ sc.target_task_id ? '生成中…' : 'AI 生成空景图' }}
              </button>
              <button class="mini-btn" @click="openLibraryPicker('scene', sc.id)">从场景库导入</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 当前段绑定与人物定位 -->
    <div v-else class="tab-body">
      <div v-if="!segment" class="empty-tip">请先在左侧选择一个分段</div>
      <template v-else>
        <div class="sub-block">
          <div class="block-title">片段 #{{ segment.idx }} 所属场景</div>
          <div class="row-2">
            <select
              class="mini-select"
              :value="segment.scene_id || ''"
              @change="e => $emit('patchSegment', segment.id, { scene_id: Number((e.target as HTMLSelectElement).value) || null })"
            >
              <option value="">未指定场景</option>
              <option v-for="sc in scenes" :key="sc.id" :value="sc.id">
                {{ sc.name }} ({{ sc.replace_enabled ? '替换' : '保留原景' }})
              </option>
            </select>
            <select
              class="mini-select"
              :value="segment.scene_override_mode || 'inherit'"
              @change="e => $emit('patchSegment', segment.id, { scene_override_mode: (e.target as HTMLSelectElement).value })"
            >
              <option value="inherit">跟随所属场景设置</option>
              <option value="keep_original">本段强制保留原场景</option>
            </select>
          </div>
        </div>

        <div class="sub-block">
          <div class="block-title-row">
            <span class="block-title">片段 #{{ segment.idx }} 出场人物定位</span>
            <button
              class="mini-btn"
              :disabled="redetecting"
              title="结合当前角色头像对照表重新识别本段"
              @click="$emit('redetectSegment', segment.id)"
            >
              {{ redetecting ? '重认中…' : 'AI 带角色库重认本段' }}
            </button>
          </div>

          <div v-for="(b, idx) in segment.bindings" :key="`${b.characterId}-${idx}`" class="binding-card">
            <div class="binding-head">
              <select
                class="mini-select char-swap-select"
                :value="b.characterId"
                @change="e => updateBinding(idx, { characterId: Number((e.target as HTMLSelectElement).value) })"
              >
                <option v-for="ch in characters" :key="ch.id" :value="ch.id">
                  {{ ch.name }}{{ ch.target_image_path ? ' ✓' : '' }}
                </option>
              </select>
              <button
                type="button"
                class="mini-btn time-chip"
                title="跳转到此人物所在的视频时刻"
                @click="$emit('seekToTime', b.anchorTimeSec ?? 0)"
              >
                @{{ Number(b.anchorTimeSec ?? 0).toFixed(1) }}s
              </button>
              <button class="icon-del" title="解绑" @click="removeBinding(idx)"><Trash2 :size="12" /></button>
            </div>
            <select
              class="mini-select"
              :value="b.screenPosition || '居中'"
              @change="e => updateBinding(idx, { screenPosition: (e.target as HTMLSelectElement).value })"
            >
              <option value="左侧">画面左侧</option>
              <option value="左中">画面左中</option>
              <option value="居中">画面居中</option>
              <option value="右中">画面右中</option>
              <option value="右侧">画面右侧</option>
            </select>
            <input
              :value="b.originalAppearance || ''"
              class="field-input"
              placeholder="本段原片衣着定位（留空则继承角色默认）"
              @blur="e => updateBinding(idx, { originalAppearance: (e.target as HTMLInputElement).value })"
            />
          </div>

          <div v-if="unboundCharacters.length" class="add-bind-row">
            <select v-model="addBindCharId" class="mini-select">
              <option value="">添加出场人物…</option>
              <option v-for="ch in unboundCharacters" :key="ch.id" :value="ch.id">{{ ch.name }}</option>
            </select>
            <button class="mini-btn" :disabled="!addBindCharId" @click="addBinding">绑定</button>
          </div>
        </div>
      </template>
    </div>

    <!-- 工作台角色库 / 场景库只读导入弹窗 -->
    <div v-if="pickerOpen" class="modal-mask" @click.self="pickerOpen = false">
      <div class="modal-box">
        <h3>{{ pickerKind === 'char' ? '从工作台角色库导入（只读）' : '从工作台场景库导入（只读）' }}</h3>
        <div v-if="!pickerList.length" class="empty-tip">工作台暂无已生图的资产可导入</div>
        <div v-else class="lib-grid">
          <div v-for="item in pickerList" :key="item.id" class="lib-card" @click="selectLibraryItem(item)">
            <div class="lib-img-wrap">
              <img :src="mediaUrl(item.image_url)" class="lib-img" />
              <button
                type="button"
                class="lib-zoom-btn"
                title="放大预览"
                @click.stop="openImageLightbox(item.image_url, item.name, item.drama_title)"
              >
                <ZoomIn :size="13" />
              </button>
            </div>
            <div class="lib-name">{{ item.name }}</div>
            <div class="lib-drama">{{ item.drama_title }}</div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" @click="pickerOpen = false">关闭</button>
        </div>
      </div>
    </div>

    <!-- 高清大图预览灯箱（角色 1080P 出场帧 / 定妆图 / 场景图） -->
    <ReplaceImageLightbox
      :project-id="projectId"
      :item="lightboxItem"
      @close="lightboxItem = null"
      @jump="(segId, sec, epId) => $emit('jumpToAppearance', segId, sec, epId)"
    />
  </div>
</template>

<script setup lang="ts">
import { Trash2, ZoomIn } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import ReplaceImageLightbox, { type ReplaceLightboxItem } from './ReplaceImageLightbox.vue'
import { mediaUrl, replaceAPI } from '~/composables/useReplaceApi'

const props = defineProps<{
  projectId: number
  activeEpisodeId?: number | null
  characters: any[]
  scenes: any[]
  segment: any | null
  libraryAssets: { characters: any[]; scenes: any[] }
  redetecting?: boolean
}>()

const emit = defineEmits<{
  (e: 'refresh'): void
  (e: 'addCharacter'): void
  (e: 'deleteCharacter', id: number): void
  (e: 'addScene'): void
  (e: 'deleteScene', id: number): void
  (e: 'patchSegment', sid: number, payload: Record<string, any>): void
  (e: 'redetectSegment', sid: number): void
  (e: 'seekToTime', sec: number): void
  (e: 'jumpToAppearance', segmentId: number, sec: number, episodeId?: number): void
}>()

const tab = ref<'chars' | 'scenes' | 'segment'>('chars')
const addBindCharId = ref<number | ''>('')
const pickerOpen = ref(false)
const pickerKind = ref<'char' | 'scene'>('char')
const pickerTargetId = ref<number>(0)
const lightboxItem = ref<ReplaceLightboxItem | null>(null)

function openCharacterLightbox(ch: any) {
  lightboxItem.value = { kind: 'character', character: ch }
}

function openImageLightbox(src: string, title: string, subtitle?: string) {
  if (!src) return
  lightboxItem.value = { kind: 'image', src, title, subtitle }
}

function appearanceSummary(ch: any): string {
  const apps: any[] = Array.isArray(ch.appearances) ? ch.appearances : []
  if (!apps.length) return '出场 0 次'
  if (props.activeEpisodeId && apps.some(a => a.episodeId)) {
    const inEp = apps.filter(a => Number(a.episodeId) === Number(props.activeEpisodeId)).length
    if (inEp !== apps.length) {
      return `本集 ${inEp} 次 / 全剧 ${apps.length} 次`
    }
  }
  return `出场 ${apps.length} 次`
}

const charMap = computed(() => new Map(props.characters.map(c => [c.id, c])))
const pickerList = computed(() =>
  pickerKind.value === 'char' ? props.libraryAssets.characters : props.libraryAssets.scenes,
)

const unboundCharacters = computed(() => {
  const bound = new Set((props.segment?.bindings || []).map((b: any) => b.characterId))
  return props.characters.filter(c => !bound.has(c.id))
})

function charName(id: number): string {
  return charMap.value.get(id)?.name || `角色#${id}`
}

async function patchChar(cid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchCharacter(props.projectId, cid, payload)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '保存角色失败')
  }
}

async function patchScene(sid: number, payload: Record<string, any>) {
  try {
    await replaceAPI.patchScene(props.projectId, sid, payload)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '保存场景失败')
  }
}

async function onMergeChar(sourceId: number, ev: Event) {
  const targetId = Number((ev.target as HTMLSelectElement).value)
  if (!targetId) return
  try {
    await replaceAPI.mergeCharacters(props.projectId, sourceId, targetId)
    toast.success('已合并为同一角色')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '合并失败')
  }
}

async function onUploadTarget(kind: 'char' | 'scene', id: number, ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0]
  if (!file) return
  try {
    const up = await replaceAPI.uploadImage(file)
    if (kind === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, id, { mode: 'upload', image_path: up.path })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, id, { mode: 'upload', image_path: up.path })
    }
    toast.success('目标参考图已上传')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  }
}

async function onGenerateTarget(kind: 'char' | 'scene', entity: any) {
  const desc = String(entity.target_description || '').trim()
  if (!desc) {
    toast.warning('请先填写目标描述后再生成定妆图')
    return
  }
  try {
    if (kind === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, entity.id, { mode: 'generate', prompt: desc })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, entity.id, { mode: 'generate', prompt: desc })
    }
    toast.success('已提交 AI 定妆图生成任务')
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '提交生图失败')
  }
}

function openLibraryPicker(kind: 'char' | 'scene', targetId: number) {
  pickerKind.value = kind
  pickerTargetId.value = targetId
  pickerOpen.value = true
}

async function selectLibraryItem(item: any) {
  try {
    if (pickerKind.value === 'char') {
      await replaceAPI.setCharacterTarget(props.projectId, pickerTargetId.value, {
        mode: 'library',
        library_character_id: item.id,
      })
    } else {
      await replaceAPI.setSceneTarget(props.projectId, pickerTargetId.value, {
        mode: 'library',
        library_scene_id: item.id,
      })
    }
    pickerOpen.value = false
    toast.success(`已从工作台导入「${item.name}」`)
    emit('refresh')
  } catch (err: any) {
    toast.error(err?.message || '导入失败')
  }
}

function updateBinding(idx: number, patch: Record<string, any>) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).map((b: any, i: number) => (i === idx ? { ...b, ...patch } : b))
  emit('patchSegment', props.segment.id, { bindings: next })
}

function removeBinding(idx: number) {
  if (!props.segment) return
  const next = (props.segment.bindings || []).filter((_: any, i: number) => i !== idx)
  emit('patchSegment', props.segment.id, { bindings: next })
}

function addBinding() {
  if (!props.segment || !addBindCharId.value) return
  const ch = charMap.value.get(Number(addBindCharId.value))
  if (!ch) return
  const next = [
    ...(props.segment.bindings || []),
    {
      characterId: ch.id,
      orientation: ch.default_orientation || 'front',
      screenPosition: '居中',
      originalAppearance: ch.original_appearance || '',
    },
  ]
  addBindCharId.value = ''
  emit('patchSegment', props.segment.id, { bindings: next })
}
</script>

<style scoped>
.cast-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sub-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 3px;
}
.sub-tab {
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  padding: 5px 6px;
  border-radius: 6px;
  cursor: pointer;
}
.sub-tab.on {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}
.tab-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.section-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.hint-text {
  font-size: 11.5px;
  color: var(--text-3);
}
.empty-tip {
  padding: 18px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-3);
  border: 1px dashed var(--border);
  border-radius: 8px;
}
.entity-card {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.entity-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.avatar-btn {
  position: relative;
  padding: 0;
  border: none;
  background: transparent;
  cursor: zoom-in;
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  display: block;
}
.avatar {
  width: 48px;
  height: 48px;
  border-radius: 8px;
  object-fit: cover;
  flex-shrink: 0;
  background: var(--bg-2);
  display: block;
}
.zoom-badge {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.68);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transition: opacity 0.14s ease;
  pointer-events: none;
}
.avatar-btn:hover .zoom-badge,
.target-preview.zoomable:hover .zoom-badge {
  opacity: 1;
}
.app-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
}
.app-link:hover {
  text-decoration: underline;
}
.avatar.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  color: var(--text-2);
}
.entity-meta {
  flex: 1;
  min-width: 0;
}
.inline-name {
  width: 100%;
  border: none;
  background: transparent;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-1);
  padding: 0;
}
.entity-sub {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-3);
  margin-top: 2px;
}
.switch-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  color: var(--text-2);
}
.icon-del {
  border: none;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  padding: 4px;
}
.icon-del:hover { color: #ef4444; }
.field-input, .field-textarea, .mini-select {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 12px;
}
.merge-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-3);
}
.target-box {
  display: flex;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--border);
}
.target-preview {
  position: relative;
  width: 72px;
  height: 92px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--bg-2);
  flex-shrink: 0;
}
.target-preview.zoomable {
  cursor: zoom-in;
}
.target-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.target-empty {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 10.5px;
  color: var(--text-3);
  padding: 4px;
}
.target-controls {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.target-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.mini-btn {
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--text-1);
  font-size: 11px;
  padding: 3px 7px;
  border-radius: 5px;
  cursor: pointer;
}
.mini-btn:hover { border-color: var(--accent); }
.sub-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.block-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}
.block-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-1);
}
.char-swap-select {
  font-weight: 600;
  flex: 1;
}
.time-chip {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.binding-card {
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.binding-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12.5px;
}
.add-bind-row {
  display: flex;
  gap: 6px;
}
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 80;
}
.modal-box {
  width: 560px;
  max-width: 94vw;
  max-height: 80vh;
  overflow-y: auto;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px;
}
.modal-box h3 {
  margin: 0 0 12px;
  font-size: 15px;
}
.lib-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
  gap: 10px;
}
.lib-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  cursor: pointer;
  background: var(--bg-1);
}
.lib-card:hover { border-color: var(--accent); }
.lib-img-wrap {
  position: relative;
}
.lib-img {
  width: 100%;
  aspect-ratio: 3 / 4;
  object-fit: cover;
  display: block;
}
.lib-zoom-btn {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  border: none;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: zoom-in;
  opacity: 0.82;
}
.lib-zoom-btn:hover {
  opacity: 1;
  background: rgba(79, 70, 229, 0.9);
}
.lib-name {
  padding: 4px 6px 0;
  font-size: 12px;
  font-weight: 600;
}
.lib-drama {
  padding: 0 6px 6px;
  font-size: 10.5px;
  color: var(--text-3);
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
</style>
