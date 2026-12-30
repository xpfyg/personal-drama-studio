<template>
  <section class="card svc-group ark-asset-card">
    <div class="svc-group-head">
      <div class="svc-group-heading">
        <span class="svc-group-title">{{ isZh ? '火山方舟私域素材库（Volcengine Ark Assets）' : 'Volcengine Ark Private Asset Library' }}</span>
        <div class="svc-group-sub">
          {{ isZh
            ? '对接字节火山方舟私域虚拟人像/素材库，支持将「人物资产库」角色上传至字节、同步审核状态（仅 Active 状态可用于 Seedance asset:// 推理）并按需删除云端资产释放额度。'
            : 'Sync Cast Asset Library characters to Volcengine Ark Private Asset Library (asset:// URIs are enabled strictly once status reaches Active; delete remote assets anytime to free quota).' }}
        </div>
      </div>
      <label class="config-switch ml-auto">
        <input type="checkbox" class="sr-only" :checked="form.enabled" @change="form.enabled = !form.enabled" />
        <span class="switch" :class="{ on: form.enabled }"></span>
      </label>
    </div>

    <div class="ark-body">
      <div class="ark-grid">
        <label class="ark-field">
          <span>AccessKey ID <b class="req">*</b></span>
          <input v-model.trim="form.access_key_id" class="input mono" placeholder="AKLT..." />
        </label>
        <label class="ark-field">
          <span>Secret Access Key <b class="req">*</b></span>
          <input
            v-model.trim="form.secret_access_key"
            type="password"
            class="input mono"
            :placeholder="secretMasked ? `${secretMasked} (${isZh ? '留空保持不变' : 'Keep existing'})` : 'Volcengine SK'"
          />
        </label>
        <label class="ark-field">
          <span>Region</span>
          <input v-model.trim="form.region" class="input mono" placeholder="cn-beijing" />
        </label>
        <label class="ark-field">
          <span>ProjectName</span>
          <input v-model.trim="form.project_name" class="input mono" placeholder="default" />
        </label>
        <label class="ark-field">
          <span>{{ isZh ? '默认素材组（GroupId）' : 'Default Asset Group' }}</span>
          <div class="ark-group-row">
            <select v-if="groups.length" v-model="form.default_group_id" class="input mono" @change="onSelectGroup">
              <option value="">{{ isZh ? '自动选择/创建默认 AIGC 组' : 'Auto select / create AIGC group' }}</option>
              <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }} ({{ g.id }})</option>
            </select>
            <input v-else v-model.trim="form.default_group_id" class="input mono" :placeholder="isZh ? '留空则在首次上传时自动创建 AIGC 组' : 'Auto-created on first upload'" />
            <button type="button" class="btn btn-sm" :disabled="loadingGroups || (!form.access_key_id && !secretMasked)" @click="refreshGroups">
              <Loader2 v-if="loadingGroups" :size="12" class="animate-spin" />
              {{ isZh ? '拉取分组' : 'Groups' }}
            </button>
          </div>
        </label>
        <label class="ark-field">
          <span>{{ isZh ? '账号额度上限提示（可选，0=不限显示）' : 'Account Quota Cap Hint (0 = auto)' }}</span>
          <input v-model.number="form.quota_limit" type="number" min="0" step="1" class="input mono" placeholder="0" />
        </label>
      </div>

      <div class="ark-switch-row">
        <label class="ark-inline-check">
          <input v-model="form.use_for_seedance" type="checkbox" />
          <span>{{ isZh ? 'Seedance 通道（火山直连与同账号中转）自动替换本地角色图为已就绪（Active）字节 asset:// 引用（非 Active 自动回退原图）' : 'Auto-use Active asset:// URIs for Seedance models (direct & same-account relay; safely falls back if not Active)' }}</span>
        </label>
      </div>

      <div v-if="summary && (summary.total > 0 || form.quota_limit > 0)" class="ark-summary-strip">
        <span class="ark-pill">云端占用：<strong>{{ summary.total }}</strong><template v-if="form.quota_limit > 0"> / {{ form.quota_limit }}</template></span>
        <span class="ark-pill is-ok">Active 可用：<strong>{{ summary.active }}</strong></span>
        <span class="ark-pill is-warn" v-if="summary.processing > 0">审核中：<strong>{{ summary.processing }}</strong></span>
        <span class="ark-pill is-err" v-if="summary.failed > 0">失败：<strong>{{ summary.failed }}</strong></span>
        <span class="ark-pill">已关联本地角色：<strong>{{ summary.bound }}</strong></span>
        <NuxtLink to="/assets" class="ark-manage-link ml-auto">
          {{ isZh ? '前往「人物资产库」上传与管理 →' : 'Manage in Cast Assets →' }}
        </NuxtLink>
      </div>

      <div v-if="probeResult" class="ark-probe" :class="probeResult.ok ? 'is-ok' : 'is-err'">
        <span>{{ probeResult.message }}</span>
      </div>

      <div class="ark-foot">
        <span class="ark-hint">
          {{ isZh ? '提示：火山方舟 CreateAsset 仅支持公网 URL，请同时保持上方「云存储临时中转（S3/R2/OSS/COS）」或 PUBLIC_BASE_URL 可用。' : 'Note: CreateAsset requires public URLs; keep Cloud Media Relay or PUBLIC_BASE_URL active.' }}
        </span>
        <div class="ark-actions">
          <button type="button" class="btn btn-sm" :disabled="testing || saving" @click="testConnection">
            <Loader2 v-if="testing" :size="12" class="animate-spin" />
            {{ isZh ? '测试连通性' : 'Test' }}
          </button>
          <button type="button" class="btn btn-sm" :disabled="syncing || saving || !secretMasked" @click="syncAll">
            <Loader2 v-if="syncing" :size="12" class="animate-spin" />
            {{ isZh ? '同步云端状态' : 'Sync' }}
          </button>
          <button type="button" class="btn btn-primary btn-sm" :disabled="saving" @click="saveConfig">
            <Loader2 v-if="saving" :size="12" class="animate-spin" />
            {{ isZh ? '保存字节配置' : 'Save' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Loader2 } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import { useI18n } from 'vue-i18n'
import { castAssetsAPI, type ArkAssetGroupItem, type ArkQuotaSummary } from '~/composables/useCastAssetsApi'
import { toastError } from '~/composables/useToast'

const { locale } = useI18n()
const isZh = computed(() => String(locale.value || 'zh').startsWith('zh'))

const saving = ref(false)
const testing = ref(false)
const syncing = ref(false)
const loadingGroups = ref(false)
const secretMasked = ref('')
const groups = ref<ArkAssetGroupItem[]>([])
const summary = ref<ArkQuotaSummary | null>(null)
const probeResult = ref<{ ok: boolean; message: string } | null>(null)

const form = reactive({
  enabled: false,
  access_key_id: '',
  secret_access_key: '',
  region: 'cn-beijing',
  project_name: 'default',
  group_type: 'AIGC',
  default_group_id: '',
  default_group_name: '',
  quota_limit: 0,
  use_for_seedance: true,
})

function onSelectGroup() {
  const found = groups.value.find(g => g.id === form.default_group_id)
  form.default_group_name = found?.name || ''
}

async function loadConfig() {
  try {
    const data = await castAssetsAPI.arkGetConfig()
    if (!data) return
    form.enabled = Boolean(data.enabled)
    form.access_key_id = data.access_key_id || ''
    form.secret_access_key = ''
    form.region = data.region || 'cn-beijing'
    form.project_name = data.project_name || 'default'
    form.group_type = data.group_type || 'AIGC'
    form.default_group_id = data.default_group_id || ''
    form.default_group_name = data.default_group_name || ''
    form.quota_limit = Number(data.quota_limit || 0)
    form.use_for_seedance = data.use_for_seedance !== false
    secretMasked.value = data.secret_key_masked || ''
    summary.value = data.summary || null
  } catch {}
}

async function refreshGroups() {
  loadingGroups.value = true
  try {
    const res = await castAssetsAPI.arkListGroups()
    groups.value = res.groups || []
    toast.success(isZh.value ? `已拉取 ${groups.value.length} 个素材组` : `Loaded ${groups.value.length} groups`)
  } catch (err) {
    toastError(err)
  } finally {
    loadingGroups.value = false
  }
}

async function testConnection() {
  testing.value = true
  probeResult.value = null
  try {
    const res = await castAssetsAPI.arkTestConnection({ ...form })
    probeResult.value = { ok: res.ok, message: res.message }
    if (res.groups?.length) groups.value = res.groups
    if (res.ok) toast.success(res.message)
    else toast.warning(res.message)
  } catch (err) {
    toastError(err)
  } finally {
    testing.value = false
  }
}

async function syncAll() {
  syncing.value = true
  try {
    const res = await castAssetsAPI.arkSyncAll()
    summary.value = res.summary
    groups.value = res.groups || groups.value
    toast.success(isZh.value
      ? `同步完成：云端共 ${res.summary.total} 个资产（Active ${res.summary.active} / 审核中 ${res.summary.processing} / 失败 ${res.summary.failed}）`
      : `Synced ${res.summary.total} assets (${res.summary.active} Active)`)
  } catch (err) {
    toastError(err)
  } finally {
    syncing.value = false
  }
}

async function saveConfig() {
  saving.value = true
  try {
    const saved = await castAssetsAPI.arkSaveConfig({ ...form })
    form.secret_access_key = ''
    secretMasked.value = saved?.secret_key_masked || secretMasked.value
    toast.success(isZh.value ? '火山方舟私域素材库配置已保存' : 'Volcengine Ark Asset config saved')
  } catch (err) {
    toastError(err)
  } finally {
    saving.value = false
  }
}

onMounted(loadConfig)
</script>

<style scoped>
.ark-asset-card {
  margin-top: 18px;
  overflow: hidden;
  border-radius: 24px;
}
.svc-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 22px;
  border-bottom: 1px solid var(--border-subtle);
}
.svc-group-heading {
  flex: 1;
  min-width: 0;
}
.svc-group-title {
  display: block;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--text-0);
  line-height: 1.4;
}
.svc-group-sub {
  font-size: 12px;
  color: var(--text-2);
  margin-top: 3px;
  line-height: 1.5;
}
.config-switch {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  cursor: pointer;
}
.ml-auto {
  margin-left: auto;
}
.ark-body {
  padding: 16px 22px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ark-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}
.ark-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-1);
}
.ark-group-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.ark-group-row .input {
  flex: 1;
  min-width: 0;
}
.req {
  color: var(--error);
}
.ark-switch-row {
  display: flex;
  align-items: center;
}
.ark-inline-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-1);
  cursor: pointer;
}
.ark-summary-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border-subtle);
  font-size: 12px;
}
.ark-pill {
  color: var(--text-1);
}
.ark-pill.is-ok strong { color: var(--success); }
.ark-pill.is-warn strong { color: #d97706; }
.ark-pill.is-err strong { color: var(--error); }
.ark-manage-link {
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
  font-size: 12px;
}
.ark-manage-link:hover {
  text-decoration: underline;
}
.ark-probe {
  padding: 8px 12px;
  border-radius: var(--radius);
  font-size: 12px;
  border: 1px solid var(--border);
}
.ark-probe.is-ok {
  color: var(--success);
  background: var(--success-bg);
}
.ark-probe.is-err {
  color: var(--error);
  background: var(--error-bg);
}
.ark-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
.ark-hint {
  font-size: 11.5px;
  color: var(--text-3);
}
.ark-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
@media (max-width: 720px) {
  .ark-grid {
    grid-template-columns: 1fr;
  }
}
</style>
