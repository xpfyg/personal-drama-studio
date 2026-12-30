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
          <button class="btn btn-secondary" @click="openArkManagerModal">
            <Cloud :size="15" />
            字节素材库
            <span v-if="arkSummary.total > 0" class="ark-hero-count">
              {{ arkSummary.active }}/{{ arkSummary.total }}
            </span>
          </button>
          <button
            v-if="arkConfig?.configured"
            class="btn btn-secondary"
            :disabled="arkSyncingAll"
            @click="handleArkSyncAll"
          >
            <RefreshCw :size="15" :class="{ 'animate-spin': arkSyncingAll }" />
            {{ arkSyncingAll ? '同步状态中…' : '同步字节状态' }}
          </button>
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
          <div class="kpi-card kpi-card-clickable" @click="openArkManagerModal">
            <span class="kpi-label">字节 Active 资产</span>
            <strong class="kpi-val ark-val">
              {{ arkSummary.active }}
              <span v-if="arkSummary.total > 0" class="kpi-val-sub">/ {{ arkConfig?.quota_limit ? arkConfig.quota_limit : arkSummary.total }}</span>
            </strong>
            <span class="kpi-sub">
              <template v-if="arkSummary.processing > 0">审核中 {{ arkSummary.processing }} · </template>
              <template v-if="arkSummary.failed > 0">失败 {{ arkSummary.failed }} · </template>
              {{ arkConfig?.configured ? '点击管理额度与关联' : '点击配置火山方舟' }}
            </span>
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

        <button
          type="button"
          class="toggle-btn"
          :class="{ active: onlyArkActive }"
          @click="onlyArkActive = !onlyArkActive"
        >
          <Cloud :size="14" />
          字节 Active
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
            <span
              v-if="ch.ark_asset"
              class="ark-card-badge"
              :class="`is-${ch.ark_asset.status.toLowerCase()}`"
              :title="arkStatusTooltip(ch.ark_asset)"
            >
              <Cloud :size="10" />
              {{ arkStatusShortLabel(ch.ark_asset.status) }}
            </span>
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

          <!-- 火山方舟私域素材库（字节上传、状态同步、关联与删云释放额度） -->
          <div class="ark-detail-box">
            <div class="ark-detail-head">
              <div class="ark-detail-title">
                <Cloud :size="14" />
                <span>火山方舟私域素材库（Seedance asset://）</span>
              </div>
              <span
                v-if="activeAsset.ark_asset"
                class="ark-status-pill"
                :class="`is-${activeAsset.ark_asset.status.toLowerCase()}`"
              >
                {{ arkStatusLabel(activeAsset.ark_asset.status) }}
              </span>
              <span v-else class="ark-status-pill is-none">未上传</span>
            </div>

            <template v-if="activeAsset.ark_asset">
              <div class="ark-meta-lines">
                <div class="ark-meta-row">
                  <span class="ark-meta-k">字节资产 ID：</span>
                  <code class="ark-code">{{ activeAsset.ark_asset.ark_asset_id }}</code>
                  <button
                    v-if="activeAsset.ark_asset.is_usable && activeAsset.ark_asset.asset_uri"
                    type="button"
                    class="ark-copy-btn"
                    title="复制 asset:// 引用地址"
                    @click="copyText(activeAsset.ark_asset.asset_uri)"
                  >
                    <Copy :size="11" />
                    复制 asset://
                  </button>
                </div>
                <div class="ark-meta-row" v-if="activeAsset.ark_asset.ark_group_id">
                  <span class="ark-meta-k">所属素材组：</span>
                  <span>{{ activeAsset.ark_asset.ark_group_name || activeAsset.ark_asset.ark_group_id }}</span>
                  <span class="ark-meta-sep">·</span>
                  <span>同步于 {{ formatShortTime(activeAsset.ark_asset.last_synced_at) }}</span>
                </div>
                <div v-if="activeAsset.ark_asset.status === 'Processing'" class="ark-notice is-warn">
                  字节云端审核/预处理中，状态变为 <strong>Active</strong> 后才可用于视频生成（后台每 5 秒自动同步）。
                </div>
                <div v-else-if="activeAsset.ark_asset.status === 'Active'" class="ark-notice is-ok">
                  素材已就绪（Active），Seedance 官方通道将自动通过 <code>{{ activeAsset.ark_asset.asset_uri }}</code> 引用该角色。
                </div>
                <div v-else-if="activeAsset.ark_asset.status === 'Failed'" class="ark-notice is-err">
                  审核失败{{ activeAsset.ark_asset.error_code ? ` [${activeAsset.ark_asset.error_code}]` : '' }}：{{ activeAsset.ark_asset.error_message || '请检查图片格式或更换定妆照后重新上传' }}
                </div>
              </div>

              <div class="ark-detail-actions">
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  :disabled="arkBusyId === activeAsset.id"
                  @click="handleArkSyncSingle(activeAsset)"
                >
                  <RefreshCw :size="12" :class="{ 'animate-spin': arkBusyId === activeAsset.id }" />
                  同步状态
                </button>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  :disabled="arkBusyId === activeAsset.id"
                  @click="handleArkUploadForCharacter(activeAsset, true)"
                >
                  <UploadCloud :size="12" />
                  重新上传（删旧释额）
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  :disabled="arkBusyId === activeAsset.id"
                  @click="handleArkUnbindCharacter(activeAsset)"
                >
                  <Unlink :size="12" />
                  取消关联
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm ark-danger-btn"
                  :disabled="arkBusyId === activeAsset.id"
                  @click="handleArkDeleteForCharacter(activeAsset)"
                >
                  <Trash2 :size="12" />
                  删除字节资产（释放额度）
                </button>
              </div>
            </template>

            <template v-else>
              <p class="ark-empty-tip">
                将当前角色定妆照上传至火山方舟私域素材库，审核变为 <strong>Active</strong> 后即可在 Seedance 中稳定引用；也可直接关联云端已有字节资产。
              </p>
              <div class="ark-detail-actions">
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  :disabled="arkBusyId === activeAsset.id"
                  @click="handleArkUploadForCharacter(activeAsset, false)"
                >
                  <UploadCloud :size="12" />
                  {{ arkBusyId === activeAsset.id ? '上传中…' : '上传到字节素材库' }}
                </button>
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  @click="openArkManagerModalForBind(activeAsset)"
                >
                  <Link2 :size="12" />
                  关联已有字节资产
                </button>
                <NuxtLink v-if="!arkConfig?.configured" to="/settings" class="btn btn-ghost btn-sm">
                  去设置页配置密钥 →
                </NuxtLink>
              </div>
            </template>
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

    <!-- 火山方舟私域素材库管理弹窗（查看云端额度占用、同步状态、关联本地人物、删除释额/重传） -->
    <div v-if="showArkModal" class="modal-mask" @click.self="closeArkModal">
      <div class="ark-modal">
        <div class="detail-head">
          <div>
            <h3>火山方舟私域素材库 · 云端资产与人物关联</h3>
            <span class="detail-sub">
              素材状态必须变为 <strong>Active</strong> 后才可用于 Seedance 推理；有额度上限时可删除暂不用的云端资产释放额度，本地人物资产保留不变，随时可重新上传。
            </span>
          </div>
          <div class="detail-head-btns">
            <NuxtLink to="/settings" class="btn btn-ghost btn-sm" @click="closeArkModal">配置密钥</NuxtLink>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              :disabled="arkSyncingAll || !arkConfig?.configured"
              @click="handleArkSyncAll"
            >
              <RefreshCw :size="13" :class="{ 'animate-spin': arkSyncingAll }" />
              {{ arkSyncingAll ? '同步中…' : '全量同步字节状态' }}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click="closeArkModal">关闭</button>
          </div>
        </div>

        <div v-if="!arkConfig?.configured" class="ark-unconfigured-banner">
          <span>尚未启用或配置火山引擎 AccessKey ID / Secret Access Key。请先前往</span>
          <NuxtLink to="/settings" class="ark-link" @click="closeArkModal">「设置 → 存储位置 → 火山方舟私域素材库」</NuxtLink>
          <span>完成配置并测试连通性。</span>
        </div>

        <!-- 额度与状态概览 -->
        <div class="ark-stats-grid">
          <div class="ark-stat-item">
            <span class="ark-stat-label">云端资产占用</span>
            <strong class="ark-stat-val">
              {{ arkSummary.total }}
              <small v-if="arkConfig?.quota_limit">/ {{ arkConfig.quota_limit }}</small>
            </strong>
          </div>
          <div class="ark-stat-item is-ok">
            <span class="ark-stat-label">Active（可用）</span>
            <strong class="ark-stat-val">{{ arkSummary.active }}</strong>
          </div>
          <div class="ark-stat-item is-warn">
            <span class="ark-stat-label">Processing（审核中）</span>
            <strong class="ark-stat-val">{{ arkSummary.processing }}</strong>
          </div>
          <div class="ark-stat-item is-err">
            <span class="ark-stat-label">Failed（失败）</span>
            <strong class="ark-stat-val">{{ arkSummary.failed }}</strong>
          </div>
          <div class="ark-stat-item">
            <span class="ark-stat-label">已关联本地人物</span>
            <strong class="ark-stat-val">{{ arkSummary.bound }}</strong>
          </div>
        </div>

        <div v-if="arkBindTargetCharacter" class="ark-bind-banner">
          <span>
            正在为本地角色 <strong>「{{ arkBindTargetCharacter.name }}」</strong> 选择要关联的字节云端资产：
            点击任意行右侧「关联到此角色」即可绑定，或直接
          </span>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            :disabled="arkBusyId === arkBindTargetCharacter.id"
            @click="handleArkUploadForCharacter(arkBindTargetCharacter, false)"
          >
            <UploadCloud :size="12" />
            直接上传「{{ arkBindTargetCharacter.name }}」
          </button>
          <button type="button" class="btn btn-ghost btn-sm" @click="arkBindTargetCharacter = null">取消指定</button>
        </div>

        <!-- 素材组与快速上传工具栏 -->
        <div v-if="arkConfig?.configured" class="ark-toolbar">
          <div class="ark-toolbar-group">
            <span class="ark-tb-label">上传素材组：</span>
            <select v-model="selectedArkGroupId" class="filter-select">
              <option value="">默认素材组{{ arkConfig?.default_group_name ? ` (${arkConfig.default_group_name})` : '（自动）' }}</option>
              <option v-for="g in arkGroups" :key="g.id" :value="g.id">{{ g.name }} ({{ g.id }})</option>
            </select>
            <button type="button" class="btn btn-secondary btn-sm" :disabled="arkCreatingGroup" @click="handleCreateArkGroup">
              <Plus :size="12" />
              新建 AIGC 组
            </button>
          </div>
          <div class="ark-toolbar-group">
            <select v-model="quickUploadCastId" class="filter-select">
              <option :value="0">选择本地未上传角色快速入库…</option>
              <option v-for="ch in unuploadedCharacters" :key="ch.id" :value="ch.id">
                [{{ ch.role }}] {{ ch.name }}{{ ch.en_name ? ` (${ch.en_name})` : '' }}
              </option>
            </select>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              :disabled="!quickUploadCastId || arkQuickUploading"
              @click="handleQuickUploadSelected"
            >
              <UploadCloud :size="12" />
              {{ arkQuickUploading ? '上传中…' : '上传到字节' }}
            </button>
          </div>
        </div>

        <!-- 云端资产列表 -->
        <div class="ark-list-wrap">
          <div v-if="arkLoadingList" class="ark-empty-list">加载字节素材列表中…</div>
          <div v-else-if="!arkRemoteAssets.length" class="ark-empty-list">
            暂无已同步的字节云端资产。你可以点击右上角「全量同步字节状态」拉取已有资产，或在上方选择本地角色上传到字节。
          </div>
          <table v-else class="ark-table">
            <thead>
              <tr>
                <th>预览 / 资产信息</th>
                <th>状态（仅 Active 可用）</th>
                <th>关联本地人物资产</th>
                <th style="text-align: right">操作（同步 / 重传 / 释额）</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in arkRemoteAssets" :key="item.ark_asset_id">
                <td>
                  <div class="ark-cell-main">
                    <img
                      v-if="item.cast_asset?.image_url || item.remote_url"
                      :src="item.cast_asset?.image_url || item.remote_url"
                      class="ark-thumb"
                      alt=""
                    />
                    <div v-else class="ark-thumb ark-thumb-placeholder"><Cloud :size="16" /></div>
                    <div class="ark-cell-info">
                      <div class="ark-cell-name">{{ item.name || item.ark_asset_id }}</div>
                      <div class="ark-cell-id">
                        <code>{{ item.ark_asset_id }}</code>
                        <button
                          v-if="item.is_usable && item.asset_uri"
                          type="button"
                          class="ark-copy-btn"
                          title="复制 asset:// URI"
                          @click="copyText(item.asset_uri)"
                        >
                          <Copy :size="10" />
                          asset://
                        </button>
                      </div>
                      <div class="ark-cell-sub">
                        {{ item.ark_group_name || item.ark_group_id || '默认组' }} · {{ item.asset_type }} · 同步 {{ formatShortTime(item.last_synced_at) }}
                      </div>
                    </div>
                  </div>
                </td>
                <td>
                  <span class="ark-status-pill" :class="`is-${item.status.toLowerCase()}`">
                    {{ arkStatusLabel(item.status) }}
                  </span>
                  <div v-if="item.status === 'Failed' && (item.error_code || item.error_message)" class="ark-row-err">
                    {{ item.error_code ? `[${item.error_code}] ` : '' }}{{ item.error_message }}
                  </div>
                </td>
                <td>
                  <div class="ark-bind-cell">
                    <select
                      class="filter-select ark-bind-select"
                      :value="item.cast_asset_id ?? 0"
                      :disabled="arkRowBusyId === item.ark_asset_id"
                      @change="onChangeRowBind(item, $event)"
                    >
                      <option :value="0">未关联本地人物</option>
                      <option v-for="ch in characters" :key="ch.id" :value="ch.id">
                        [{{ ch.role }}] {{ ch.name }}{{ ch.en_name ? ` (${ch.en_name})` : '' }}
                      </option>
                    </select>
                    <button
                      v-if="arkBindTargetCharacter && item.cast_asset_id !== arkBindTargetCharacter.id"
                      type="button"
                      class="btn btn-primary btn-sm"
                      :disabled="arkRowBusyId === item.ark_asset_id"
                      @click="bindRemoteRowToCharacter(item.ark_asset_id, arkBindTargetCharacter.id)"
                    >
                      关联到此角色
                    </button>
                  </div>
                </td>
                <td class="ark-row-actions">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :disabled="arkRowBusyId === item.ark_asset_id"
                    title="调用 GetAsset 立即刷新状态"
                    @click="handleSyncRemoteRow(item)"
                  >
                    <RefreshCw :size="12" :class="{ 'animate-spin': arkRowBusyId === item.ark_asset_id }" />
                    刷新
                  </button>
                  <button
                    v-if="item.cast_asset_id"
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :disabled="arkRowBusyId === item.ark_asset_id"
                    title="删除字节旧资产并重新上传当前本地角色图"
                    @click="handleReuploadRemoteRow(item)"
                  >
                    <UploadCloud :size="12" />
                    重传
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm ark-danger-btn"
                    :disabled="arkRowBusyId === item.ark_asset_id"
                    title="删除火山方舟云端资产以释放额度（保留本地角色）"
                    @click="handleDeleteRemoteRow(item)"
                  >
                    <Trash2 :size="12" />
                    删云释额
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  Check, Cloud, Columns2, Copy, Download, FolderSync, Link2, Plus, RefreshCw, Search, Star, Trash2, Unlink, UploadCloud, Users, Volume2,
} from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import {
  castAssetsAPI,
  type ArkAssetBinding,
  type ArkAssetConfig,
  type ArkAssetGroupItem,
  type ArkAssetStatus,
  type ArkQuotaSummary,
  type CastAssetItem,
  type CastLineupItem,
} from '~/composables/useCastAssetsApi'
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
const onlyArkActive = ref(false)
const searchQuery = ref('')
const cardView = ref<'headshot' | 'sheet'>('headshot')
const compareIds = ref<Set<number>>(new Set())

// 火山方舟私域素材库状态
const arkConfig = ref<ArkAssetConfig | null>(null)
const arkSummary = ref<ArkQuotaSummary>({
  total: 0, active: 0, processing: 0, failed: 0, deleted: 0, bound: 0, unbound: 0, quota_limit: 0,
})
const showArkModal = ref(false)
const arkLoadingList = ref(false)
const arkSyncingAll = ref(false)
const arkRemoteAssets = ref<ArkAssetBinding[]>([])
const arkGroups = ref<ArkAssetGroupItem[]>([])
const selectedArkGroupId = ref('')
const arkCreatingGroup = ref(false)
const arkBusyId = ref<number | null>(null)
const arkRowBusyId = ref<string | null>(null)
const arkBindTargetCharacter = ref<CastAssetItem | null>(null)
const quickUploadCastId = ref<number>(0)
const arkQuickUploading = ref(false)
let arkPollTimer: ReturnType<typeof setInterval> | null = null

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
useDismissibleLayer({
  open: showArkModal,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!arkSyncingAll.value && !arkQuickUploading.value) closeArkModal() },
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
    if (onlyArkActive.value && !ch.ark_asset?.is_usable) return false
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

const unuploadedCharacters = computed(() =>
  characters.value.filter(c => !c.ark_asset || c.ark_asset.status === 'Failed' || c.ark_asset.status === 'Deleted'),
)

function arkStatusShortLabel(status: ArkAssetStatus): string {
  if (status === 'Active') return '字节 Active'
  if (status === 'Processing') return '审核中…'
  if (status === 'Failed') return '审核失败'
  return '已删'
}

function arkStatusLabel(status: ArkAssetStatus): string {
  if (status === 'Active') return 'Active · 已就绪可用'
  if (status === 'Processing') return 'Processing · 审核中'
  if (status === 'Failed') return 'Failed · 审核失败'
  return 'Deleted · 已删除'
}

function arkStatusTooltip(binding: ArkAssetBinding): string {
  if (binding.status === 'Active') return `火山方舟已就绪：${binding.asset_uri || binding.ark_asset_id}`
  if (binding.status === 'Processing') return `火山方舟审核中（${binding.ark_asset_id}），变为 Active 后方可使用`
  if (binding.status === 'Failed') return `火山方舟审核失败：${binding.error_message || binding.error_code || '未知错误'}`
  return '火山方舟云端已删除'
}

function formatShortTime(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`已复制：${text}`)
  } catch {
    toast.info(text)
  }
}

function applyCharacterUpdate(updated: CastAssetItem | null | undefined) {
  if (!updated) return
  const idx = characters.value.findIndex(c => c.id === updated.id)
  if (idx >= 0) characters.value[idx] = updated
  if (activeAsset.value?.id === updated.id) activeAsset.value = updated
}

function ensureArkAutoPolling() {
  const hasProcessing = arkSummary.value.processing > 0
    || characters.value.some(c => c.ark_asset?.status === 'Processing')
    || arkRemoteAssets.value.some(a => a.status === 'Processing')

  if (hasProcessing && !arkPollTimer) {
    arkPollTimer = setInterval(() => {
      void pollArkProcessingStates()
    }, 5000)
  } else if (!hasProcessing && arkPollTimer) {
    clearInterval(arkPollTimer)
    arkPollTimer = null
  }
}

async function pollArkProcessingStates() {
  try {
    const prevProcessing = arkSummary.value.processing
    const res = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = res.items || []
    arkSummary.value = res.summary
    arkConfig.value = res.config
    if (res.summary.processing !== prevProcessing || res.items.some(a => a.status === 'Active' || a.status === 'Failed')) {
      const refreshed = await castAssetsAPI.list()
      characters.value = refreshed.characters || characters.value
      if (activeAsset.value) {
        activeAsset.value = characters.value.find(c => c.id === activeAsset.value?.id) || activeAsset.value
      }
      if (prevProcessing > 0 && res.summary.processing < prevProcessing) {
        toast.success('字节素材状态已更新，请查看最新审核结果')
      }
    }
    ensureArkAutoPolling()
  } catch {}
}

async function loadAssets() {
  loading.value = true
  try {
    const res = await castAssetsAPI.list()
    characters.value = res.characters || []
    lineups.value = res.lineups || []
    if (res.ark_config) arkConfig.value = res.ark_config
    if (res.ark_summary) arkSummary.value = res.ark_summary
    if (activeAsset.value) {
      activeAsset.value = characters.value.find(c => c.id === activeAsset.value?.id) || null
    }
    if (res.default_source_dir) {
      defaultSourceDir.value = res.default_source_dir
      syncDirPath.value = res.default_source_dir
    }
    ensureArkAutoPolling()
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
  onlyArkActive.value = false
  searchQuery.value = ''
}

function closeArkModal() {
  showArkModal.value = false
  arkBindTargetCharacter.value = null
}

async function openArkManagerModal() {
  showArkModal.value = true
  arkLoadingList.value = true
  try {
    const res = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = res.items || []
    arkSummary.value = res.summary
    arkConfig.value = res.config
    if (res.config?.configured) {
      const grpRes = await castAssetsAPI.arkListGroups().catch(() => null)
      if (grpRes?.groups) arkGroups.value = grpRes.groups
    }
    ensureArkAutoPolling()
  } catch (err: any) {
    toast.error(err?.message || '加载字节云端资产列表失败')
  } finally {
    arkLoadingList.value = false
  }
}

function openArkManagerModalForBind(ch: CastAssetItem) {
  arkBindTargetCharacter.value = ch
  void openArkManagerModal()
}

async function handleArkSyncAll() {
  arkSyncingAll.value = true
  try {
    const res = await castAssetsAPI.arkSyncAll()
    arkRemoteAssets.value = res.items || []
    arkGroups.value = res.groups || arkGroups.value
    arkSummary.value = res.summary
    arkConfig.value = res.config
    await loadAssets()
    toast.success(`字节资产已同步：共 ${res.summary.total} 个（Active ${res.summary.active} / 审核中 ${res.summary.processing} / 失败 ${res.summary.failed}）`)
  } catch (err: any) {
    toast.error(err?.message || '同步字节云端资产失败')
  } finally {
    arkSyncingAll.value = false
  }
}

async function handleCreateArkGroup() {
  const name = window.prompt('请输入新建火山方舟 AIGC 素材组名称：', `拓途短剧工作台-${new Date().toISOString().slice(0, 10)}`)
  if (!name || !name.trim()) return
  arkCreatingGroup.value = true
  try {
    const res = await castAssetsAPI.arkCreateGroup({ name: name.trim(), group_type: 'AIGC', set_default: true })
    arkGroups.value.unshift(res.group)
    selectedArkGroupId.value = res.group.id
    arkConfig.value = res.config
    toast.success(`已创建素材组「${res.group.name}」并设为默认组`)
  } catch (err: any) {
    toast.error(err?.message || '创建素材组失败')
  } finally {
    arkCreatingGroup.value = false
  }
}

async function handleArkUploadForCharacter(ch: CastAssetItem, replaceExisting: boolean) {
  if (replaceExisting && ch.ark_asset) {
    const ok = window.confirm(`确定先删除字节云端旧资产（${ch.ark_asset.ark_asset_id}）以释放额度，再重新上传「${ch.name}」吗？`)
    if (!ok) return
  }
  arkBusyId.value = ch.id
  try {
    const res = await castAssetsAPI.arkUploadCastAsset({
      cast_asset_id: ch.id,
      group_id: selectedArkGroupId.value || undefined,
      replace_existing: replaceExisting,
    })
    applyCharacterUpdate(res.character)
    arkSummary.value = res.summary
    if (showArkModal.value) {
      const latest = await castAssetsAPI.arkListAssets()
      arkRemoteAssets.value = latest.items || []
    }
    ensureArkAutoPolling()
    toast.success(`已上传「${ch.name}」至火山方舟（${res.ark_asset.ark_asset_id}），等待状态变为 Active 后即可使用`)
  } catch (err: any) {
    toast.error(err?.message || '上传至火山方舟失败')
  } finally {
    arkBusyId.value = null
  }
}

async function handleQuickUploadSelected() {
  if (!quickUploadCastId.value) return
  const target = characters.value.find(c => c.id === quickUploadCastId.value)
  if (!target) return
  arkQuickUploading.value = true
  try {
    const res = await castAssetsAPI.arkUploadCastAsset({
      cast_asset_id: target.id,
      group_id: selectedArkGroupId.value || undefined,
      replace_existing: Boolean(target.ark_asset),
    })
    applyCharacterUpdate(res.character)
    arkSummary.value = res.summary
    quickUploadCastId.value = 0
    const latest = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = latest.items || []
    ensureArkAutoPolling()
    toast.success(`已上传「${target.name}」至字节素材库，正在等待审核变为 Active`)
  } catch (err: any) {
    toast.error(err?.message || '上传失败')
  } finally {
    arkQuickUploading.value = false
  }
}

async function handleArkSyncSingle(ch: CastAssetItem) {
  if (!ch.ark_asset) return
  arkBusyId.value = ch.id
  try {
    const res = await castAssetsAPI.arkSyncOne(ch.ark_asset.ark_asset_id)
    arkSummary.value = res.summary
    await loadAssets()
    toast.success(`状态已同步：${arkStatusLabel(res.ark_asset.status)}`)
  } catch (err: any) {
    toast.error(err?.message || '同步状态失败')
  } finally {
    arkBusyId.value = null
  }
}

async function handleArkUnbindCharacter(ch: CastAssetItem) {
  if (!ch.ark_asset) return
  arkBusyId.value = ch.id
  try {
    await castAssetsAPI.arkBindAsset(ch.ark_asset.ark_asset_id, null)
    await loadAssets()
    if (showArkModal.value) {
      const latest = await castAssetsAPI.arkListAssets()
      arkRemoteAssets.value = latest.items || []
    }
    toast.success(`已解除「${ch.name}」与字节资产的关联（字节云端资产仍保留）`)
  } catch (err: any) {
    toast.error(err?.message || '解除关联失败')
  } finally {
    arkBusyId.value = null
  }
}

async function handleArkDeleteForCharacter(ch: CastAssetItem) {
  if (!ch.ark_asset) return
  const ok = window.confirm(`确定从火山方舟云端删除资产 ${ch.ark_asset.ark_asset_id} 以释放额度吗？\n（本地人物「${ch.name}」不会受影响，日后随时可重新上传）`)
  if (!ok) return
  arkBusyId.value = ch.id
  try {
    const res = await castAssetsAPI.arkDeleteAsset(ch.ark_asset.ark_asset_id)
    applyCharacterUpdate(res.character)
    arkSummary.value = res.summary
    if (showArkModal.value) {
      const latest = await castAssetsAPI.arkListAssets()
      arkRemoteAssets.value = latest.items || []
    }
    ensureArkAutoPolling()
    toast.success('已删除字节云端资产并释放额度')
  } catch (err: any) {
    toast.error(err?.message || '删除字节云端资产失败')
  } finally {
    arkBusyId.value = null
  }
}

async function bindRemoteRowToCharacter(arkAssetId: string, castAssetId: number | null) {
  arkRowBusyId.value = arkAssetId
  try {
    const res = await castAssetsAPI.arkBindAsset(arkAssetId, castAssetId)
    arkSummary.value = res.summary
    await loadAssets()
    const latest = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = latest.items || []
    if (arkBindTargetCharacter.value && arkBindTargetCharacter.value.id === castAssetId) {
      arkBindTargetCharacter.value = null
    }
    toast.success(castAssetId ? '已关联到本地人物资产' : '已解除本地人物关联')
  } catch (err: any) {
    toast.error(err?.message || '更新关联失败')
  } finally {
    arkRowBusyId.value = null
  }
}

function onChangeRowBind(item: ArkAssetBinding, ev: Event) {
  const val = Number((ev.target as HTMLSelectElement).value)
  void bindRemoteRowToCharacter(item.ark_asset_id, val > 0 ? val : null)
}

async function handleSyncRemoteRow(item: ArkAssetBinding) {
  arkRowBusyId.value = item.ark_asset_id
  try {
    const res = await castAssetsAPI.arkSyncOne(item.ark_asset_id)
    arkSummary.value = res.summary
    const latest = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = latest.items || []
    await loadAssets()
    toast.success(`状态已刷新：${arkStatusLabel(res.ark_asset.status)}`)
  } catch (err: any) {
    toast.error(err?.message || '刷新失败')
  } finally {
    arkRowBusyId.value = null
  }
}

async function handleReuploadRemoteRow(item: ArkAssetBinding) {
  if (!item.cast_asset_id) return
  const ch = characters.value.find(c => c.id === item.cast_asset_id)
  if (!ch) return
  const ok = window.confirm(`确定先删除字节旧资产 ${item.ark_asset_id} 释放额度，再重新上传「${ch.name}」吗？`)
  if (!ok) return
  arkRowBusyId.value = item.ark_asset_id
  try {
    const res = await castAssetsAPI.arkUploadCastAsset({
      cast_asset_id: ch.id,
      group_id: selectedArkGroupId.value || item.ark_group_id || undefined,
      replace_existing: true,
    })
    applyCharacterUpdate(res.character)
    arkSummary.value = res.summary
    const latest = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = latest.items || []
    ensureArkAutoPolling()
    toast.success(`已重新上传「${ch.name}」，等待审核变为 Active`)
  } catch (err: any) {
    toast.error(err?.message || '重新上传失败')
  } finally {
    arkRowBusyId.value = null
  }
}

async function handleDeleteRemoteRow(item: ArkAssetBinding) {
  const ok = window.confirm(`确定删除火山方舟云端资产 ${item.ark_asset_id} 以释放额度吗？\n（不可撤销，但不会删除本地人物资产库数据）`)
  if (!ok) return
  arkRowBusyId.value = item.ark_asset_id
  try {
    const res = await castAssetsAPI.arkDeleteAsset(item.ark_asset_id)
    arkSummary.value = res.summary
    const latest = await castAssetsAPI.arkListAssets()
    arkRemoteAssets.value = latest.items || []
    await loadAssets()
    toast.success('已删除云端资产并释放额度')
  } catch (err: any) {
    toast.error(err?.message || '删除失败')
  } finally {
    arkRowBusyId.value = null
  }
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
onBeforeUnmount(() => {
  if (arkPollTimer) {
    clearInterval(arkPollTimer)
    arkPollTimer = null
  }
})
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
  grid-template-columns: repeat(6, minmax(110px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.kpi-card-clickable {
  cursor: pointer;
  transition: border-color 0.14s ease, transform 0.14s ease;
}
.kpi-card-clickable:hover {
  border-color: var(--accent);
  transform: translateY(-1px);
}
.kpi-val-sub {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-3);
}
.ark-val {
  color: #10b981;
}
.ark-hero-count {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
  font-size: 11px;
  font-weight: 600;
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
.ark-card-badge {
  position: absolute;
  left: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  color: #fff;
  backdrop-filter: blur(4px);
}
.ark-card-badge.is-active { background: rgba(5, 150, 105, 0.92); }
.ark-card-badge.is-processing { background: rgba(217, 119, 6, 0.92); }
.ark-card-badge.is-failed { background: rgba(220, 38, 38, 0.92); }
.ark-card-badge.is-deleted { background: rgba(100, 116, 139, 0.85); }
.variant-badge + .ark-card-badge {
  bottom: 34px;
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
  height: min(860px, 90vh);
  max-height: 90vh;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 16px;
  display: grid;
  grid-template-columns: 1.25fr 1fr;
  grid-template-rows: minmax(0, 1fr);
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
  overflow: hidden;
}
.detail-full-img {
  max-width: 100%;
  max-height: calc(100% - 28px);
  min-height: 0;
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
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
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

/* 火山方舟私域素材库详情区块与云端管理弹窗 */
.ark-detail-box {
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ark-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ark-detail-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-0);
}
.ark-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.ark-status-pill.is-active { background: rgba(16, 185, 129, 0.14); color: #059669; }
.ark-status-pill.is-processing { background: rgba(245, 158, 11, 0.16); color: #d97706; }
.ark-status-pill.is-failed { background: rgba(239, 68, 68, 0.14); color: #dc2626; }
.ark-status-pill.is-deleted,
.ark-status-pill.is-none { background: var(--bg-2); color: var(--text-3); }
.ark-meta-lines {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11.5px;
  color: var(--text-2);
}
.ark-meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.ark-meta-k { color: var(--text-3); }
.ark-meta-sep { opacity: 0.5; }
.ark-code {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-0);
  border: 1px solid var(--border);
  color: var(--text-0);
  user-select: text;
}
.ark-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-0);
  color: var(--accent);
  font-size: 10.5px;
  cursor: pointer;
}
.ark-copy-btn:hover { border-color: var(--accent); }
.ark-notice {
  padding: 6px 9px;
  border-radius: 7px;
  font-size: 11.5px;
  line-height: 1.45;
  user-select: text;
}
.ark-notice.is-ok { background: rgba(16, 185, 129, 0.1); color: #059669; }
.ark-notice.is-warn { background: rgba(245, 158, 11, 0.12); color: #b45309; }
.ark-notice.is-err { background: rgba(239, 68, 68, 0.1); color: #dc2626; }
.ark-empty-tip {
  margin: 0;
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.5;
}
.ark-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.ark-danger-btn {
  color: #dc2626;
}
.ark-danger-btn:hover {
  background: rgba(239, 68, 68, 0.1);
}

.ark-modal {
  width: 1120px;
  max-width: 96vw;
  height: min(820px, 88vh);
  max-height: 88vh;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
}
.ark-unconfigured-banner {
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.32);
  color: var(--text-1);
  font-size: 12px;
}
.ark-link {
  color: var(--accent);
  font-weight: 600;
  text-decoration: underline;
  margin: 0 4px;
}
.ark-stats-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(100px, 1fr));
  gap: 8px;
}
.ark-stat-item {
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ark-stat-label { font-size: 11px; color: var(--text-3); }
.ark-stat-val { font-size: 20px; font-weight: 700; color: var(--text-0); }
.ark-stat-val small { font-size: 12px; font-weight: 500; color: var(--text-3); }
.ark-stat-item.is-ok .ark-stat-val { color: #059669; }
.ark-stat-item.is-warn .ark-stat-val { color: #d97706; }
.ark-stat-item.is-err .ark-stat-val { color: #dc2626; }
.ark-bind-banner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  background: rgba(79, 70, 229, 0.08);
  border: 1px solid rgba(79, 70, 229, 0.28);
  font-size: 12px;
  color: var(--text-1);
}
.ark-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--bg-1);
  border: 1px solid var(--border);
}
.ark-toolbar-group {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ark-tb-label { font-size: 12px; color: var(--text-2); }
.ark-list-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--border);
  border-radius: 10px;
}
.ark-empty-list {
  padding: 36px 20px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-3);
}
.ark-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.ark-table th {
  position: sticky;
  top: 0;
  background: var(--bg-1);
  text-align: left;
  padding: 9px 12px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-2);
  border-bottom: 1px solid var(--border);
  z-index: 1;
}
.ark-table td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
.ark-table tr:last-child td { border-bottom: none; }
.ark-cell-main {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ark-thumb {
  width: 46px;
  height: 46px;
  border-radius: 8px;
  object-fit: cover;
  background: var(--bg-2);
  flex-shrink: 0;
}
.ark-thumb-placeholder {
  display: grid;
  place-items: center;
  color: var(--text-3);
}
.ark-cell-info { min-width: 0; }
.ark-cell-name { font-weight: 600; color: var(--text-0); }
.ark-cell-id {
  margin-top: 3px;
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.ark-cell-id code {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-2);
  user-select: text;
}
.ark-cell-sub {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-3);
}
.ark-row-err {
  margin-top: 4px;
  font-size: 11px;
  color: #dc2626;
  max-width: 240px;
  line-height: 1.35;
  user-select: text;
}
.ark-bind-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ark-bind-select {
  height: 30px;
  max-width: 220px;
  font-size: 12px;
}
.ark-row-actions {
  text-align: right;
  white-space: nowrap;
}
@media (max-width: 900px) {
  .kpi-grid { grid-template-columns: repeat(2, 1fr); }
  .ark-stats-grid { grid-template-columns: repeat(2, 1fr); }
  .detail-modal {
    height: auto;
    grid-template-columns: 1fr;
    grid-template-rows: auto;
    overflow-y: auto;
  }
  .detail-right {
    height: auto;
    overflow-y: visible;
  }
}
</style>
