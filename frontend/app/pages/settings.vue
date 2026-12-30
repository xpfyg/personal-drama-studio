<template>
  <div class="settings-page">
    <div class="settings-layout">
      <aside class="settings-nav">
        <div class="nav-group">
          <div class="nav-group-label">{{ t('settings.groupBase') }}</div>
          <button v-for="nt in baseTabs" :key="nt.id" :class="['nav-item', { active: tab === nt.id }]" @click="tab = nt.id">
            <component :is="nt.icon" :size="14" />
            {{ nt.label }}
          </button>
        </div>
      </aside>

      <div class="settings-content">

        <!-- ===== 通用（内容语言） ===== -->
        <div v-if="tab === 'general'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ t('settings.general.title') }}</h2>
            <p class="settings-desc">{{ t('settings.general.desc') }}</p>
          </div>
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.general.contentLanguage') }}</span>
                <div class="svc-group-sub">{{ t('settings.general.contentLanguageSub') }}</div>
              </div>
            </div>
            <div class="config-row">
              <div class="provider-badge" style="background:var(--accent-bg);color:var(--accent)"><Languages :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ t('settings.general.languageLabel') }}</span></div>
                <div class="config-sub">{{ t('settings.general.languageNote') }}</div>
              </div>
              <div class="lang-picker">
                <button
                  v-for="l in contentLangOptions"
                  :key="l.value"
                  type="button"
                  :class="['lang-option', { on: contentLanguage === l.value }]"
                  @click="setContentLanguage(l.value)"
                >{{ l.label }}</button>
              </div>
            </div>
            <div class="config-row">
              <div class="provider-badge" style="background:var(--bg-2);color:var(--text-1)"><Languages :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ isZhUi ? '工作台界面语言' : 'Interface Language' }}</span></div>
                <div class="config-sub">{{ isZhUi ? '仅影响按钮与菜单显示语言，与 AI 短剧产出语种相互独立（支持中文界面做海外英文短剧）' : 'Controls UI menus only; independent from AI drama output language' }}</div>
              </div>
              <div class="lang-picker">
                <button
                  v-for="l in UI_LOCALES"
                  :key="l.value"
                  type="button"
                  :class="['lang-option', { on: locale === l.value }]"
                  @click="setUiLocale(l.value)"
                >{{ l.label }}</button>
              </div>
            </div>
            <p class="config-empty">{{ t('settings.general.languageHint') }}</p>
          </section>

          <!-- AI 改写屏蔽词：避免剧本出现易触发下游内容审核的词 -->
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.banned.title') }}</span>
                <div class="svc-group-sub">{{ t('settings.banned.sub') }}</div>
              </div>
            </div>
            <div class="banned-body">
              <textarea
                v-model="bannedText"
                class="textarea banned-textarea"
                rows="6"
                :placeholder="t('settings.banned.placeholder')"
              />
              <div class="banned-foot">
                <span class="config-sub">{{ t('settings.banned.hint', { n: bannedParsed.length }) }}</span>
                <button class="btn btn-sm btn-primary" :disabled="bannedSaving || !bannedDirty" @click="saveBannedWords">
                  <Loader2 v-if="bannedSaving" :size="12" class="animate-spin" />
                  {{ t('common.save') }}
                </button>
              </div>
            </div>
          </section>

          <!-- 外观主题 -->
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.general.appearance') }}</span>
                <div class="svc-group-sub">{{ t('settings.general.appearanceSub') }}</div>
              </div>
            </div>
            <div class="config-row">
              <div class="provider-badge" style="background:var(--accent-bg);color:var(--accent)"><SunMoon :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ t('settings.general.appearanceLabel') }}</span></div>
                <div class="config-sub">{{ t('settings.general.appearanceNote') }}</div>
              </div>
              <div class="lang-picker">
                <button
                  v-for="o in themeOptions"
                  :key="o.value"
                  type="button"
                  :class="['lang-option', { on: themeMode === o.value }]"
                  @click="setThemeMode(o.value)"
                >{{ o.label }}</button>
              </div>
            </div>
          </section>

          <!-- 工作台悬浮助手开关 -->
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ isZhUi ? '工作台助手' : 'Studio Assistant' }}</span>
                <div class="svc-group-sub">{{ isZhUi ? '控制内置全局导演助手是否在页面悬浮显示（打开则悬浮，关闭后隐藏）' : 'Show or hide the built-in floating Studio Director assistant across pages' }}</div>
              </div>
            </div>
            <div class="config-row">
              <div class="provider-badge" style="background:var(--accent-bg);color:var(--accent)"><Bot :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ isZhUi ? '全局悬浮助手' : 'Floating Assistant' }}</span></div>
                <div class="config-sub">{{ isZhUi ? '开启后在右下角悬浮显示导演助手（支持自由拖拽与右侧分屏停靠）；使用外部 Agent 接管时可保持关闭' : 'Floats on screen when enabled; completely hidden when off' }}</div>
              </div>
              <div class="lang-picker">
                <button
                  type="button"
                  :class="['lang-option', { on: !floatingAssistantEnabled }]"
                  :disabled="floatingAssistantSaving"
                  @click="toggleFloatingAssistant(false)"
                >{{ isZhUi ? '关闭' : 'Off' }}</button>
                <button
                  type="button"
                  :class="['lang-option', { on: floatingAssistantEnabled }]"
                  :disabled="floatingAssistantSaving"
                  @click="toggleFloatingAssistant(true)"
                >{{ isZhUi ? '开启悬浮' : 'Float On' }}</button>
              </div>
            </div>
          </section>
        </div>

        <!-- ===== AI 服务配置 ===== -->
        <div v-if="tab === 'ai'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ t('settings.ai.title') }}</h2>
            <p class="settings-desc">{{ t('settings.ai.desc') }}</p>
          </div>

          <!-- 专区一：拓途办公 · 公司内部 AI 聚合中转（独立品牌专区，不与自定义配置混排） -->
          <section class="card tuotu-brand-panel">
            <div class="tuotu-hero-head">
              <div class="tuotu-logo-mark" aria-hidden="true">拓</div>
              <div class="tuotu-hero-copy">
                <div class="tuotu-title-row">
                  <span class="tuotu-brand-name">{{ isZhUi ? '拓途办公' : 'Tuotu Office' }}</span>
                  <span class="tuotu-brand-sub">{{ isZhUi ? '企业 AI 大模型聚合网关' : 'Enterprise AI Model Gateway' }}</span>
                  <span class="tag tag-tuotu-brand">{{ isZhUi ? '企业首选通道' : 'Primary Channel' }}</span>
                  <span v-if="existingTokensatuDonor" class="tag tag-success">
                    {{ isZhUi ? `已接入 · ${existingTokensatuDonor.api_key_masked}` : `Connected · ${existingTokensatuDonor.api_key_masked}` }}
                  </span>
                </div>
                <p class="tuotu-brand-copy">
                  {{ isZhUi
                    ? '拓途办公（tokensatu.cn）是公司内部统一 AI 模型聚合中转平台，一站式提供剧本深度推理、多模态审片、Seedream 高清生图、HappyWan / Seedance 视频生成与 SeedAudio 1.5 音频生成能力。统一密钥鉴权、人民币透明计费，作为工作台默认首选通道，与下方自定义直连服务独立管理。'
                    : 'Tuotu Office (tokensatu.cn) is our internal unified AI model gateway for script reasoning, multimodal QA, Seedream image generation, HappyWan & Seedance video generation, and SeedAudio 1.5 audio generation under one key, managed separately from custom services below.' }}
                </p>
              </div>
              <a class="huobao-site-link tuotu-console-link" href="https://tokensatu.cn" target="_blank" rel="noopener">
                {{ isZhUi ? '拓途办公控制台' : 'Console' }} <ExternalLink :size="12" />
              </a>
            </div>

            <div class="tuotu-pillars">
              <span class="tuotu-pillar">{{ isZhUi ? '统一密钥 · 一站接入' : 'Single API Key' }}</span>
              <span class="tuotu-pillar">{{ isZhUi ? `${tokensatuTotalModels} 个实测高可用模型` : `${tokensatuTotalModels} Verified Models` }}</span>
              <span class="tuotu-pillar">{{ isZhUi ? '人民币透明计费 · 优先调度' : 'CNY Billing · Priority Routing' }}</span>
            </div>

            <div class="tuotu-key-bar">
              <input
                v-model="tokensatuApiKey"
                class="input"
                type="password"
                :placeholder="existingTokensatuDonor?.api_key_masked
                  ? (isZhUi ? `已绑定 ${existingTokensatuDonor.api_key_masked}（输入新密钥可更换，留空可一键重置首选模型与最高优先级）` : `Bound ${existingTokensatuDonor.api_key_masked} (enter new key or leave blank to sync)`)
                  : (isZhUi ? '请输入拓途办公 API Key（sk-...）' : 'Enter Tuotu Office API Key (sk-...)')"
                @keydown.enter.prevent="applyTokensatuQuickConfig"
              />
              <button
                type="button"
                class="btn btn-ghost"
                :disabled="tuotuTesting || (!tokensatuApiKey.trim() && !existingTokensatuDonor)"
                @click="testTuotuGateway"
              >
                <Loader2 v-if="tuotuTesting" :size="13" class="animate-spin" />
                {{ isZhUi ? '连通性测试' : 'Test' }}
              </button>
              <button type="button" class="btn btn-primary" :disabled="tokensatuSaving" @click="applyTokensatuQuickConfig">
                <Loader2 v-if="tokensatuSaving" :size="13" class="animate-spin" />
                {{ existingTokensatuDonor ? (isZhUi ? '同步首选配置' : 'Sync Primary') : (isZhUi ? '启用拓途办公首选' : 'Enable Primary') }}
              </button>
            </div>
            <div v-if="tuotuProbeResult" class="tuotu-probe-banner" :class="{ ok: tuotuProbeResult.reachable, bad: !tuotuProbeResult.reachable }">
              <span class="tag" :class="tuotuProbeResult.reachable ? 'tag-success' : 'tag-error'">{{ tuotuProbeResult.status || 'ERROR' }}</span>
              <span>{{ tuotuProbeResult.message }}</span>
              <span class="mono dim ml-auto">{{ tuotuProbeResult.url }}</span>
            </div>

            <!-- 拓途办公专属模型区：按文本 / 图像 / 视频独立展示，点选即可切换全局首选模型 -->
            <div class="tuotu-cap-grid">
              <div v-for="card in tuotuCapabilityCards" :key="card.spec.service_type" class="tuotu-cap-card" :class="{ 'is-disabled': card.cfg && !card.cfg.is_active }">
                <div class="tuotu-cap-head">
                  <div class="tuotu-cap-title-wrap">
                    <span class="tuotu-cap-title">{{ serviceMeta[card.spec.service_type].label }}</span>
                    <span class="tuotu-cap-count">{{ (card.cfg?.model?.length ?? card.spec.model.length) }} {{ isZhUi ? '个模型' : 'models' }}</span>
                    <span v-if="card.cfg && isTuotuTypeDefault(card.spec.service_type, card.cfg)" class="tag tag-tuotu-default">
                      <Star :size="9" /> {{ isZhUi ? '当前全局首选' : 'Global Default' }}
                    </span>
                    <button
                      v-else-if="card.cfg"
                      type="button"
                      class="tuotu-restore-btn"
                      @click="setDefaultModel(card.spec.service_type, card.cfg, card.cfg.model?.[0] || card.spec.model[0])"
                    >
                      {{ isZhUi ? '设为全局首选' : 'Set Default' }}
                    </button>
                    <span v-else class="tag">{{ isZhUi ? '绑定密钥后启用' : 'Bind key to activate' }}</span>
                  </div>
                  <div v-if="card.cfg" class="tuotu-cap-actions">
                    <button type="button" class="btn btn-ghost btn-icon btn-sm" :title="isZhUi ? '编辑模型或温度参数' : 'Edit config'" @click="startEditCfg(card.cfg)">
                      <Pencil :size="12" />
                    </button>
                    <label class="config-switch">
                      <input type="checkbox" class="sr-only" :checked="card.cfg.is_active" :disabled="!!togglingCfgIds[card.cfg.id]" @change="toggleCfg(card.cfg)">
                      <span class="switch" :class="{ on: card.cfg.is_active }"></span>
                    </label>
                  </div>
                </div>
                <div class="tuotu-cap-sub">{{ card.subtitle }}</div>
                <div v-if="card.cfg" class="tuotu-model-list">
                  <button
                    v-for="item in allModelItemsOf(card.cfg)" :key="item.name" type="button"
                    :class="['cfg-model-chip tuotu-chip mono', { 'is-default': isDefaultModel(card.spec.service_type, card.cfg, item.name) }]"
                    :title="isDefaultModel(card.spec.service_type, card.cfg, item.name) ? t('settings.ai.currentDefault') : t('settings.ai.setDefault')"
                    @click="setDefaultModel(card.spec.service_type, card.cfg, item.name)"
                  >
                    <img v-if="modelIconUrl(card.cfg.provider, item.name)" :src="modelIconUrl(card.cfg.provider, item.name)" class="tuotu-chip-icon" alt="" />
                    <Star v-if="isDefaultModel(card.spec.service_type, card.cfg, item.name)" :size="9" class="cfg-model-star" />
                    <span class="cfg-model-name">{{ item.name }}</span>
                    <span v-if="item.badge" class="cfg-model-price">{{ item.badge }}</span>
                  </button>
                </div>
                <div v-else class="tuotu-model-list">
                  <span v-for="(m, idx) in card.spec.model" :key="m" :class="['cfg-model-chip tuotu-chip mono is-preview', { 'is-default': idx === 0 }]">
                    <img v-if="modelIconUrl(card.spec.provider, m)" :src="modelIconUrl(card.spec.provider, m)" class="tuotu-chip-icon" alt="" />
                    <span class="cfg-model-name">{{ m }}</span>
                  </span>
                </div>
              </div>
            </div>
          </section>

          <!-- 专区二：自定义与第三方直连服务（与拓途办公严格分离） -->
          <div class="custom-zone-header">
            <div class="custom-zone-heading">
              <div class="custom-zone-title-row">
                <h3 class="custom-zone-title">{{ isZhUi ? '自定义与第三方直连服务' : 'Custom & Third-Party Direct Services' }}</h3>
                <span class="tag">{{ customCfgs.length }} {{ isZhUi ? '项配置' : 'configs' }}</span>
              </div>
              <p class="custom-zone-desc">
                {{ isZhUi
                  ? '独立管理语音合成（TTS）、剧情配乐（BGM）或第三方官方/自建直连渠道，不与上方「拓途办公」中转模型混在一起。'
                  : 'Manage TTS voice, BGM music, or direct third-party/custom provider keys independently from Tuotu Office above.' }}
              </p>
            </div>
          </div>

          <!-- Unified Filter + Quick-Add Toolbar (Custom Services Only) -->
          <div class="ai-filter-toolbar">
            <div class="lang-picker">
              <button
                type="button"
                :class="['lang-option', { on: aiTypeFilter === 'all' }]"
                @click="aiTypeFilter = 'all'"
              >
                {{ locale.startsWith('zh') ? '全部' : 'All' }} ({{ customCfgs.length }})
              </button>
              <button
                v-for="st in serviceTypes"
                :key="st.type"
                type="button"
                :class="['lang-option', { on: aiTypeFilter === st.type }]"
                @click="aiTypeFilter = st.type"
              >
                {{ st.label }} ({{ customByType(st.type).length }})
              </button>
            </div>
            <div class="ai-toolbar-actions">
              <button
                v-for="st in visibleServiceTypes"
                :key="st.type"
                type="button"
                class="btn btn-sm"
                @click="startAddCfg(st.type)"
              >
                <Plus :size="12" />
                {{ visibleServiceTypes.length === 1 ? t('common.add') : st.label }}
              </button>
            </div>
          </div>

          <div class="sections">
            <section v-for="st in visibleServiceTypes" :key="st.type" class="card svc-group">
              <div class="svc-group-head">
                <div class="svc-group-heading">
                  <span class="svc-group-title">{{ st.label }}</span>
                  <div class="svc-group-sub">{{ serviceMeta[st.type].desc }}</div>
                </div>
                <span v-if="customActiveCount(st.type)" class="tag tag-accent">{{ t('settings.ai.activeCount', { n: customActiveCount(st.type) }) }}</span>
                <button class="btn btn-ghost btn-sm ml-auto" @click="startAddCfg(st.type)"><Plus :size="13" /> {{ t('common.add') }}</button>
              </div>
              <div v-for="c in customByType(st.type)" :key="c.id" class="ai-config-row" :class="{ 'is-disabled': !c.is_active }">
                <div class="config-row-top">
                  <div class="provider-badge" :class="{ 'has-icon': !!providerIconUrl(c.provider) }" :data-provider="c.provider">
                    <img v-if="providerIconUrl(c.provider)" class="provider-badge-icon" :src="providerIconUrl(c.provider)" alt="" />
                    <template v-else>{{ c.provider.slice(0, 1).toUpperCase() }}</template>
                  </div>
                  <div class="config-header-info">
                    <div class="config-line">
                      <span class="config-name">{{ c.name || `${c.provider}-${c.service_type}` }}</span>
                      <span :class="['tag', (c.has_api_key || c.api_key) ? 'tag-success' : 'tag-error']">{{ (c.has_api_key || c.api_key) ? t('settings.ai.hasKey') : t('settings.ai.noKey') }}</span>
                      <span v-if="c.api_key_masked" class="tag mono">{{ c.api_key_masked }}</span>
                      <span v-if="isFiremuxConfig(c)" class="tag tag-firemux">Firemux</span>
                      <span v-if="!c.is_active" class="tag">{{ t('settings.common.disabled') }}</span>
                    </div>
                    <div class="config-sub mono truncate">{{ c.base_url || t('settings.ai.noBaseUrl') }}</div>
                  </div>
                  <div class="config-row-actions">
                    <button v-if="st.type === 'text'" class="btn btn-ghost btn-sm" @click="testExistingCfg(c)">{{ t('settings.ai.test') }}</button>
                    <label class="config-switch">
                      <input type="checkbox" class="sr-only" :checked="c.is_active" :disabled="!!togglingCfgIds[c.id]" @change="toggleCfg(c)">
                      <span class="switch" :class="{ on: c.is_active }"></span>
                    </label>
                    <button class="btn btn-ghost btn-icon btn-sm" @click="startEditCfg(c)"><Pencil :size="13" /></button>
                    <button class="btn btn-danger btn-icon btn-sm" :disabled="!!deletingCfgIds[c.id]" @click="delCfg(c.id)"><Trash2 :size="13" /></button>
                  </div>
                </div>
                <div class="config-models">
                  <button
                    v-for="item in visibleModelItemsOf(c)" :key="item.name" type="button"
                    :class="['cfg-model-chip mono', { 'is-default': isDefaultModel(st.type, c, item.name) }]"
                    :title="isDefaultModel(st.type, c, item.name) ? t('settings.ai.currentDefault') : t('settings.ai.setDefault')"
                    @click="setDefaultModel(st.type, c, item.name)"
                  >
                    <Star v-if="isDefaultModel(st.type, c, item.name)" :size="9" class="cfg-model-star" />
                    <span class="cfg-model-name">{{ item.name }}</span>
                    <span v-if="item.badge" class="cfg-model-price">{{ item.badge }}</span>
                  </button>
                  <button
                    v-if="(c.model?.length || 0) > MODEL_FOLD_LIMIT"
                    type="button"
                    class="cfg-model-more"
                    @click="toggleExpandModels(c.id)"
                  >
                    {{ expandedCfgModels[c.id]
                      ? (locale.startsWith('zh') ? '收起' : 'Less')
                      : `+${c.model.length - MODEL_FOLD_LIMIT} ${locale.startsWith('zh') ? '展开' : 'more'}` }}
                  </button>
                </div>
              </div>
              <p v-if="!customByType(st.type).length" class="config-empty">
                {{ tuotuConfigOf(st.type)?.is_active
                  ? (isZhUi ? '该能力当前由上方「拓途办公」首选通道承载；如需额外添加第三方直连或备用渠道，请点击右上角「添加」。' : 'Handled by Tuotu Office above. Click Add to configure an optional direct or backup provider.')
                  : t('settings.common.empty') }}
              </p>
            </section>
          </div>
        </div>

        <!-- ===== 风格预设 ===== -->
        <div v-else-if="tab === 'styles'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ t('settings.styles.title') }}</h2>
            <p class="settings-desc">{{ t('settings.styles.desc') }}</p>
          </div>
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.styles.allTitle') }}</span>
                <div class="svc-group-sub">{{ t('settings.styles.count', { active: stylePresets.filter(p => p.is_active).length, total: stylePresets.length }) }}</div>
              </div>
              <button class="btn btn-ghost btn-sm ml-auto" @click="startAddStyle"><Plus :size="13" /> {{ t('common.add') }}</button>
            </div>
            <div v-for="p in stylePresets" :key="p.id" class="config-row">
              <div class="provider-badge style-badge"><Palette :size="15" /></div>
              <div class="config-main">
                <div class="config-line">
                  <span class="config-name">{{ p.name }}</span>
                  <span class="tag mono">{{ p.value }}</span>
                  <span v-if="!p.is_active" class="tag">{{ t('settings.common.disabled') }}</span>
                </div>
                <div class="config-sub mono truncate">{{ p.prompt }}</div>
                <div v-if="p.description" class="config-sub truncate">{{ p.description }}</div>
              </div>
              <label class="config-switch">
                <input type="checkbox" class="sr-only" :checked="p.is_active" @change="toggleStyle(p)">
                <span class="switch" :class="{ on: p.is_active }"></span>
              </label>
              <button class="btn btn-ghost btn-icon btn-sm" @click="startEditStyle(p)"><Pencil :size="13" /></button>
              <button class="btn btn-danger btn-icon btn-sm" @click="styleToDelete = p"><Trash2 :size="13" /></button>
            </div>
            <p v-if="!stylePresets.length" class="config-empty">{{ t('settings.styles.empty') }}</p>
          </section>
        </div>

        <!-- ===== 配乐 · 音色库 · 音效库（三合一音频中心） ===== -->
        <div v-else-if="tab === 'bgm'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ isZhUi ? '音频素材库（配乐 · 音色 · 音效）' : 'Audio Library (BGM · Voices · SFX)' }}</h2>
            <p class="settings-desc">
              {{ isZhUi
                ? '统一管理个人工作台的短剧配乐、跨剧复用角色音色与常用拟音音效。AI 剪辑成片时会自动匹配情绪配乐与场景音效，角色资产也可直接选用音色库。'
                : 'Manage curated BGM, cross-drama reusable character voices, and smart-tagged SFX for AI editing & NLE studio.' }}
            </p>
            <div class="audio-subtabs">
              <button type="button" :class="['audio-subtab', { on: audioSubTab === 'bgm' }]" @click="switchAudioSubTab('bgm')">
                <Music :size="13" /> {{ isZhUi ? '配乐库' : 'BGM' }} <span class="mono">({{ bgmLibrary.length }})</span>
              </button>
              <button type="button" :class="['audio-subtab', { on: audioSubTab === 'voice' }]" @click="switchAudioSubTab('voice')">
                <AudioLines :size="13" /> {{ isZhUi ? '音色库' : 'Voices' }} <span class="mono">({{ voiceLibrary.length }})</span>
              </button>
              <button type="button" :class="['audio-subtab', { on: audioSubTab === 'sfx' }]" @click="switchAudioSubTab('sfx')">
                <Zap :size="13" /> {{ isZhUi ? '音效库' : 'SFX' }} <span class="mono">({{ sfxLibrary.length }})</span>
              </button>
            </div>
          </div>

          <!-- Sub-tab 1: 配乐库 -->
          <template v-if="audioSubTab === 'bgm'">
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ isZhUi ? '本地配乐库' : 'BGM Library' }}</span>
                <div class="svc-group-sub">
                  {{ isZhUi
                    ? `当前工作台共收录 ${bgmLibrary.length} 首可用配乐 · 支持多选上传 .mp3 / .wav / .m4a / .aac（可将汽水音乐导出的音频直接批量拖入）`
                    : `${bgmLibrary.length} tracks in library · Multi-file upload (.mp3 / .wav / .m4a / .aac)` }}
                </div>
              </div>
              <div class="bgm-head-actions">
                <button class="btn btn-primary btn-sm" :disabled="bgmUploading" @click="settingsBgmUploadInput?.click()">
                  <Loader2 v-if="bgmUploading" :size="12" class="animate-spin" />
                  <Upload v-else :size="12" />
                  {{ isZhUi ? '上传本地 / 汽水音频' : 'Upload Audio' }}
                </button>
                <input
                  ref="settingsBgmUploadInput"
                  type="file"
                  multiple
                  accept=".mp3,.wav,.m4a,.aac"
                  style="display:none"
                  @change="handleSettingsUploadBgm"
                />
              </div>
            </div>

            <div class="bgm-upload-meta-row">
              <select v-model="bgmUploadMood" class="input bgm-select">
                <option value="auto">{{ isZhUi ? '上传情绪：自动识别' : 'Mood: Auto-detect' }}</option>
                <option v-for="m in BGM_MOOD_OPTIONS" :key="m.value" :value="m.value">
                  {{ isZhUi ? m.labelZh : m.labelEn }}
                </option>
              </select>
              <input
                v-model.trim="bgmUploadTags"
                class="input bgm-tags-input"
                :placeholder="isZhUi ? '可选：为本次上传附带场景标签，如 豪门对峙,钢琴,打脸,汽水热曲' : 'Optional tags (comma-separated)'"
              />
            </div>
          </section>

          <section class="card svc-group">
            <div class="bgm-filter-bar">
              <div class="bgm-mood-pills">
                <button
                  type="button"
                  :class="['bgm-pill', { on: bgmFilterMood === 'all' }]"
                  @click="bgmFilterMood = 'all'"
                >
                  {{ isZhUi ? '全部' : 'All' }} ({{ bgmLibrary.length }})
                </button>
                <button
                  v-for="m in BGM_MOOD_OPTIONS"
                  :key="m.value"
                  type="button"
                  :class="['bgm-pill', { on: bgmFilterMood === m.value }]"
                  @click="bgmFilterMood = m.value"
                >
                  {{ isZhUi ? m.labelZh : m.labelEn }} ({{ bgmCountByMood(m.value) }})
                </button>
              </div>
              <input
                v-model.trim="bgmSearch"
                class="input bgm-search-input"
                :placeholder="isZhUi ? '搜索曲名 / 乐器 / 剧情标签…' : 'Search title or tags…'"
              />
            </div>

            <div v-if="bgmLoading" class="config-empty">
              <Loader2 :size="14" class="animate-spin" /> {{ t('common.loading') }}
            </div>
            <div v-else-if="!filteredBgmLibrary.length" class="config-empty">
              {{ isZhUi ? '当前筛选下暂无配乐，可切换筛选条件或上传本地音频。' : 'No matching BGM tracks.' }}
            </div>
            <div v-else class="bgm-track-list">
              <div v-for="track in filteredBgmLibrary" :key="track.id" class="config-row bgm-track-row">
                <button
                  type="button"
                  class="btn btn-icon btn-sm bgm-play-btn"
                  :title="bgmPlayingId === track.id ? (isZhUi ? '暂停' : 'Pause') : (isZhUi ? '试听' : 'Preview')"
                  @click="toggleSettingsBgmPlay(track)"
                >
                  <Pause v-if="bgmPlayingId === track.id" :size="14" />
                  <Play v-else :size="14" />
                </button>
                <div class="config-main">
                  <div class="config-line">
                    <span class="config-name">{{ track.title }}</span>
                    <span class="tag">{{ bgmSourceLabel(track.source) }}</span>
                    <span class="tag mono">{{ track.bpm || 90 }} BPM · {{ Math.round(track.durationSec || track.duration_sec || 0) }}s</span>
                  </div>
                  <div v-if="track.tags" class="bgm-tag-chips">
                    <span v-for="tg in splitBgmTags(track.tags).slice(0, 10)" :key="tg" class="bgm-tag-chip">{{ tg }}</span>
                  </div>
                </div>
                <div class="bgm-row-actions">
                  <select
                    class="input bgm-inline-mood"
                    :value="track.mood"
                    @change="handleUpdateBgmMood(track, $event.target.value)"
                  >
                    <option v-for="m in BGM_MOOD_OPTIONS" :key="m.value" :value="m.value">
                      {{ isZhUi ? m.labelZh : m.labelEn }}
                    </option>
                  </select>
                  <button
                    type="button"
                    class="btn btn-icon btn-sm btn-ghost"
                    :title="isZhUi ? '删除配乐' : 'Delete BGM'"
                    @click="handleDeleteBgmTrack(track)"
                  >
                    <Trash2 :size="13" />
                  </button>
                </div>
              </div>
            </div>
            <audio ref="settingsBgmAudioEl" style="display:none" @ended="bgmPlayingId = null" />
          </section>
          </template>

          <!-- Sub-tab 2: 音色库（跨剧一音多用 + 使用记录追踪） -->
          <template v-else-if="audioSubTab === 'voice'">
            <section class="card svc-group">
              <div class="svc-group-head">
                <div class="svc-group-heading">
                  <span class="svc-group-title">{{ isZhUi ? '跨剧复用角色音色库' : 'Cross-Drama Voice Library' }}</span>
                  <div class="svc-group-sub">
                    {{ isZhUi
                      ? `共收录 ${voiceLibrary.length} 款角色音色 · 同一个音色可绑定不同剧的不同角色，人物资产上传的音色也会自动录入此处`
                      : `${voiceLibrary.length} voices · Reuse one voice across multiple dramas and characters` }}
                  </div>
                </div>
                <div class="bgm-head-actions">
                  <button class="btn btn-primary btn-sm" :disabled="voiceUploading" @click="settingsVoiceUploadInput?.click()">
                    <Loader2 v-if="voiceUploading" :size="12" class="animate-spin" />
                    <Upload v-else :size="12" />
                    {{ isZhUi ? '上传新音色' : 'Upload Voice' }}
                  </button>
                  <input
                    ref="settingsVoiceUploadInput"
                    type="file"
                    multiple
                    accept=".mp3,.wav,.m4a,.aac"
                    style="display:none"
                    @change="handleSettingsUploadVoice"
                  />
                </div>
              </div>
              <div class="bgm-upload-meta-row">
                <select v-model="voiceUploadGender" class="input bgm-select">
                  <option value="auto">{{ isZhUi ? '声线性别：自动识别' : 'Gender: Auto' }}</option>
                  <option v-for="g in VOICE_GENDER_OPTIONS" :key="g.value" :value="g.value">
                    {{ isZhUi ? g.labelZh : g.labelEn }}
                  </option>
                </select>
                <input
                  v-model.trim="voiceUploadTags"
                  class="input bgm-tags-input"
                  :placeholder="isZhUi ? '可选：补充人设标签，如 霸总,清冷女主,磁性,温柔' : 'Optional tags (comma-separated)'"
                />
              </div>
            </section>

            <section class="card svc-group">
              <div class="bgm-filter-bar">
                <div class="bgm-mood-pills">
                  <button type="button" :class="['bgm-pill', { on: voiceFilterGender === 'all' }]" @click="voiceFilterGender = 'all'">
                    {{ isZhUi ? '全部' : 'All' }} ({{ voiceLibrary.length }})
                  </button>
                  <button
                    v-for="g in VOICE_GENDER_OPTIONS"
                    :key="g.value"
                    type="button"
                    :class="['bgm-pill', { on: voiceFilterGender === g.value }]"
                    @click="voiceFilterGender = g.value"
                  >
                    {{ isZhUi ? g.labelZh : g.labelEn }} ({{ voiceCountByGender(g.value) }})
                  </button>
                </div>
                <input
                  v-model.trim="voiceSearch"
                  class="input bgm-search-input"
                  :placeholder="isZhUi ? '搜音色名 / 标签 / 使用过的剧名角色…' : 'Search voices or usage…'"
                />
              </div>

              <div v-if="voiceLoading" class="config-empty">
                <Loader2 :size="14" class="animate-spin" /> {{ t('common.loading') }}
              </div>
              <div v-else-if="!filteredVoiceLibrary.length" class="config-empty">
                {{ isZhUi ? '当前筛选下暂无音色，可切换筛选条件或上传本地参考音色。' : 'No matching voices.' }}
              </div>
              <div v-else class="bgm-track-list">
                <div v-for="v in filteredVoiceLibrary" :key="v.id" class="config-row bgm-track-row">
                  <button type="button" class="btn btn-icon btn-sm bgm-play-btn" @click="toggleSettingsVoicePlay(v)">
                    <Pause v-if="voicePlayingId === v.id" :size="14" />
                    <Play v-else :size="14" />
                  </button>
                  <div class="config-main">
                    <div class="config-line">
                      <span class="config-name">{{ v.title }}</span>
                      <span class="tag">{{ voiceSourceLabel(v.source) }}</span>
                      <span class="tag mono">{{ v.language === 'en' ? 'EN' : v.language === 'zh' ? 'ZH' : 'MULTI' }} · {{ Number(v.durationSec || 3.5).toFixed(1) }}s</span>
                    </div>
                    <div v-if="v.tags" class="bgm-tag-chips">
                      <span v-for="tg in splitBgmTags(v.tags).slice(0, 8)" :key="tg" class="bgm-tag-chip">{{ tg }}</span>
                    </div>
                    <div class="voice-usage-line">
                      <span class="voice-usage-label">{{ isZhUi ? '已绑定角色：' : 'Used by:' }}</span>
                      <template v-if="v.used_by?.length">
                        <span
                          v-for="u in v.used_by"
                          :key="`${u.drama_id}-${u.character_id}`"
                          class="voice-usage-badge"
                        >
                          《{{ u.drama_title }}》{{ u.character_name }}
                          <button
                            type="button"
                            class="voice-unbind-x"
                            :title="isZhUi ? '解除此角色绑定' : 'Unbind'"
                            @click="handleUnbindVoiceFromChar(v, u)"
                          >×</button>
                        </span>
                      </template>
                      <span v-else class="voice-usage-empty">{{ isZhUi ? '暂未绑定（可点右侧绑定到任意剧角色）' : 'Not bound yet' }}</span>
                    </div>
                  </div>
                  <div class="bgm-row-actions">
                    <button type="button" class="btn btn-sm" @click="openVoiceBindModal(v)">
                      <Plus :size="12" /> {{ isZhUi ? '绑定角色' : 'Bind' }}
                    </button>
                    <button type="button" class="btn btn-icon btn-sm btn-ghost" @click="handleDeleteVoiceTrack(v)">
                      <Trash2 :size="13" />
                    </button>
                  </div>
                </div>
              </div>
              <audio ref="settingsVoiceAudioEl" style="display:none" @ended="voicePlayingId = null" />
            </section>
          </template>

          <!-- Sub-tab 3: 音效库（智能打标 + 剪辑台自动引用） -->
          <template v-else>
            <section class="card svc-group">
              <div class="svc-group-head">
                <div class="svc-group-heading">
                  <span class="svc-group-title">{{ isZhUi ? '短剧常用音效库（智能打标 · 自动引用）' : 'Short Drama SFX Library' }}</span>
                  <div class="svc-group-sub">
                    {{ isZhUi
                      ? `共收录 ${sfxLibrary.length} 条可用音效 · 上传自动智能识别分类与标签；AI 精剪与在线剪辑台均自动匹配引用`
                      : `${sfxLibrary.length} SFX tracks · Smart auto-tagging & automatic timeline matching` }}
                  </div>
                </div>
                <div class="bgm-head-actions">
                  <button class="btn btn-primary btn-sm" :disabled="sfxUploading" @click="settingsSfxUploadInput?.click()">
                    <Loader2 v-if="sfxUploading" :size="12" class="animate-spin" />
                    <Upload v-else :size="12" />
                    {{ isZhUi ? '上传本地音效' : 'Upload SFX' }}
                  </button>
                  <input
                    ref="settingsSfxUploadInput"
                    type="file"
                    multiple
                    accept=".mp3,.wav,.m4a,.aac"
                    style="display:none"
                    @change="handleSettingsUploadSfx"
                  />
                </div>
              </div>
              <div class="bgm-upload-meta-row">
                <select v-model="sfxUploadCategory" class="input bgm-select">
                  <option value="auto">{{ isZhUi ? '分类：智能自动识别' : 'Category: Auto-detect' }}</option>
                  <option v-for="c in SFX_CATEGORY_OPTIONS" :key="c.value" :value="c.value">
                    {{ isZhUi ? c.labelZh : c.labelEn }}
                  </option>
                </select>
                <input
                  v-model.trim="sfxUploadTags"
                  class="input bgm-tags-input"
                  :placeholder="isZhUi ? '可选：附加触发标签（系统也会按文件名自动补全双语场景标签）' : 'Optional tags (auto-tagged from filename)'"
                />
              </div>
            </section>

            <section class="card svc-group">
              <div class="bgm-filter-bar">
                <div class="bgm-mood-pills">
                  <button type="button" :class="['bgm-pill', { on: sfxFilterCategory === 'all' }]" @click="sfxFilterCategory = 'all'">
                    {{ isZhUi ? '全部' : 'All' }} ({{ sfxLibrary.length }})
                  </button>
                  <button
                    v-for="c in SFX_CATEGORY_OPTIONS"
                    :key="c.value"
                    type="button"
                    :class="['bgm-pill', { on: sfxFilterCategory === c.value }]"
                    @click="sfxFilterCategory = c.value"
                  >
                    {{ isZhUi ? c.labelZh : c.labelEn }} ({{ sfxCountByCategory(c.value) }})
                  </button>
                </div>
                <input
                  v-model.trim="sfxSearch"
                  class="input bgm-search-input"
                  :placeholder="isZhUi ? '搜音效名 / 触发词，如 巴掌、摔门、震动…' : 'Search SFX or tags…'"
                />
              </div>

              <div v-if="sfxLoading" class="config-empty">
                <Loader2 :size="14" class="animate-spin" /> {{ t('common.loading') }}
              </div>
              <div v-else-if="!filteredSfxLibrary.length" class="config-empty">
                {{ isZhUi ? '当前筛选下暂无音效，可切换筛选条件或上传本地音效。' : 'No matching SFX.' }}
              </div>
              <div v-else class="bgm-track-list">
                <div v-for="s in filteredSfxLibrary" :key="s.id" class="config-row bgm-track-row">
                  <button type="button" class="btn btn-icon btn-sm bgm-play-btn" @click="toggleSettingsSfxPlay(s)">
                    <Pause v-if="sfxPlayingId === s.id" :size="14" />
                    <Play v-else :size="14" />
                  </button>
                  <div class="config-main">
                    <div class="config-line">
                      <span class="config-name">{{ s.title }}</span>
                      <span class="tag">{{ s.source === 'curated' ? (isZhUi ? '免费精选' : 'Curated') : (isZhUi ? '本地上传' : 'Uploaded') }}</span>
                      <span class="tag mono">{{ Number(s.durationSec || 1.5).toFixed(1) }}s</span>
                    </div>
                    <div v-if="s.tags" class="bgm-tag-chips">
                      <span v-for="tg in splitBgmTags(s.tags).slice(0, 10)" :key="tg" class="bgm-tag-chip">{{ tg }}</span>
                    </div>
                  </div>
                  <div class="bgm-row-actions">
                    <select
                      class="input bgm-inline-mood"
                      :value="s.category"
                      @change="handleUpdateSfxCategory(s, $event.target.value)"
                    >
                      <option v-for="c in SFX_CATEGORY_OPTIONS" :key="c.value" :value="c.value">
                        {{ isZhUi ? c.labelZh : c.labelEn }}
                      </option>
                    </select>
                    <button type="button" class="btn btn-icon btn-sm btn-ghost" @click="handleDeleteSfxTrack(s)">
                      <Trash2 :size="13" />
                    </button>
                  </div>
                </div>
              </div>
              <audio ref="settingsSfxAudioEl" style="display:none" @ended="sfxPlayingId = null" />
            </section>
          </template>

          <!-- 跨剧绑定音色到角色弹窗 -->
          <div v-if="voiceBindTarget" class="dialog-mask" @click.self="voiceBindTarget = null">
            <div class="dialog voice-bind-dialog" @click.stop>
              <div class="dialog-head">
                <div>
                  <h3 class="dialog-title">{{ isZhUi ? `绑定音色「${voiceBindTarget.title}」到角色` : `Bind Voice to Character` }}</h3>
                  <p class="dialog-sub">{{ isZhUi ? '可重复绑定到不同剧目的不同角色，实现一个音色多处复用。' : 'Bind this voice to any character across dramas.' }}</p>
                </div>
                <button type="button" class="btn btn-icon btn-sm btn-ghost" @click="voiceBindTarget = null"><X :size="14" /></button>
              </div>
              <div class="dialog-body voice-bind-body">
                <div class="field">
                  <label class="field-label">{{ isZhUi ? '选择剧目' : 'Select Drama' }}</label>
                  <select v-model="bindDramaId" class="input" @change="bindCharId = ''">
                    <option value="">{{ isZhUi ? '请选择剧目…' : 'Choose drama…' }}</option>
                    <option v-for="d in bindDramas" :key="d.id" :value="d.id">{{ d.title }} ({{ (d.characters || []).length }} 角色)</option>
                  </select>
                </div>
                <div class="field">
                  <label class="field-label">{{ isZhUi ? '选择角色' : 'Select Character' }}</label>
                  <select v-model="bindCharId" class="input" :disabled="!bindDramaId">
                    <option value="">{{ isZhUi ? '请选择角色…' : 'Choose character…' }}</option>
                    <option v-for="c in bindDramaCharacters" :key="c.id" :value="c.id">
                      {{ c.name }}{{ c.role ? ` (${c.role})` : '' }}{{ c.voice_audio_url ? (isZhUi ? ' · 已有音色将替换' : ' · has voice') : '' }}
                    </option>
                  </select>
                </div>
              </div>
              <div class="dialog-foot">
                <button type="button" class="btn btn-sm" @click="voiceBindTarget = null">{{ t('common.cancel') }}</button>
                <button type="button" class="btn btn-primary btn-sm" :disabled="!bindCharId || bindingVoice" @click="confirmBindVoiceToChar">
                  <Loader2 v-if="bindingVoice" :size="12" class="animate-spin" />
                  {{ isZhUi ? '确认绑定' : 'Bind' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- ===== 存储位置 ===== -->
        <div v-else-if="tab === 'storage'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ t('settings.storage.title') }}</h2>
            <p class="settings-desc">{{ t('settings.storage.desc') }}</p>
          </div>
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.storage.currentDir') }}</span>
                <div v-if="storageInfo?.computedAt" class="svc-group-sub">{{ t('settings.storage.computedAt', { time: new Date(storageInfo.computedAt).toLocaleString() }) }}</div>
              </div>
              <button v-if="isDesktopMode" class="btn btn-primary btn-sm ml-auto" :disabled="migrating" @click="pickTarget">
                <HardDrive :size="13" /> {{ t('settings.storage.changeLocation') }}
              </button>
            </div>
            <div class="config-row">
              <div class="provider-badge style-badge"><HardDrive :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ t('settings.storage.dataDir') }}</span><span class="tag mono">{{ storageInfo?.mode === 'desktop' ? t('settings.storage.desktopMode') : t('settings.storage.serverMode') }}</span></div>
                <div class="config-sub mono truncate">{{ storageInfo?.dataDir || t('common.loading') }}</div>
                <div class="config-sub mono truncate">{{ storageInfo?.sqlitePath || '' }}</div>
              </div>
            </div>
            <div v-if="storageInfo?.usage" class="config-row">
              <div class="provider-badge style-badge"><Database :size="15" /></div>
              <div class="config-main">
                <div class="config-line">
                  <span class="config-name">{{ t('settings.storage.totalUsage', { size: formatBytes(storageInfo.usage.total) }) }}</span>
                  <span v-if="storageInfo.usageStale" class="tag">{{ t('settings.storage.counting') }}</span>
                </div>
                <div class="storage-breakdown">
                  <span class="tag mono">{{ t('settings.storage.breakdown.db') }} {{ formatBytes(storageInfo.usage.db) }}</span>
                  <span class="tag mono">{{ t('settings.storage.breakdown.images') }} {{ formatBytes(storageInfo.usage.images) }}</span>
                  <span class="tag mono">{{ t('settings.storage.breakdown.videos') }} {{ formatBytes(storageInfo.usage.videos) }}</span>
                  <span class="tag mono">{{ t('settings.storage.breakdown.merged') }} {{ formatBytes(storageInfo.usage.merged) }}</span>
                  <span class="tag mono">{{ t('settings.storage.breakdown.uploads') }} {{ formatBytes(storageInfo.usage.uploads) }}</span>
                  <span v-if="storageInfo.usage.temp" class="tag mono">{{ t('settings.storage.breakdown.temp') }} {{ formatBytes(storageInfo.usage.temp) }}</span>
                  <span v-if="storageInfo.usage.other" class="tag mono">{{ t('settings.storage.breakdown.other') }} {{ formatBytes(storageInfo.usage.other) }}</span>
                </div>
                <div v-if="storageInfo.freeBytes != null" class="config-sub">{{ t('settings.storage.diskFree', { size: formatBytes(storageInfo.freeBytes) }) }}</div>
              </div>
            </div>
            <p class="config-empty">{{ t('settings.storage.note') }}</p>
            <p v-if="!isDesktopMode" class="config-empty">{{ t('settings.storage.serverNote') }}</p>
          </section>
          <StorageGcCard @cleaned="loadStorage" />
          <MediaRelayCard />
          <VolcengineArkAssetCard />
        </div>

        <!-- ===== 关于更新 ===== -->
        <div v-else-if="tab === 'about'" class="settings-scroll">
          <div class="settings-head">
            <h2 class="settings-title">{{ t('settings.about.title') }}</h2>
            <p class="settings-desc">{{ t('settings.about.desc') }}</p>
          </div>
          <section class="card svc-group">
            <div class="svc-group-head">
              <div class="svc-group-heading">
                <span class="svc-group-title">{{ t('settings.about.currentVersion', { v: updateState?.currentVersion || '…' }) }}</span>
                <div v-if="updateState?.latestVersion" class="svc-group-sub">{{ t('settings.about.latestVersion', { v: updateState.latestVersion }) }}</div>
              </div>
              <a class="btn btn-ghost btn-sm ml-auto" :href="releaseUrl" target="_blank" rel="noopener">
                {{ t('updater.openReleasePage') }}
                <ExternalLink :size="12" />
              </a>
              <button class="btn btn-primary btn-sm" :disabled="updateChecking" @click="checkUpdate">
                <Loader2 v-if="updateChecking" :size="13" class="animate-spin" />
                <RefreshCw v-else :size="13" />
                {{ t('settings.about.check') }}
              </button>
            </div>

            <div v-if="updateState?.status === 'up-to-date'" class="config-row">
              <div class="provider-badge style-badge"><Check :size="15" /></div>
              <div class="config-main"><div class="config-line"><span class="config-name">{{ t('settings.about.upToDate') }}</span></div></div>
            </div>
            <div v-else-if="updateState?.status === 'available' || updateState?.status === 'downloading'" class="config-row">
              <div class="provider-badge style-badge"><Sparkles :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ t('settings.about.found', { v: updateState.latestVersion }) }}</span></div>
                <div v-if="updateState.notes" class="config-sub">{{ updateState.notes }}</div>
                <div v-if="updateState.status === 'downloading' || updateDownloading" class="update-bar">
                  <div class="update-bar-fill" :style="{ width: `${updateProgress}%` }"></div>
                </div>
                <!-- 服务器手动模式：无 Watchtower，给出更新命令 -->
                <div v-if="!desktopBridge && serverUpdateMode === 'manual'" class="config-sub">
                  {{ t('settings.about.serverManualHint') }} <span class="mono">docker compose pull && docker compose up -d</span>
                </div>
              </div>
              <!-- 桌面版：下载更新包 -->
              <button v-if="desktopBridge" class="btn btn-primary btn-sm" :disabled="updateDownloading" @click="downloadUpdate">
                <Loader2 v-if="updateDownloading" :size="13" class="animate-spin" />
                <Download v-else :size="13" />
                {{ updateDownloading ? t('settings.about.downloading', { p: updateProgress }) : t('settings.about.download') }}
              </button>
              <!-- 服务器 + Watchtower：一键触发拉镜像重建 -->
              <button v-else-if="serverUpdateMode === 'watchtower'" class="btn btn-primary btn-sm" :disabled="updateApplying" @click="applyUpdate">
                <Loader2 v-if="updateApplying" :size="13" class="animate-spin" />
                <Download v-else :size="13" />
                {{ t('settings.about.serverApply') }}
              </button>
            </div>
            <div v-else-if="updateState?.status === 'downloaded'" class="config-row">
              <div class="provider-badge style-badge"><Download :size="15" /></div>
              <div class="config-main">
                <div class="config-line"><span class="config-name">{{ t('settings.about.ready') }}</span></div>
                <div class="config-sub">{{ t('settings.about.readyDesc') }}</div>
              </div>
              <button class="btn btn-primary btn-sm" :disabled="updateApplying" @click="applyUpdate">
                <Loader2 v-if="updateApplying" :size="13" class="animate-spin" />
                {{ t('settings.about.restartInstall') }}
              </button>
            </div>
            <div v-else-if="updateState?.status === 'error'" class="config-row">
              <div class="provider-badge style-badge"><RefreshCw :size="15" /></div>
              <div class="config-main">
                <div class="config-line">
                  <span class="config-name">
                    {{ updateState?.latestVersion ? (locale.startsWith('zh') ? '更新失败' : 'Update failed') : t('settings.about.checkFailed') }}
                  </span>
                </div>
                <div class="config-sub">{{ updateState.error }}</div>
              </div>
              <button class="btn btn-ghost btn-sm" @click="checkUpdate">{{ t('settings.about.retry') }}</button>
            </div>
            <p v-else class="config-empty">{{ t('settings.about.empty') }}</p>
          </section>
          <p v-if="desktopBridge" class="config-empty">{{ t('settings.about.note') }}</p>
          <p v-else class="config-empty">{{ t('settings.about.serverNote') }}</p>
        </div>

        <!-- ===== Agent 配置（左侧 tab 切换，Prompt 与 Skills 整合在同一 Agent 下） ===== -->
        <div v-else-if="tab === 'agents'" class="skills-layout">
          <!-- Agent 左侧 tab 列表 -->
          <aside class="skills-agent-list">
            <div class="assistant-float-switch-card">
              <span class="assistant-float-switch-label">{{ isZhUi ? '工作台悬浮助手' : 'Floating Assistant' }}</span>
              <button
                type="button"
                :class="['skill-toggle-btn', { on: floatingAssistantEnabled }]"
                :disabled="floatingAssistantSaving"
                :title="floatingAssistantEnabled ? (isZhUi ? '已开启悬浮：点击关闭隐藏' : 'Floating ON: click to hide') : (isZhUi ? '已关闭：点击开启悬浮' : 'Hidden: click to float')"
                @click="toggleFloatingAssistant(!floatingAssistantEnabled)"
              >
                <span class="skill-toggle-dot" />
                <span>{{ floatingAssistantEnabled ? (isZhUi ? '悬浮中' : 'ON') : (isZhUi ? '已关闭' : 'OFF') }}</span>
              </button>
            </div>
            <div class="skills-agent-title">{{ t('settings.skills.agentList') }}</div>
            <button
              v-for="a in agentDefs"
              :key="a.type"
              :class="['skills-agent-item', { active: selectedAgent === a.type }]"
              @click="selectAgent(a.type)"
            >
              <span class="agent-type-badge">{{ a.icon }}</span>
              <span class="skills-agent-label">{{ a.label }}</span>
              <span v-if="a.type === 'external_agents' && externalStatus?.skills?.length" class="skill-count-badge">
                {{ externalInstalledSkillCount }}/{{ externalStatus.skills.length }}
              </span>
              <span v-else-if="agentSkillCount(a.type) > 0" class="skill-count-badge">
                {{ agentEnabledSkillCount(a.type) }}/{{ agentSkillCount(a.type) }}
              </span>
            </button>
          </aside>

          <!-- 右侧主区域 -->
          <div class="settings-scroll skills-main">
            <div class="settings-head skills-head">
              <span class="agent-type-badge skills-head-badge">{{ selectedAgentIcon }}</span>
              <div class="skills-head-copy">
                <h2 class="settings-title">{{ selectedAgentLabel }}</h2>
                <div class="dim" style="font-size:12px;margin-top:2px;display:flex;align-items:center;gap:6px">
                  <template v-if="selectedAgent === 'external_agents'">
                    <span>{{ isZhUi ? '将工作台 .agents/skills 与全局 pds CLI 一键安装或更新到本机外部 AI Agent' : 'One-click install or update workbench .agents/skills and global pds CLI for external AI agents' }}</span>
                  </template>
                  <template v-else-if="selectedAgent === 'library'">
                    <span>{{ isZhUi ? '开启后，所有 Agent 与视觉提示词重写会按场景自动检索最适合的技能' : 'When enabled, Agents & VLM rewriters dynamically pick matching skills' }}</span>
                  </template>
                  <template v-else>
                    {{ selectedAgentType }}
                    <span v-if="getAgentCfg(selectedAgent) && !getAgentCfg(selectedAgent).is_default" class="tag tag-success">{{ t('settings.common.custom') }}</span>
                    <span v-else class="tag">{{ t('common.default') }}</span>
                  </template>
                </div>
              </div>
              <div v-if="selectedAgent === 'external_agents'" class="ml-auto" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <button class="btn btn-ghost btn-sm" :disabled="externalLoading || externalInstalling" @click="loadExternalSkillsStatus(true)">
                  <RefreshCw :size="13" :class="{ 'animate-spin': externalLoading }" />
                  {{ isZhUi ? '检查远程更新' : 'Check Updates' }}
                </button>
                <button class="btn btn-sm" :disabled="externalInstalling" @click="installExternalSkills('github')">
                  <Loader2 v-if="externalInstalling && externalInstallSource === 'github'" :size="13" class="animate-spin" />
                  <Download v-else :size="13" />
                  {{ isZhUi ? '从官方仓库拉取最新' : 'Update from GitHub' }}
                </button>
                <button class="btn btn-primary btn-sm" :disabled="externalInstalling" @click="installExternalSkills('bundled')">
                  <Loader2 v-if="externalInstalling && externalInstallSource === 'bundled'" :size="13" class="animate-spin" />
                  <Download v-else :size="13" />
                  {{ isZhUi ? '一键安装 / 更新（内置版）' : 'Install / Update (Bundled)' }}
                </button>
              </div>
              <div v-else-if="agentPane === 'skills' || selectedAgent === 'library'" class="ml-auto" style="display:flex;align-items:center;gap:8px">
                <input
                  v-if="selectedAgent === 'library'"
                  ref="zipInputRef"
                  type="file"
                  accept=".zip,application/zip"
                  style="display:none"
                  @change="onImportSkillZip"
                />
                <button
                  v-if="selectedAgent === 'library'"
                  class="btn btn-sm"
                  :disabled="importingZip"
                  @click="zipInputRef?.click()"
                >
                  <Loader2 v-if="importingZip" :size="13" class="animate-spin" />
                  <Upload v-else :size="13" />
                  {{ isZhUi ? '导入 Skill (.zip)' : 'Import Skill (.zip)' }}
                </button>
                <button class="btn btn-primary btn-sm" @click="startAddSkill">
                  <Plus :size="13" /> {{ t('settings.skills.add') }}
                </button>
              </div>
            </div>

            <!-- 外部 Agent 接管面板 -->
            <div v-if="selectedAgent === 'external_agents'" class="ext-agents-wrap">
              <div v-if="externalLoading && !externalStatus" class="card skills-empty">
                <Loader2 :size="22" class="animate-spin" style="margin:0 auto 10px;color:var(--accent)" />
                <div class="skills-empty-desc">{{ isZhUi ? '正在检测本机外部 Agent 与技能状态…' : 'Detecting external agents and skill status…' }}</div>
              </div>
              <template v-else-if="externalStatus">
                <!-- 全局 CLI 与命令行安装卡片 -->
                <section class="card ext-section">
                  <div class="ext-section-head">
                    <div class="ext-section-title">
                      <Terminal :size="14" style="color:var(--accent)" />
                      <span>{{ isZhUi ? '全局 pds CLI 与自动端口连接' : 'Global pds CLI & Runtime Discovery' }}</span>
                    </div>
                    <span :class="['tag', externalStatus.cli?.installed ? 'tag-success' : '']">
                      {{ externalStatus.cli?.installed ? (isZhUi ? 'CLI 已就绪' : 'CLI Ready') : (isZhUi ? '待安装' : 'Not Installed') }}
                    </span>
                  </div>
                  <div class="ext-cli-grid">
                    <div class="ext-cli-row">
                      <span class="ext-cli-label">{{ isZhUi ? 'CLI 可执行路径' : 'CLI Path' }}</span>
                      <code class="ext-cli-code mono">{{ externalStatus.cli?.pds_path }}</code>
                      <button type="button" class="btn btn-ghost btn-sm" @click="copyPlainText(externalStatus.cli?.pds_path, 'CLI 路径')">
                        <Copy :size="12" />
                      </button>
                    </div>
                    <div class="ext-cli-row">
                      <span class="ext-cli-label">{{ isZhUi ? '当前运行地址' : 'Active Runtime' }}</span>
                      <code class="ext-cli-code mono">{{ externalStatus.cli?.runtime_url || externalStatus.cli?.runtime_manifest_path }}</code>
                      <span class="tag">{{ isZhUi ? '自动发现端口' : 'Auto-discovered' }}</span>
                    </div>
                    <div class="ext-cli-row">
                      <span class="ext-cli-label">{{ isZhUi ? '命令行安装 (npx)' : 'CLI Install (npx)' }}</span>
                      <code class="ext-cli-code mono">{{ externalStatus.npx_command }}</code>
                      <button type="button" class="btn btn-ghost btn-sm" @click="copyPlainText(externalStatus.npx_command, 'npx 命令')">
                        <Copy :size="12" />
                      </button>
                    </div>
                  </div>
                </section>

                <!-- 目标外部 Agent 选择 -->
                <section class="card ext-section">
                  <div class="ext-section-head">
                    <div class="ext-section-title">
                      <Bot :size="14" style="color:var(--accent)" />
                      <span>{{ isZhUi ? '目标外部 Agent（勾选后点击上方按钮同步）' : 'Target External Agents' }}</span>
                    </div>
                    <span class="dim" style="font-size:11.5px">
                      {{ isZhUi ? `已勾选 ${selectedExternalAgents.length} 项` : `${selectedExternalAgents.length} selected` }}
                    </span>
                  </div>
                  <div class="ext-agent-grid">
                    <label
                      v-for="ag in externalStatus.agents"
                      :key="ag.id"
                      :class="['ext-agent-tile', { selected: ag.is_canonical || selectedExternalAgents.includes(ag.id), detected: ag.detected }]"
                    >
                      <input
                        type="checkbox"
                        :checked="ag.is_canonical || selectedExternalAgents.includes(ag.id)"
                        :disabled="ag.is_canonical"
                        @change="toggleExternalAgentSelection(ag.id)"
                      />
                      <div class="ext-agent-info">
                        <div class="ext-agent-name-row">
                          <span class="ext-agent-name">{{ ag.name }}</span>
                          <span v-if="ag.is_canonical" class="tag tag-accent">{{ isZhUi ? '基础源' : 'Canonical' }}</span>
                          <span v-else-if="ag.detected" class="tag tag-success">{{ isZhUi ? '已检测到' : 'Detected' }}</span>
                        </div>
                        <div class="ext-agent-path mono">{{ ag.skills_dir }}</div>
                        <div class="ext-agent-state">
                          <span v-if="ag.up_to_date" class="ext-state-ok">{{ isZhUi ? `已同步 (${ag.installed_count}/${ag.total_skills})` : `Up to date (${ag.installed_count}/${ag.total_skills})` }}</span>
                          <span v-else-if="ag.installed_count > 0" class="ext-state-warn">{{ isZhUi ? `待更新 (${ag.installed_count}/${ag.total_skills})` : `Update available (${ag.installed_count}/${ag.total_skills})` }}</span>
                          <span v-else class="dim">{{ isZhUi ? '未安装' : 'Not installed' }}</span>
                        </div>
                      </div>
                    </label>
                  </div>
                </section>

                <!-- 工作台 .agents/skills 列表 -->
                <section class="card ext-section">
                  <div class="ext-section-head">
                    <div class="ext-section-title">
                      <FileText :size="14" style="color:var(--accent)" />
                      <span>{{ isZhUi ? `工作台 .agents/skills 技能清单（${externalStatus.skills.length}）` : `Workbench .agents/skills (${externalStatus.skills.length})` }}</span>
                    </div>
                    <span v-if="externalStatus.remote?.checked && externalStatus.remote?.reachable" class="tag tag-success">
                      {{ isZhUi
                        ? `远程仓库已比对${externalStatus.remote.pack_version ? ` · v${externalStatus.remote.pack_version}` : ''}`
                        : `Remote synced${externalStatus.remote.pack_version ? ` · v${externalStatus.remote.pack_version}` : ''}` }}
                    </span>
                    <span v-else-if="externalStatus.remote?.checked && !externalStatus.remote?.reachable" class="tag" :title="externalStatus.remote?.error || ''">
                      {{ isZhUi ? '远程仓库未连接 · 仅比对内置版本' : 'Remote offline · bundled only' }}
                    </span>
                  </div>
                  <div class="ext-skill-list">
                    <div v-for="sk in externalStatus.skills" :key="sk.slug" class="ext-skill-row">
                      <div style="flex:1;min-width:0">
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                          <span style="font-weight:600;font-size:13px">{{ sk.name }}</span>
                          <span class="tag mono" style="font-size:10.5px">{{ sk.slug }}</span>
                          <span v-if="sk.installed_version" class="tag mono" style="font-size:10.5px">
                            {{ isZhUi ? `本地 v${sk.installed_version}` : `Local v${sk.installed_version}` }}
                          </span>
                          <span v-if="sk.remote_version" class="tag mono" style="font-size:10.5px">
                            {{ isZhUi ? `远程 v${sk.remote_version}` : `Remote v${sk.remote_version}` }}
                          </span>
                          <span v-else-if="sk.bundled_version" class="tag mono" style="font-size:10.5px">
                            {{ isZhUi ? `内置 v${sk.bundled_version}` : `Bundled v${sk.bundled_version}` }}
                          </span>
                          <span class="dim" style="font-size:11px">{{ isZhUi ? `${sk.file_count} 个文件` : `${sk.file_count} files` }}</span>
                        </div>
                        <div class="dim" style="font-size:11.5px;margin-top:3px;line-height:1.5">{{ sk.description }}</div>
                      </div>
                      <span v-if="sk.status === 'up_to_date'" class="tag tag-success">
                        {{ isZhUi
                          ? `最新${sk.installed_version ? ` v${sk.installed_version}` : ''}`
                          : `Up to date${sk.installed_version ? ` v${sk.installed_version}` : ''}` }}
                      </span>
                      <span v-else-if="sk.status === 'update_available'" class="tag tag-accent">
                        {{ isZhUi
                          ? `有更新${sk.target_version ? ` → v${sk.target_version}` : ''}`
                          : `Update${sk.target_version ? ` → v${sk.target_version}` : ''}` }}
                      </span>
                      <span v-else class="tag">{{ isZhUi ? '未安装' : 'Not installed' }}</span>
                    </div>
                  </div>
                </section>
              </template>
            </div>

            <!-- Prompt 面板（子 tab 作为卡片头，与卡片同宽对齐；全局扩展技能库隐藏 Prompt 面板） -->
            <div v-else-if="selectedAgent !== 'library' && agentPane === 'prompt'" class="card agent-card">
              <div class="agent-pane-tabs">
                <div class="agent-pane-tabs-nav">
                  <button :class="['agent-pane-tab', { active: agentPane === 'prompt' }]" @click="agentPane = 'prompt'">System Prompt</button>
                  <button :class="['agent-pane-tab', { active: agentPane === 'skills' }]" @click="agentPane = 'skills'">
                    Skills<template v-if="agentSkillCount(selectedAgent) > 0"> ({{ agentSkillCount(selectedAgent) }})</template>
                  </button>
                </div>
                <span class="agent-lang-follow dim">
                  {{ t('settings.agents.followContentLang', { lang: contentLangLabel }) }}
                </span>
              </div>
              <div class="agent-card-body">
                <label class="field">
                  <span class="field-label">System Prompt <span class="dim">({{ t('settings.agents.promptHint', { file: promptFileName }) }})</span>
                    <span v-if="agentPromptFallback" class="tag agent-fallback-tag">{{ t('settings.agents.langFallback') }}</span>
                  </span>
                  <textarea v-model="agentForm.system_prompt" class="textarea agent-prompt-input" rows="16" :placeholder="t('settings.agents.promptPlaceholder')" />
                </label>
                <div class="agent-card-foot">
                  <button class="btn btn-ghost btn-sm" @click="resetAgentPrompt(selectedAgent)">{{ t('settings.agents.reset') }}</button>
                  <span v-if="agentSaved === selectedAgent" class="tag tag-success" style="margin-left:8px">
                    <Check :size="10" /> {{ t('common.saved') }}
                  </span>
                  <button class="btn btn-primary btn-sm ml-auto" :disabled="agentSaving" @click="saveAgentCfg(selectedAgent)">
                    <Loader2 v-if="agentSaving" :size="12" class="animate-spin" />
                    {{ t('common.save') }}
                  </button>
                </div>
              </div>
            </div>

            <!-- Skills 面板（子 tab 同为卡片头） -->
            <template v-else>
              <div v-if="selectedAgent !== 'library'" class="agent-pane-tabs-wrap card">
                <div class="agent-pane-tabs">
                  <div class="agent-pane-tabs-nav">
                    <button :class="['agent-pane-tab', { active: agentPane === 'prompt' }]" @click="agentPane = 'prompt'">System Prompt</button>
                    <button :class="['agent-pane-tab', { active: agentPane === 'skills' }]" @click="agentPane = 'skills'">
                      Skills<template v-if="agentSkillCount(selectedAgent) > 0"> ({{ agentEnabledSkillCount(selectedAgent) }}/{{ agentSkillCount(selectedAgent) }})</template>
                    </button>
                  </div>
                  <span class="agent-lang-follow dim">
                    {{ t('settings.agents.followContentLang', { lang: contentLangLabel }) }}
                  </span>
                </div>
              </div>
              <p class="settings-desc" style="margin-top:0">
                {{ selectedAgent === 'library'
                  ? (isZhUi ? '支持一键导入 .zip 技能包（保留全部 references 参考库）。关闭后的技能不会暴露给任何 Agent 或视觉提示词重写流程。' : 'Import .zip skill packs with full references. Disabled skills are hidden from all Agents and VLM rewriters.')
                  : t('settings.skills.desc') }}
              </p>

              <!-- 无 skill 提示 -->
              <div v-if="!currentSkills.length" class="card skills-empty">
                <div class="skills-empty-icon">
                  <FileText :size="24" />
                </div>
                <div class="skills-empty-title">{{ t('settings.skills.emptyTitle') }}</div>
                <div class="skills-empty-desc">{{ t('settings.skills.emptyDesc') }}</div>
              </div>

              <!-- Skill 列表 -->
              <div class="skill-list" v-else>
                <div v-for="s in currentSkills" :key="s.id" :class="['card', 'skill-card', { 'is-disabled': s.enabled === false }]">
                  <div class="skill-card-head" @click="toggleSkillEdit(s.id)">
                    <FileText :size="14" :style="{ color: s.enabled === false ? 'var(--text-3)' : 'var(--accent)', flexShrink: 0 }" />
                    <div style="flex:1;min-width:0">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <span style="font-weight:600;font-size:13px">{{ s.name }}</span>
                        <span v-if="s.reference_count > 0" class="tag" style="font-size:10px">
                          {{ isZhUi ? `${s.reference_count} 份参考文档` : `${s.reference_count} refs` }}
                        </span>
                      </div>
                      <div class="dim" style="font-size:11px;margin-top:2px">{{ s.description }}</div>
                      <div v-if="s.trigger_words?.length" class="skill-meta-row">
                        <span v-for="tw in s.trigger_words.slice(0, 6)" :key="tw" class="skill-trigger-chip">{{ tw }}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      :class="['skill-toggle-btn', { on: s.enabled !== false }]"
                      :disabled="!!togglingSkillIds[s.id]"
                      :title="s.enabled !== false ? (isZhUi ? '已开启：点击关闭' : 'Enabled: click to disable') : (isZhUi ? '已关闭：点击开启' : 'Disabled: click to enable')"
                      @click.stop="toggleSkillEnabled(s)"
                    >
                      <span class="skill-toggle-dot" />
                      <span>{{ s.enabled !== false ? (isZhUi ? '已开启' : 'ON') : (isZhUi ? '已关闭' : 'OFF') }}</span>
                    </button>
                    <button class="btn btn-danger btn-icon btn-sm" style="margin-right:4px" @click.stop="skillToDelete = s.id">
                      <Trash2 :size="13" />
                    </button>
                    <ChevronDown :size="14" :style="{ transform: editingSkill === s.id ? 'rotate(180deg)' : '', transition: '0.2s' }" />
                  </div>
                  <div v-if="editingSkill === s.id" class="skill-card-body">
                    <div v-if="s.reference_files?.length" class="skill-refs-box">
                      <div class="skill-refs-head">
                        <span>{{ isZhUi ? `参考子文档（${s.reference_files.length}）— 点击预览` : `Reference Docs (${s.reference_files.length}) — click to preview` }}</span>
                        <button
                          v-if="previewRefPath"
                          type="button"
                          class="btn btn-ghost btn-sm"
                          style="height:22px;padding:0 8px;font-size:11px"
                          @click="previewRefPath = ''; previewRefContent = ''"
                        >
                          {{ isZhUi ? '收起预览' : 'Close' }}
                        </button>
                      </div>
                      <div class="skill-refs-chips">
                        <button
                          v-for="rf in s.reference_files"
                          :key="rf"
                          type="button"
                          :class="['skill-ref-chip', { active: previewRefPath === rf }]"
                          @click="openSkillRef(s.id, rf)"
                        >
                          {{ rf.replace(/^references\//, '') }}
                        </button>
                      </div>
                      <div v-if="previewRefLoading" class="dim" style="font-size:11px;margin-top:6px">{{ isZhUi ? '正在读取参考文档…' : 'Loading reference…' }}</div>
                      <pre v-else-if="previewRefContent" class="skill-ref-preview mono">{{ previewRefContent }}</pre>
                    </div>
                    <textarea
                      v-model="skillContent"
                      class="textarea mono skill-content-input"
                      rows="20"
                      style="font-size:12px;line-height:1.6"
                      :placeholder="t('settings.skills.contentPlaceholder')"
                    />
                    <div class="skill-card-foot">
                      <span class="dim" style="font-size:11px">skills/{{ s.id }}/{{ skillFileName }}</span>
                      <span v-if="skillContentFallback" class="tag agent-fallback-tag">{{ t('settings.agents.langFallback') }}</span>
                      <span v-if="skillSaved === s.id" class="tag tag-success" style="margin-left:8px">
                        <Check :size="10" /> {{ t('common.saved') }}
                      </span>
                      <button class="btn btn-primary btn-sm ml-auto" :disabled="skillSaving" @click="saveSkill(s.id)">
                        <Loader2 v-if="skillSaving" :size="12" class="animate-spin" />
                        {{ t('common.save') }}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- AI Config Dialog -->
    <div v-if="cfgDialog" class="overlay" @click.self="cfgDialog = false">
      <form class="dialog config-dialog" @submit.prevent="saveCfg">
        <div class="dialog-head">
          <div>
            <div class="dialog-title">{{ cfgEditId ? t('settings.cfg.editTitle') : t('settings.cfg.addTitle', { type: serviceMeta[cfgForm.service_type].label }) }}</div>
            <div class="dialog-sub">{{ t('settings.cfg.sub') }}</div>
          </div>
          <span class="tag tag-accent ml-auto">{{ serviceMeta[cfgForm.service_type].label }}</span>
        </div>
        <div class="dialog-body config-dialog-body">
          <div class="preset-picker">
            <button
              v-for="preset in presetsByType(cfgForm.service_type)"
              :key="`${cfgForm.service_type}-${preset.key}`"
              type="button"
              class="preset-pill"
              @click="applyProviderPreset(cfgForm.service_type, preset.key)"
            >
              {{ preset.label }}
            </button>
          </div>
          <label class="field">
            <span class="field-label">{{ t('settings.cfg.name') }}</span>
            <input v-model="cfgForm.name" class="input" :placeholder="t('settings.cfg.namePlaceholder')" />
          </label>
          <label class="field"><span class="field-label">{{ t('settings.cfg.provider') }}</span>
            <BaseSelect v-model="cfgForm.provider" :options="providerSelectOptions" :placeholder="t('settings.cfg.providerPlaceholder')" searchable />
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.cfg.priority') }}</span>
            <input v-model.number="cfgForm.priority" class="input" type="number" min="0" max="999" />
            <span class="field-hint">{{ t('settings.cfg.priorityHint') }}</span>
          </label>
          <label class="field">
            <span class="field-label">API Key</span>
            <input v-model="cfgForm.api_key" class="input" type="password" :placeholder="cfgForm.api_key_masked ? `${cfgForm.api_key_masked} (留空保持原密钥)` : 'sk-...'" />
          </label>
          <label class="field"><span class="field-label">Base URL</span><input v-model="cfgForm.base_url" class="input" placeholder="https://..." /></label>
          <div class="field">
            <span class="field-label">{{ t('settings.cfg.models') }}</span>
            <div v-if="cfgForm.models.length" class="model-chips">
              <span
                v-for="(m, i) in cfgForm.models" :key="`${m}-${i}`"
                :class="['model-chip', { 'is-default': i === 0 }]"
                :title="t('settings.cfg.modelChipHint')"
                @click="pinModelTop(i)"
              >
                {{ m }}<em v-if="i === 0">{{ t('common.default') }}</em>
                <button type="button" class="model-chip-x" :title="t('common.delete')" @click.stop="removeModel(i)"><X :size="11" /></button>
              </span>
            </div>
            <div class="model-add-row">
              <input
                v-model="modelInput" class="input" :placeholder="t('settings.cfg.modelPlaceholder')"
                @keydown.enter.prevent="addModel"
                @paste="onModelPaste"
              />
              <button type="button" class="btn btn-sm" :disabled="!modelInput.trim()" @click="addModel">{{ t('common.add') }}</button>
            </div>
            <span class="field-hint">{{ t('settings.cfg.modelsHint') }}</span>
          </div>
          <label v-if="cfgForm.service_type === 'text'" class="field">
            <span class="field-label">Temperature <span class="dim">({{ t('settings.cfg.tempHint') }})</span></span>
            <input v-model="cfgForm.temperature" class="input" type="number" step="0.1" min="0" max="2" :placeholder="t('settings.cfg.tempPlaceholder')" />
            <span class="field-hint">{{ t('settings.cfg.tempNote') }}</span>
          </label>
          <div v-if="cfgTestResult" class="test-result" :class="{ ok: cfgTestResult.reachable, bad: !cfgTestResult.reachable }">
            <div class="test-result-head">
              <span class="tag" :class="cfgTestResult.reachable ? 'tag-success' : 'tag-error'">{{ cfgTestResult.status || 'ERROR' }}</span>
              <span>{{ cfgTestResult.message }}</span>
            </div>
            <div class="mono test-result-url">{{ cfgTestResult.method }} {{ cfgTestResult.url }}</div>
            <div v-if="cfgTestResult.response_preview" class="mono test-result-preview">{{ cfgTestResult.response_preview }}</div>
          </div>
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn btn-ghost test-draft-btn" :disabled="cfgTesting" @click="testDraftCfg">
            <Loader2 v-if="cfgTesting" :size="12" class="animate-spin" />
            <span v-else>{{ t('settings.cfg.test') }}</span>
          </button>
          <button type="button" class="btn" @click="cfgDialog = false">{{ t('common.cancel') }}</button>
          <button type="submit" class="btn btn-primary">{{ t('common.save') }}</button>
        </div>
      </form>
    </div>

    <!-- Add Skill Dialog -->
    <div v-if="addSkillDialog" class="overlay" @click.self="!creatingSkill && (addSkillDialog = false)">
      <form class="dialog skill-dialog" @submit.prevent="confirmAddSkill">
        <div class="dialog-head">
          <div class="dialog-title">{{ t('settings.skills.addTitle', { agent: selectedAgentLabel }) }}</div>
        </div>
        <div class="dialog-body skill-dialog-body">
          <label class="field">
            <span class="field-label">{{ t('settings.skills.dirName') }} <span class="dim">({{ t('settings.skills.dirNameHint') }})</span></span>
            <input v-model="newSkillForm.id" class="input mono" :placeholder="t('settings.skills.dirNamePlaceholder')" :disabled="creatingSkill" />
            <span v-if="skillIdError" class="field-hint skill-id-error">{{ skillIdError }}</span>
            <span v-else-if="normalizedSkillSegment" class="field-hint mono">
              skills/{{ skillDirOf(selectedAgent) }}/{{ normalizedSkillSegment }}/SKILL.md
            </span>
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.skills.name') }}</span>
            <input v-model="newSkillForm.name" class="input" :placeholder="t('settings.skills.namePlaceholder')" :disabled="creatingSkill" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.skills.description') }}</span>
            <input v-model="newSkillForm.description" class="input" :placeholder="t('settings.skills.descPlaceholder')" :disabled="creatingSkill" />
          </label>
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn" :disabled="creatingSkill" @click="addSkillDialog = false">{{ t('common.cancel') }}</button>
          <button type="submit" class="btn btn-primary" :disabled="creatingSkill || !normalizedSkillSegment || !!skillIdError">
            <Loader2 v-if="creatingSkill" :size="12" class="animate-spin" />
            {{ t('settings.skills.create') }}
          </button>
        </div>
      </form>
    </div>

    <!-- Style Preset Dialog -->
    <div v-if="styleDialog" class="overlay" @click.self="styleDialog = false">
      <form class="dialog config-dialog" @submit.prevent="saveStyle">
        <div class="dialog-head">
          <div>
            <div class="dialog-title">{{ styleEditId ? t('settings.styleDialog.editTitle') : t('settings.styleDialog.addTitle') }}</div>
            <div class="dialog-sub">{{ t('settings.styleDialog.sub') }}</div>
          </div>
          <span class="tag tag-accent ml-auto"><Palette :size="12" /> {{ t('settings.styleDialog.tag') }}</span>
        </div>
        <div class="dialog-body config-dialog-body">
          <label class="field">
            <span class="field-label">{{ t('settings.styleDialog.name') }} <span class="required">*</span></span>
            <input v-model="styleForm.name" class="input" :placeholder="t('settings.styleDialog.namePlaceholder')" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.styleDialog.key') }} <span class="required">*</span></span>
            <input v-model="styleForm.value" class="input mono" :placeholder="t('settings.styleDialog.keyPlaceholder')" :disabled="!!styleEditId" />
            <span class="field-hint">{{ t('settings.styleDialog.keyHint') }}</span>
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.styleDialog.prompt') }} <span class="required">*</span></span>
            <textarea v-model="styleForm.prompt" class="textarea" rows="3" :placeholder="t('settings.styleDialog.promptPlaceholder')"></textarea>
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.styleDialog.description') }}</span>
            <input v-model="styleForm.description" class="input" :placeholder="t('settings.styleDialog.descPlaceholder')" />
          </label>
          <label class="field">
            <span class="field-label">{{ t('settings.styleDialog.sort') }}</span>
            <input v-model.number="styleForm.sort_order" class="input" type="number" min="0" max="999" />
          </label>
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn" @click="styleDialog = false">{{ t('common.cancel') }}</button>
          <button type="submit" class="btn btn-primary">{{ t('common.save') }}</button>
        </div>
      </form>
    </div>
    <!-- 迁移确认（自建 dialog：ConfirmDialog 的删除语义/Enter 快捷键不合此处） -->
    <div v-if="migrateDialog" class="overlay" @click.self="!migrating && (migrateDialog = false)">
      <form class="dialog" @submit.prevent="startMigrate">
        <div class="dialog-head"><span class="dialog-title">{{ t('settings.migrate.title') }}</span></div>
        <div class="dialog-body">
          <div class="field">
            <span class="field-label">{{ t('settings.migrate.newDir') }}</span>
            <div class="input mono" style="word-break: break-all">{{ migrateTarget }}</div>
          </div>
          <div class="field">
            <span class="field-label">{{ t('settings.migrate.dataToMove') }}</span>
            <div class="field-hint">
              {{ t('settings.migrate.sizeNote', { size: formatBytes(storageInfo?.usage?.total || 0) }) }}<template v-if="migrateTargetFree != null">{{ t('settings.migrate.freeNote', { size: formatBytes(migrateTargetFree) }) }}</template>
            </div>
          </div>
          <label class="field" style="display:flex; align-items:center; gap:8px; cursor:pointer">
            <input v-model="migrateFiles" type="checkbox" :disabled="migrating" />
            <span class="field-label" style="margin:0">{{ t('settings.migrate.moveFiles') }}</span>
          </label>
          <p v-if="!migrateFiles" class="field-hint migrate-warn">{{ t('settings.migrate.emptyWarn') }}</p>
          <p class="field-hint">{{ t('settings.migrate.note') }}</p>
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn" :disabled="migrating" @click="migrateDialog = false">{{ t('common.cancel') }}</button>
          <button type="submit" class="btn btn-primary" :disabled="migrating">
            <Loader2 v-if="migrating" :size="12" class="animate-spin" />
            {{ t('settings.migrate.start') }}
          </button>
        </div>
      </form>
    </div>
    <ConfirmDialog
      :open="!!styleToDelete"
      :title="t('settings.styleDelete.title')"
      :message="t('settings.styleDelete.message', { name: styleToDelete?.name })"
      :loading="deletingStyle"
      @confirm="confirmDelStyle"
      @cancel="styleToDelete = null"
    />
    <ConfirmDialog
      :open="!!skillToDelete"
      :title="t('settings.skillDelete.title')"
      :message="t('settings.skillDelete.message', { id: skillToDelete })"
      :loading="deletingSkill"
      @confirm="confirmDelSkill"
      @cancel="skillToDelete = null"
    />
  </div>
</template>

<script setup>
import { Plus, Pencil, Trash2, FileText, ChevronDown, Check, Loader2, Bot, Cpu, Sparkles, Palette, ExternalLink, Star, HardDrive, Database, RefreshCw, Download, Upload, Languages, SunMoon, X, Music, Play, Pause, AudioLines, Zap, Copy, Terminal } from 'lucide-vue-next'
import BaseSelect from '~/components/BaseSelect.vue'
import StorageGcCard from '~/components/StorageGcCard.vue'
import MediaRelayCard from '~/components/MediaRelayCard.vue'
import VolcengineArkAssetCard from '~/components/VolcengineArkAssetCard.vue'
import { toast } from 'vue-sonner'
import { toastError } from '~/composables/useToast'
import { useI18n } from 'vue-i18n'
import { aiConfigAPI, dramaAPI, promptAPI, skillsAPI, storageAPI, stylePresetAPI, settingsAPI, serverUpdateAPI, timelineAPI, voiceLibraryAPI } from '~/composables/useApi'
import { useDesktopBridge } from '~/composables/useDesktopBridge'
import { useAppUpdater } from '~/composables/useAppUpdater'
import { useMigrateState } from '~/composables/useMigrateState'
import { useTheme } from '~/composables/useTheme'
import { useFloatingAssistant } from '~/composables/useFloatingAssistant'
import { providerIconUrl, modelIconUrl } from '~/composables/useProviderIcon'
import { useFiremuxPricing } from '~/composables/useFiremuxPricing'
import { startTour, autoTour } from '~/composables/useTour'
import { UI_LOCALES, setUiLocale } from '~/composables/i18n'
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const { t, locale } = useI18n()
const { ensureFiremuxPricing, isFiremuxConfig, isTokensatuConfig, formatFiremuxUnitBadge } = useFiremuxPricing()

const showBrandImage = ref(true)
const tab = ref('ai')
const baseTabs = computed(() => [
  { id: 'ai', label: t('settings.tabs.ai'), icon: Cpu },
  { id: 'general', label: t('settings.tabs.general'), icon: Languages },
  { id: 'styles', label: t('settings.tabs.styles'), icon: Palette },
  { id: 'bgm', label: t('settings.tabs.bgm'), icon: Music },
  { id: 'agents', label: t('settings.tabs.agents'), icon: Bot },
  { id: 'storage', label: t('settings.tabs.storage'), icon: HardDrive },
  { id: 'about', label: t('settings.tabs.about'), icon: RefreshCw },
])

// ===== AI Service Configs =====
const cfgs = ref([])
const cfgDialog = ref(false)
const cfgEditId = ref(null)
const cfgTesting = ref(false)
const cfgTestResult = ref(null)
const huobaoApiKey = ref('')
const huobaoSaving = ref(false)
const tokensatuApiKey = ref('')
const tokensatuSaving = ref(false)
const tuotuTesting = ref(false)
const tuotuProbeResult = ref(null)
const TOKENSATU_BASE_URL = 'https://tokensatu.cn'
// 火宝节点选择：默认跟随界面语言（中文→国内 .cn，其他→国外 .com），加载已有配置时自动对齐当前节点；用户手动切换后生效
const huobaoRegion = ref(locale.value?.startsWith('zh') ? 'cn' : 'com')
const huobaoRegionTouched = ref(false)
function selectHuobaoRegion(region) {
  huobaoRegion.value = region
  huobaoRegionTouched.value = true
}
const huobaoSiteUrl = computed(() => `https://api.firemux.${huobaoRegion.value}`)
const cfgForm = reactive({ name: '', provider: '', api_key: '', base_url: '', models: [], service_type: 'text', priority: 0, temperature: '' })
// 模型标签编辑器：首位即默认模型；输入框支持回车添加、逗号/换行批量粘贴
const modelInput = ref('')
function addModel() {
  const names = modelInput.value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean)
  for (const n of names) if (!cfgForm.models.includes(n)) cfgForm.models.push(n)
  modelInput.value = ''
}
function onModelPaste(e) {
  const text = e.clipboardData?.getData('text') || ''
  if (!/[,，\n]/.test(text)) return // 单模型走默认粘贴
  e.preventDefault()
  for (const n of text.split(/[,，\n]/).map(s => s.trim()).filter(Boolean)) {
    if (!cfgForm.models.includes(n)) cfgForm.models.push(n)
  }
}
function removeModel(i) { cfgForm.models.splice(i, 1) }
function pinModelTop(i) {
  if (i <= 0) return
  const [m] = cfgForm.models.splice(i, 1)
  cfgForm.models.unshift(m)
}
// 服务类型 label/desc 渲染时求值（语言切换即时生效），type 为逻辑值
const serviceTypes = computed(() => [
  { type: 'text', label: t('common.serviceType.text') },
  { type: 'image', label: t('common.serviceType.image') },
  { type: 'video', label: t('common.serviceType.video') },
  { type: 'audio', label: t('common.serviceType.audio') },
  { type: 'tts', label: t('common.serviceType.tts') },
  { type: 'music', label: t('common.serviceType.music') },
])
const providers = ['gemini', 'openai', 'anthropic', 'volcengine', 'minimax', 'aliyun', 'mimo', 'suno']
const providerSelectOptions = computed(() => providers.map(p => ({ label: p, value: p })))
const serviceMeta = computed(() => ({
  text: { label: t('common.serviceType.text'), desc: t('settings.ai.meta.text') },
  image: { label: t('common.serviceType.image'), desc: t('settings.ai.meta.image') },
  video: { label: t('common.serviceType.video'), desc: t('settings.ai.meta.video') },
  audio: { label: t('common.serviceType.audio'), desc: t('settings.ai.meta.audio') },
  tts: { label: t('common.serviceType.tts'), desc: t('settings.ai.meta.tts') },
  music: { label: t('common.serviceType.music'), desc: t('settings.ai.meta.music') },
}))
const providerPresets = {
  text: {
    openai: {
      label: 'OpenAI 官方',
      baseUrl: 'https://api.openai.com',
      models: ['deepseek-flash', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-terra', 'deepseek-v4-pro', 'deepseek-v4-flash'],
    },
    gemini: {
      label: 'Gemini 官方',
      baseUrl: 'https://generativelanguage.googleapis.com',
      models: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview'],
    },
    anthropic: {
      label: 'Claude 官方',
      baseUrl: 'https://api.anthropic.com',
      models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-1'],
    },
  },
  image: {
    openai: {
      label: 'OpenAI 官方',
      baseUrl: 'https://api.openai.com',
      models: ['gpt-image-2.5-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2'],
    },
    gemini: {
      label: 'Gemini 官方',
      baseUrl: 'https://generativelanguage.googleapis.com',
      models: ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'],
    },
    volcengine: {
      label: 'Seedream 官方',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      models: ['doubao-seedream-5-5-261028', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-5-0-flash-260915', 'doubao-seedream-5-0-260128'],
    },
  },
  video: {
    minimax: {
      label: 'MiniMax H3 官方',
      baseUrl: 'https://api.minimaxi.com',
      models: ['MiniMax-H3', 'MiniMax-H3-Max'],
    },
    volcengine: {
      label: 'Seedance 2.6 / 2.5 / 2.0 官方',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      models: ['doubao-seedance-2-6-flash-261215', 'doubao-seedance-2-6-261215', 'doubao-seedance-2-5-flash-261115', 'doubao-seedance-2-5-260628', 'doubao-seedance-2-0-mini-260615', 'doubao-seedance-2-0-fast-260128', 'doubao-seedance-2-0-260128'],
    },
    aliyun: {
      label: '阿里云百炼 HappyWan / Wan 3.0',
      baseUrl: 'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com',
      models: ['happywan', 'happywan-prime', 'wan3.0-video', 'wan3.0-video-prime'],
    },
  },
  audio: {
    volcengine: {
      label: '火山方舟 · Seed Audio 1.5 官方直连',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      models: ['doubao-seed-audio-1-5-261128'],
    },
    openai: {
      label: 'OpenAI 兼容音频中转 (/v1/audio/speech)',
      baseUrl: TOKENSATU_BASE_URL,
      models: ['doubao-seed-audio-1-5-261128'],
    },
  },
  tts: {
    volcengine: {
      label: '火山方舟 · Seed Audio 1.5',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      models: ['doubao-seed-audio-1-5-261128'],
    },
    mimo: {
      label: '小米 MiMo VoiceDesign',
      baseUrl: 'https://api.xiaomimimo.com',
      models: ['mimo-v2.5-tts-voicedesign'],
    },
    minimax: {
      label: 'MiniMax 音色设计',
      baseUrl: 'https://api.minimaxi.com',
      models: ['speech-02-hd', 'speech-02-turbo'],
    },
    openai: {
      label: 'OpenAI Audio TTS',
      baseUrl: 'https://api.openai.com',
      models: ['gpt-4o-mini-tts', 'tts-1-hd'],
    },
  },
  music: {
    volcengine: {
      label: '火山方舟 · Seed Audio 1.5',
      baseUrl: 'https://ark.cn-beijing.volces.com',
      models: ['doubao-seed-audio-1-5-261128'],
    },
    minimax: {
      label: 'MiniMax Music',
      baseUrl: 'https://api.minimaxi.com',
      models: ['music-1.5', 'music-01'],
    },
    suno: {
      label: 'Suno 音乐生成',
      baseUrl: 'https://api.suno.ai',
      models: ['chirp-v4', 'chirp-v3-5'],
    },
    openai: {
      label: 'OpenAI 兼容音乐端点',
      baseUrl: 'https://api.openai.com',
      models: ['gpt-4o-audio-preview'],
    },
  },
}
const huobaoQuickConfigs = computed(() => {
  const base = huobaoSiteUrl.value
  return [
    { service_type: 'text', provider: 'openai', name: '默认文本服务 · OpenAI', base_url: base, model: ['deepseek-flash', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-terra', 'deepseek-v4-pro', 'deepseek-v4-flash', 'kimi-k3.1-pro'], priority: 103 },
    { service_type: 'text', provider: 'gemini', name: '默认文本服务 · Gemini', base_url: base, model: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview'], priority: 102 },
    { service_type: 'text', provider: 'anthropic', name: '默认文本服务 · Claude', base_url: base, model: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-1'], priority: 101 },
    { service_type: 'image', provider: 'openai', name: '默认图片服务 · OpenAI', base_url: base, model: ['gpt-image-2.5-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2'], priority: 100 },
    { service_type: 'image', provider: 'gemini', name: '默认图片服务 · Gemini', base_url: base, model: ['gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'], priority: 99 },
    { service_type: 'image', provider: 'volcengine', name: '默认图片服务 · Seedream', base_url: `${base}/volcengine`, model: ['doubao-seedream-5-5-261028', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-5-0-flash-260915', 'doubao-seedream-5-0-260128'], priority: 98 },
    { service_type: 'video', provider: 'minimax', name: '默认视频服务 · MiniMax', base_url: `${base}/minimax`, model: ['MiniMax-H3', 'MiniMax-H3-Max'], priority: 99 },
    { service_type: 'video', provider: 'volcengine', name: '默认视频服务 · Seedance', base_url: `${base}/volcengine`, model: ['doubao-seedance-2-6-flash-261215', 'doubao-seedance-2-6-261215', 'doubao-seedance-2-5-flash-261115', 'doubao-seedance-2-5-260628', 'doubao-seedance-2-0-mini-260615', 'doubao-seedance-2-0-fast-260128', 'doubao-seedance-2-0-260128'], priority: 98 },
    { service_type: 'video', provider: 'aliyun', name: '默认视频服务 · Wan 3.0', base_url: `${base}/qwen`, model: ['wan3.0-video', 'wan3.0-video-prime'], priority: 97 },
  ]
})
const tokensatuQuickConfigs = [
  {
    service_type: 'text',
    provider: 'openai',
    name: '拓途办公 · 文本与多模态',
    base_url: TOKENSATU_BASE_URL,
    model: ['deepseek-v4-pro', 'qwen4-max', 'deepseek-v4.1-flash', 'qwen3.8-max-0902', 'deepseek-v4-pro-0813', 'deepseek-v4.1-flash-1017', 'qwen3.5-omni-plus', 'qwen3.8-omni-flash', 'qwen3.7-max-2026-06-08', 'qwen3.7-plus-2026-05-26'],
    priority: 203,
  },
  {
    service_type: 'image',
    provider: 'openai',
    name: '拓途办公 · Seedream 图像生成',
    base_url: TOKENSATU_BASE_URL,
    model: ['seedream-5-0-pro-260628', 'seedream-5-0-flash-260915'],
    priority: 202,
  },
  {
    service_type: 'video',
    provider: 'openai',
    name: '拓途办公 · HappyWan & Seedance 视频生成',
    base_url: TOKENSATU_BASE_URL,
    model: ['happywan', 'happywan-prime', 'minimaxh3', 'wan3.0-video-prime', 'wan3.0-video', 'seedance-2-6-flash-261215', 'seedance-2-6-261215', 'seedance-2-5-260628', 'seedance-2-0-fast-260128', 'seedance-2-0-260128', 'seedance-2-0-mini-260615'],
    priority: 201,
  },
  {
    service_type: 'audio',
    provider: 'openai',
    name: '拓途办公 · SeedAudio & DramaDub 音频译制',
    base_url: TOKENSATU_BASE_URL,
    model: ['doubao-seed-audio-1-5-261128', 'dramadub'],
    priority: 200,
  },
]
const existingTokensatuDonor = computed(() =>
  cfgs.value.find(c => isTokensatuConfig(c) && (c.has_api_key || c.api_key)) || null
)
const tokensatuTotalModels = tokensatuQuickConfigs.reduce((sum, q) => sum + q.model.length, 0)
const customCfgs = computed(() => cfgs.value.filter(c => !isTokensatuConfig(c)))
function tuotuConfigOf(type) {
  return (cfgsByType.value[type] || []).find(c => isTokensatuConfig(c)) || null
}
function isTuotuTypeDefault(type, cfg) {
  const d = defaultModelByType.value[type]
  return Boolean(d && cfg && d.configId === cfg.id)
}
function customByType(type) {
  return (cfgsByType.value[type] || []).filter(c => !isTokensatuConfig(c))
}
function customActiveCount(type) {
  return customByType(type).filter(c => c.is_active).length
}
function allModelItemsOf(c) {
  const firemux = isFiremuxConfig(c)
  const list = Array.isArray(c?.model) ? c.model : []
  return list.map(name => ({
    name,
    badge: firemux ? formatFiremuxUnitBadge(name) : '',
  }))
}
const tuotuCapabilityCards = computed(() => tokensatuQuickConfigs.map(spec => ({
  spec,
  cfg: tuotuConfigOf(spec.service_type),
  subtitle: spec.service_type === 'text'
    ? (isZhUi.value ? 'DeepSeek V4 + Qwen 4 / Omni · 剧本推理与多模态审片' : 'DeepSeek V4 & Qwen 4 / Omni reasoning & QA')
    : spec.service_type === 'image'
      ? (isZhUi.value ? 'Seedream 5.0 Pro / Flash · 支持多图参考角色一致性' : 'Seedream 5.0 Pro / Flash with multi-image reference')
      : spec.service_type === 'video'
        ? (isZhUi.value ? 'HappyWan / HappyWan Prime（默认首选 · 45s 长镜）+ 万相 Wan 3.0 + Seedance 2.5 / 2.0' : 'HappyWan / Prime (Default · 45s) + Wan 3.0 + Seedance 2.5 / 2.0')
        : (isZhUi.value ? 'SeedAudio 1.5 + DramaDub 视频配音译制 · 参考音色（@音频1..6）/ 4090D 多角色克隆译制 / 毫秒级双语字幕与配乐' : 'SeedAudio 1.5 + DramaDub Video Dubbing · Multimodal voice ref (@音频1..6), 4090D multi-speaker dubbing, subtitles & BGM'),
})))
async function testTuotuGateway() {
  const donor = tuotuConfigOf('text') || existingTokensatuDonor.value
  const apiKey = tokensatuApiKey.value.trim()
  if (!apiKey && !donor) { toast.warning(t('settings.ai.apiKeyRequired')); return }
  tuotuTesting.value = true
  tuotuProbeResult.value = null
  try {
    tuotuProbeResult.value = await aiConfigAPI.test({
      id: !apiKey ? donor?.id : undefined,
      service_type: 'text',
      provider: 'openai',
      base_url: TOKENSATU_BASE_URL,
      api_key: apiKey,
      model: ['deepseek-v4-pro'],
    })
    if (tuotuProbeResult.value.reachable) toast.success(t('settings.cfg.reachable'))
    else toast.warning(t('settings.cfg.unreachable'))
  } catch (e) {
    toastError(e)
  } finally {
    tuotuTesting.value = false
  }
}
const existingFiremuxDonor = computed(() =>
  cfgs.value.find(c => isFiremuxConfig(c) && !isTokensatuConfig(c) && (c.has_api_key || c.api_key)) || null
)
const showQuickCatalog = ref(false)
const quickTotalModels = computed(() =>
  huobaoQuickConfigs.value.reduce((sum, q) => sum + (q.model?.length || 0), 0)
)
const aiTypeFilter = ref('all')
const visibleServiceTypes = computed(() =>
  aiTypeFilter.value === 'all'
    ? serviceTypes.value
    : serviceTypes.value.filter(st => st.type === aiTypeFilter.value)
)
const MODEL_FOLD_LIMIT = 5
const expandedCfgModels = reactive({})
function toggleExpandModels(id) {
  expandedCfgModels[id] = !expandedCfgModels[id]
}
function visibleModelsOf(c) {
  const list = Array.isArray(c?.model) ? c.model : []
  if (expandedCfgModels[c.id] || list.length <= MODEL_FOLD_LIMIT) return list
  return list.slice(0, MODEL_FOLD_LIMIT)
}
function visibleModelItemsOf(c) {
  const firemux = isFiremuxConfig(c)
  return visibleModelsOf(c).map(name => ({
    name,
    badge: firemux ? formatFiremuxUnitBadge(name) : '',
  }))
}

const cfgsByType = computed(() => {
  const grouped = { text: [], image: [], video: [], audio: [], tts: [], music: [] }
  for (const c of cfgs.value) {
    if (grouped[c.service_type]) grouped[c.service_type].push(c)
  }
  return grouped
})
const activeCountByType = computed(() => ({
  text: cfgsByType.value.text.filter(c => c.is_active).length,
  image: cfgsByType.value.image.filter(c => c.is_active).length,
  video: cfgsByType.value.video.filter(c => c.is_active).length,
  audio: cfgsByType.value.audio.filter(c => c.is_active).length,
  tts: cfgsByType.value.tts.filter(c => c.is_active).length,
  music: cfgsByType.value.music.filter(c => c.is_active).length,
}))
const defaultModelByType = computed(() => {
  const out = { text: null, image: null, video: null, audio: null }
  for (const type of ['text', 'image', 'video', 'audio']) {
    let top = null
    for (const c of cfgsByType.value[type]) {
      if (!c.is_active) continue
      if (!top || (c.priority || 0) > (top.priority || 0)) top = c
    }
    const first = Array.isArray(top?.model) ? top.model[0] : null
    out[type] = first ? { configId: top.id, model: first } : null
  }
  return out
})

function byType(t) { return cfgsByType.value[t] || [] }
function countActive(t) { return activeCountByType.value[t] || 0 }
function fmtModel(m) { return Array.isArray(m) ? m.join(', ') : m || '—' }
function presetsByType(type) {
  const group = providerPresets[type] || {}
  return Object.entries(group).map(([key, preset]) => ({ key, provider: preset.provider || key, ...preset }))
}
function applyProviderPreset(type, presetKey) {
  const preset = providerPresets[type]?.[presetKey]
  if (!preset) return
  cfgForm.provider = preset.provider || presetKey
  cfgForm.base_url = preset.baseUrl
  cfgForm.models = [...preset.models]
  if (typeof preset.priority === 'number') cfgForm.priority = preset.priority
  // 配置名持久化进 DB：用 preset 标签 + 服务类型英文标识拼，不随界面语言漂移
  cfgForm.name = `${preset.label}-${type}`
}

async function loadCfgs() {
  try {
    cfgs.value = await aiConfigAPI.list()
    if (!huobaoRegionTouched.value && existingFiremuxDonor.value?.base_url) {
      const matched = existingFiremuxDonor.value.base_url.match(/^https?:\/\/api\.firemux\.(cn|com)/i)
      if (matched) huobaoRegion.value = matched[1].toLowerCase()
    }
    void ensureFiremuxPricing(existingTokensatuDonor.value?.base_url || existingFiremuxDonor.value?.base_url || TOKENSATU_BASE_URL)
  } catch (e) { toastError(e) }
}

// ===== 默认模型选择 =====
// 默认解析规则与工作台/后端一致：启用配置中优先级最高者的模型列表首位
function defaultModelOf(type) {
  return defaultModelByType.value[type] || null
}
function isDefaultModel(type, c, m) {
  const d = defaultModelByType.value[type]
  return !!d && d.configId === c.id && d.model === m
}
function clearStoredModelOverride(type) {
  const keyMap = { text: 'huobao:model:chat', image: 'huobao:model:image', video: 'huobao:model:video' }
  const key = keyMap[type]
  if (!key) return
  try { localStorage.removeItem(key) } catch {}
}
const defaultSaving = ref(false)
async function setDefaultModel(type, c, m) {
  if (defaultSaving.value || isDefaultModel(type, c, m)) return
  defaultSaving.value = true
  try {
    const models = [m, ...(Array.isArray(c.model) ? c.model : []).filter(x => x !== m)]
    const maxPriority = Math.max(0, ...byType(type).map(x => x.priority || 0))
    const payload = { model: models }
    if ((c.priority || 0) < maxPriority) payload.priority = maxPriority + 1
    if (!c.is_active) payload.is_active = true // 停用配置无法成为默认,选择即启用
    await aiConfigAPI.update(c.id, payload)
    clearStoredModelOverride(type)
    toast.success(t('settings.ai.defaultModelSwitched', { type: serviceMeta.value[type].label, model: m }))
    await loadCfgs()
  } catch (e) {
    toastError(e)
  } finally {
    defaultSaving.value = false
  }
}
const togglingCfgIds = reactive({})
const deletingCfgIds = reactive({})
async function toggleCfg(c) {
  if (togglingCfgIds[c.id]) return
  const prev = c.is_active
  const next = !prev
  togglingCfgIds[c.id] = true
  c.is_active = next
  try {
    await aiConfigAPI.update(c.id, { is_active: next })
  } catch (e) {
    c.is_active = prev
    toastError(e)
  } finally {
    delete togglingCfgIds[c.id]
  }
}
async function delCfg(id) {
  if (deletingCfgIds[id]) return
  const idx = cfgs.value.findIndex(c => c.id === id)
  if (idx < 0) return
  const removed = cfgs.value[idx]
  deletingCfgIds[id] = true
  // 乐观移除：立即更新列表，避免删除时串行等待 DELETE + 全量 GET 重建整个模型列表
  cfgs.value = cfgs.value.filter(c => c.id !== id)
  delete expandedCfgModels[id]
  try {
    await aiConfigAPI.del(id)
    toast.success(t('index.deleted'))
  } catch (e) {
    const restored = [...cfgs.value]
    restored.splice(Math.min(idx, restored.length), 0, removed)
    cfgs.value = restored
    toastError(e)
  } finally {
    delete deletingCfgIds[id]
  }
}
async function applyTokensatuQuickConfig() {
  const apiKey = tokensatuApiKey.value.trim()
  const donor = existingTokensatuDonor.value
  if (!apiKey && !donor) { toast.warning(t('settings.ai.apiKeyRequired')); return }
  tokensatuSaving.value = true
  try {
    for (const preset of tokensatuQuickConfigs) {
      const existing = cfgs.value.find(c =>
        c.name === preset.name
        || (c.service_type === preset.service_type && c.provider === preset.provider && isTokensatuConfig(c))
      )
      const otherMaxPriority = Math.max(
        0,
        ...byType(preset.service_type)
          .filter(c => !existing || c.id !== existing.id)
          .map(c => c.priority || 0),
      )
      const targetPriority = Math.max(preset.priority, otherMaxPriority + 1)
      if (existing) {
        const mergedModels = [...new Set([...preset.model, ...(Array.isArray(existing.model) ? existing.model : [])])]
        const payload = {
          ...preset,
          priority: targetPriority,
          model: mergedModels,
          is_active: true,
          ...(apiKey ? { api_key: apiKey } : {}),
        }
        await aiConfigAPI.update(existing.id, payload)
      } else {
        const payload = {
          ...preset,
          priority: targetPriority,
          ...(apiKey ? { api_key: apiKey } : { reuse_key_from_config_id: donor?.id }),
        }
        await aiConfigAPI.create(payload)
      }
      clearStoredModelOverride(preset.service_type)
    }
    toast.success(t('settings.ai.quickApplied'))
    tokensatuApiKey.value = ''
    await loadCfgs()
  } catch (e) {
    toastError(e)
  } finally {
    tokensatuSaving.value = false
  }
}
async function applyHuobaoQuickConfig() {
  const apiKey = huobaoApiKey.value.trim()
  const donor = existingFiremuxDonor.value
  if (!apiKey && !donor) { toast.warning(t('settings.ai.apiKeyRequired')); return }
  huobaoSaving.value = true
  try {
    // 始终以当前选中的国内(.cn)/国际(.com)节点为准（未手动切换时 loadCfgs 已自动对齐现有节点），
    // 允许用户不重填 Key 也能把旧的 .com / .site / chatfire.site 配置一键切回国内 .cn 节点
    const activeBase = huobaoSiteUrl.value
    for (const preset of huobaoQuickConfigs.value) {
      const targetBase = preset.base_url.replace(/^https?:\/\/api\.(?:firemux\.(?:cn|com|site)|chatfire\.site)/i, activeBase)
      const existing = cfgs.value.find(c =>
        c.name === preset.name
        || (c.service_type === preset.service_type && c.provider === preset.provider && isFiremuxConfig(c))
      )
      if (existing) {
        const mergedModels = [...new Set([...preset.model, ...(Array.isArray(existing.model) ? existing.model : [])])]
        const payload = {
          ...preset,
          base_url: targetBase,
          model: mergedModels,
          ...(apiKey ? { api_key: apiKey } : {}),
        }
        await aiConfigAPI.update(existing.id, payload)
      } else {
        const payload = {
          ...preset,
          base_url: targetBase,
          ...(apiKey ? { api_key: apiKey } : { reuse_key_from_config_id: donor?.id }),
        }
        await aiConfigAPI.create(payload)
      }
    }
    toast.success(t('settings.ai.quickApplied'))
    huobaoApiKey.value = ''
    await loadCfgs()
  } catch (e) {
    toastError(e)
  } finally {
    huobaoSaving.value = false
  }
}
function startAddCfg(t) {
  cfgEditId.value = null
  cfgTestResult.value = null
  Object.assign(cfgForm, { name: '', provider: '', api_key: '', api_key_masked: '', base_url: '', models: [], service_type: t, priority: 0, temperature: '' })
  const firstPreset = presetsByType(t)[0]
  if (firstPreset) applyProviderPreset(t, firstPreset.key)
  cfgDialog.value = true
}
function startEditCfg(c) {
  cfgEditId.value = c.id
  cfgTestResult.value = null
  Object.assign(cfgForm, {
    name: c.name || '',
    provider: c.provider,
    api_key: '',
    api_key_masked: c.api_key_masked || '',
    base_url: c.base_url || '',
    models: Array.isArray(c.model) ? [...c.model] : String(c.model || '').split(',').map(s => s.trim()).filter(Boolean),
    service_type: c.service_type,
    priority: c.priority ?? 0,
    temperature: c.temperature ?? '',
  })
  cfgDialog.value = true
}
async function testCfgPayload(payload) {
  cfgTesting.value = true
  try {
    cfgTestResult.value = await aiConfigAPI.test(payload)
    if (cfgTestResult.value.reachable) toast.success(t('settings.cfg.reachable'))
    else toast.warning(t('settings.cfg.unreachable'))
  } catch (e) {
    toastError(e)
  } finally {
    cfgTesting.value = false
  }
}
async function testDraftCfg() {
  await testCfgPayload({
    id: cfgEditId.value || undefined,
    service_type: cfgForm.service_type,
    provider: cfgForm.provider,
    api_key: cfgForm.api_key,
    base_url: cfgForm.base_url,
    model: [...cfgForm.models],
  })
}
async function testExistingCfg(c) {
  startEditCfg(c)
  await testCfgPayload({
    id: c.id,
    service_type: c.service_type,
    provider: c.provider,
    api_key: c.api_key || '',
    base_url: c.base_url || '',
    model: Array.isArray(c.model) ? c.model : [],
  })
}
async function saveCfg() {
  if (!cfgForm.provider) { toast.warning(t('settings.cfg.providerRequired')); return }
  const models = [...cfgForm.models]
  const temperature = cfgForm.temperature === '' || cfgForm.temperature === null ? null : Number(cfgForm.temperature)
  if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    toast.warning(t('settings.cfg.tempInvalid')); return
  }
  try {
    if (cfgEditId.value) await aiConfigAPI.update(cfgEditId.value, { name: cfgForm.name, provider: cfgForm.provider, api_key: cfgForm.api_key, base_url: cfgForm.base_url, model: models, priority: cfgForm.priority, temperature })
    else await aiConfigAPI.create({ service_type: cfgForm.service_type, provider: cfgForm.provider, name: cfgForm.name || `${cfgForm.provider}-${cfgForm.service_type}`, api_key: cfgForm.api_key, base_url: cfgForm.base_url, model: models, priority: cfgForm.priority, temperature })
    cfgDialog.value = false; toast.success(t('common.saved')); loadCfgs()
  } catch (e) { toastError(e) }
}

// ===== Agent Configs =====
const agentCfgs = ref([])
const agentPane = ref('prompt')   // 右侧子 tab：prompt | skills
const agentSaving = ref(false)
const agentSaved = ref(null)
const agentForm = reactive({ system_prompt: '' })

const agentDefs = computed(() => [
  { type: 'external_agents', label: isZhUi.value ? '外部 Agent 接管' : 'External Agents', icon: '🔌' },
  { type: 'library', label: isZhUi.value ? '全局扩展技能库' : 'Shared Skill Library', icon: '🧩' },
  { type: 'studio_director', label: isZhUi.value ? '全局导演助手' : t('settings.agents.studioDirector'), icon: '🤖' },
  { type: 'script_rewriter', label: t('settings.agents.scriptRewriter'), icon: '📝' },
  { type: 'extractor', label: t('settings.agents.extractor'), icon: '🔍' },
  { type: 'storyboard_breaker', label: t('settings.agents.storyboardBreaker'), icon: '🎬' },
  { type: 'prompt_generator', label: t('settings.agents.promptGenerator'), icon: '🖼' },
  { type: 'video_editor', label: isZhUi.value ? '智能精剪师' : 'Smart Video Editor', icon: '✂️' },
])

// ===== 外部 Agent 接管 (.agents/skills) =====
const externalStatus = ref(null)
const externalLoading = ref(false)
const externalInstalling = ref(false)
const externalInstallSource = ref('bundled')
const selectedExternalAgents = ref([])
const externalInstalledSkillCount = computed(() =>
  (externalStatus.value?.skills || []).filter(s => s.status !== 'not_installed').length,
)

async function loadExternalSkillsStatus(forceRefresh = false) {
  externalLoading.value = true
  try {
    if (!externalStatus.value) {
      const localRes = await skillsAPI.externalStatus()
      externalStatus.value = localRes
      if (!selectedExternalAgents.value.length && Array.isArray(localRes?.agents)) {
        selectedExternalAgents.value = localRes.agents
          .filter(a => a.is_canonical || a.detected || a.installed_count > 0)
          .map(a => a.id)
      }
    }
    const remoteRes = await skillsAPI.externalStatus({ checkRemote: true, refresh: forceRefresh })
    externalStatus.value = remoteRes
    if (!selectedExternalAgents.value.length && Array.isArray(remoteRes?.agents)) {
      selectedExternalAgents.value = remoteRes.agents
        .filter(a => a.is_canonical || a.detected || a.installed_count > 0)
        .map(a => a.id)
    }
  } catch (e) {
    toastError(e)
  } finally {
    externalLoading.value = false
  }
}

function toggleExternalAgentSelection(agentId) {
  if (agentId === 'universal') return
  const idx = selectedExternalAgents.value.indexOf(agentId)
  if (idx >= 0) selectedExternalAgents.value.splice(idx, 1)
  else selectedExternalAgents.value.push(agentId)
}

async function installExternalSkills(source = 'bundled') {
  if (externalInstalling.value) return
  externalInstalling.value = true
  externalInstallSource.value = source
  try {
    const res = await skillsAPI.installExternal({
      source,
      agents: [...selectedExternalAgents.value],
    })
    if (res?.status) externalStatus.value = res.status
    else await loadExternalSkillsStatus(source === 'github')
    const skillCount = res?.installed_skills?.length || 0
    const skippedCount = res?.skipped_skills?.length || 0
    const agentCount = res?.synced_agents?.length || 0
    if (skillCount === 0 && skippedCount > 0) {
      toast.success(
        isZhUi.value
          ? `本地全部 ${skippedCount} 个技能版本均不低于${source === 'github' ? '远程仓库' : '内置版本'}，无需覆盖（已校验 ${agentCount} 个 Agent 目录与 pds CLI）`
          : `All ${skippedCount} local skills are already up to date (verified ${agentCount} targets & pds CLI)`,
      )
    } else {
      toast.success(
        isZhUi.value
          ? `已${source === 'github' ? '从官方仓库更新' : '安装/更新'} ${skillCount} 个技能${skippedCount ? `（跳过 ${skippedCount} 个不低于目标版本的技能）` : ''}，并同步到 ${agentCount} 个外部 Agent 目录`
          : `Updated ${skillCount} skills${skippedCount ? ` (skipped ${skippedCount} up-to-date)` : ''} across ${agentCount} agent targets`,
      )
    }
  } catch (e) {
    toastError(e)
  } finally {
    externalInstalling.value = false
  }
}

async function copyPlainText(text, label = '') {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    toast.success(isZhUi.value ? `已复制${label ? ` ${label}` : ''}` : `Copied${label ? ` ${label}` : ''}`)
  } catch {
    toast.error(isZhUi.value ? '复制失败，请手动选中复制' : 'Copy failed')
  }
}

function getAgentCfg(type) {
  return agentCfgs.value.find(a => a.agent_type === type)
}


async function loadAgents() {
  try { agentCfgs.value = await promptAPI.list() }
  catch (e) { toastError(e) }
}

async function loadAgentPrompt(type) {
  if (type === 'library' || type === 'external_agents') return
  try {
    const cfg = await promptAPI.get(type, editLang.value)
    if (selectedAgent.value === type) {
      agentForm.system_prompt = cfg.system_prompt || ''
      agentPromptFallback.value = editLang.value !== 'zh' && !!cfg.is_default
    }
    agentSaved.value = null
  } catch (e) { toastError(e) }
}

async function resetAgentPrompt(type) {
  try {
    await promptAPI.reset(type, editLang.value)
    await loadAgents()
    const cfg = await promptAPI.get(type, editLang.value)
    agentForm.system_prompt = cfg.system_prompt || ''
    agentPromptFallback.value = editLang.value !== 'zh' && !!cfg.is_default
    toast.success(t('settings.agents.promptReset'))
  } catch (e) { toastError(e) }
}

async function saveAgentCfg(type) {
  agentSaving.value = true
  agentSaved.value = null
  try {
    await promptAPI.update(type, {
      name: agentDefs.value.find(a => a.type === type)?.label || type,
      system_prompt: agentForm.system_prompt,
    }, editLang.value)
    await loadAgents()
    agentPromptFallback.value = false
    agentSaved.value = type
    toast.success(t('settings.agents.saved', { agent: agentDefs.value.find(a => a.type === type)?.label }))
    setTimeout(() => { if (agentSaved.value === type) agentSaved.value = null }, 3000)
  } catch (e) {
    toastError(e)
  } finally {
    agentSaving.value = false
  }
}

// ===== Skills =====
const selectedAgent = ref('script_rewriter')
const allSkills = ref([])   // { id, name, description }[]
const editingSkill = ref(null)
const skillContent = ref('')
const skillSaving = ref(false)
const skillSaved = ref(null)
const addSkillDialog = ref(false)
const newSkillForm = reactive({ id: '', name: '', description: '' })

const selectedAgentType = computed(() => selectedAgent.value)
const selectedAgentLabel = computed(() => agentDefs.value.find(a => a.type === selectedAgent.value)?.label || '')
const selectedAgentIcon = computed(() => agentDefs.value.find(a => a.type === selectedAgent.value)?.icon || '')

// ===== 通用：AI 内容语言（全局设置，默认海外英语 en，与中文界面语言相互独立） =====
const isZhUi = computed(() => String(locale.value || 'zh').startsWith('zh'))
const contentLanguage = ref('en')
const contentLangOptions = [
  { value: 'en', label: 'English (海外)', shortLabel: 'EN' },
  { value: 'es', label: 'Español', shortLabel: 'ES' },
  { value: 'ja', label: '日本語', shortLabel: 'JA' },
  { value: 'ko', label: '한국어', shortLabel: 'KO' },
  { value: 'zh', label: '中文', shortLabel: 'ZH' },
]
// ===== Agent 配置：prompt/skill 编辑的语言版本（只读跟随内容语言） =====
const agentPromptFallback = ref(false)   // 当前语言无独立 prompt 文件，展示的是回退内容
const skillContentFallback = ref(false)  // 同上，skill 编辑器
const promptFileName = computed(() => `workspace/prompts/${selectedAgent.value}${editLang.value !== 'zh' ? `.${editLang.value}` : ''}.md`)
const skillFileName = computed(() => `SKILL${editLang.value !== 'zh' ? `.${editLang.value}` : ''}.md`)

// Agent 编辑语言固定为中文主版本（全语种统一运行中文主提示词 + 目标市场双轨指令）
const editLang = computed(() => 'zh')
const contentLangLabel = computed(() =>
  contentLangOptions.find(l => l.value === contentLanguage.value)?.label || contentLanguage.value)

// 内容语言变化时同步刷新 Agent 面板（提示词、Skill 列表与展开内容）
// 内容语言切换后整页刷新（setUnifiedLanguage），无需局部 watch 同步
// ===== 通用：外观主题（localStorage 持久化，即时生效） =====
const { themeMode, setThemeMode } = useTheme()
const themeOptions = computed(() => [
  { value: 'light', label: t('settings.general.appearanceLight') },
  { value: 'dark', label: t('settings.general.appearanceDark') },
  { value: 'system', label: t('settings.general.appearanceSystem') },
])

// ===== AI 改写屏蔽词：每行「词 => 替换词」，只写词表示无替换（让 AI 换种说法） =====
const bannedText = ref('')
const bannedSavedText = ref('')
const bannedSaving = ref(false)
function formatBanned(list) {
  return (list || []).map(w => w.replace ? `${w.word} => ${w.replace}` : w.word).join('\n')
}
const bannedParsed = computed(() => bannedText.value.split('\n')
  .map(line => line.trim())
  .filter(Boolean)
  .map(line => {
    const [word, replace = ''] = line.split(/\s*(?:=>|→|＝>)\s*/)
    return { word: (word || '').trim(), replace: replace.trim() }
  })
  .filter(w => w.word))
const bannedDirty = computed(() => bannedText.value.trim() !== bannedSavedText.value.trim())
async function loadBannedWords() {
  try {
    const r = await settingsAPI.bannedWords()
    bannedText.value = bannedSavedText.value = formatBanned(r?.words)
  } catch { /* 静默 */ }
}
async function saveBannedWords() {
  bannedSaving.value = true
  try {
    const r = await settingsAPI.setBannedWords(bannedParsed.value)
    bannedText.value = bannedSavedText.value = formatBanned(r?.words)
    toast.success(t('settings.banned.saved', { n: r?.words?.length || 0 }))
  } catch (e) {
    toastError(e)
  } finally {
    bannedSaving.value = false
  }
}

async function loadContentLanguage() {
  try {
    const lang = (await settingsAPI.contentLanguage())?.language || 'en'
    contentLanguage.value = lang
  } catch { /* 保持默认 en */ }
}
async function setContentLanguage(lang) {
  if (contentLanguage.value === lang) return
  try {
    const saved = await settingsAPI.setContentLanguage(lang)
    contentLanguage.value = saved?.language || lang
    const label = contentLangOptions.find(l => l.value === contentLanguage.value)?.label || contentLanguage.value
    toast.success(t('settings.general.languageSavedWith', { lang: label }))
  } catch (e) {
    toastError(e)
  }
}
const { floatingAssistantEnabled, loadFloatingAssistantSetting, setFloatingAssistant } = useFloatingAssistant()
const floatingAssistantSaving = ref(false)
async function toggleFloatingAssistant(next) {
  if (floatingAssistantSaving.value || floatingAssistantEnabled.value === next) return
  floatingAssistantSaving.value = true
  try {
    const saved = await setFloatingAssistant(next)
    toast.success(isZhUi.value
      ? (saved ? '工作台悬浮助手已开启' : '工作台悬浮助手已关闭')
      : (saved ? 'Floating Studio Assistant enabled' : 'Floating Studio Assistant hidden'))
  } catch (e) {
    toastError(e)
  } finally {
    floatingAssistantSaving.value = false
  }
}
onMounted(loadContentLanguage)
onMounted(loadBannedWords)
onMounted(() => { void loadFloatingAssistantSetting(true) })

// agent type 用下划线（script_rewriter），skill 目录按 Mastra 规范用连字符（script-rewriter）
const skillDirOf = (type) => type.replace(/_/g, '-')
const skillBelongsTo = (skillId, type) => {
  const dir = skillDirOf(type)
  return skillId === dir || skillId.startsWith(dir + '/')
}

function agentSkillCount(type) {
  return allSkills.value.filter(s => skillBelongsTo(s.id, type)).length
}

function agentEnabledSkillCount(type) {
  return allSkills.value.filter(s => skillBelongsTo(s.id, type) && s.enabled !== false).length
}

const currentSkills = computed(() =>
  allSkills.value.filter(s => skillBelongsTo(s.id, selectedAgent.value))
)

const togglingSkillIds = reactive({})
const zipInputRef = ref(null)
const importingZip = ref(false)
const previewRefPath = ref('')
const previewRefContent = ref('')
const previewRefLoading = ref(false)

async function toggleSkillEnabled(s) {
  if (!s?.id || togglingSkillIds[s.id]) return
  const next = s.enabled === false
  const prev = s.enabled !== false
  togglingSkillIds[s.id] = true
  s.enabled = next
  try {
    await skillsAPI.toggle(s.id, next)
    toast.success(
      isZhUi.value
        ? `${next ? '已开启' : '已关闭'}技能「${s.name}」`
        : `${next ? 'Enabled' : 'Disabled'} skill "${s.name}"`,
    )
  } catch (e) {
    s.enabled = prev
    toastError(e)
  } finally {
    delete togglingSkillIds[s.id]
  }
}

async function onImportSkillZip(e) {
  const input = e.target
  const file = input?.files?.[0]
  if (!file) return
  importingZip.value = true
  try {
    const res = await skillsAPI.importZip(file)
    await loadAllSkills()
    toast.success(
      isZhUi.value
        ? `已导入技能「${res?.name || res?.id}」（含 ${res?.reference_count ?? 0} 份参考文档，默认已开启）`
        : `Imported skill "${res?.name || res?.id}" (${res?.reference_count ?? 0} refs, enabled)`,
    )
  } catch (err) {
    toastError(err)
  } finally {
    importingZip.value = false
    if (input) input.value = ''
  }
}

async function openSkillRef(skillId, refPath) {
  if (previewRefPath.value === refPath) {
    previewRefPath.value = ''
    previewRefContent.value = ''
    return
  }
  previewRefPath.value = refPath
  previewRefLoading.value = true
  try {
    const res = await skillsAPI.reference(skillId, refPath)
    previewRefContent.value = res?.content || ''
  } catch (err) {
    previewRefPath.value = ''
    toastError(err)
  } finally {
    previewRefLoading.value = false
  }
}

async function loadAllSkills() {
  try { allSkills.value = await skillsAPI.list(editLang.value) }
  catch (e) { toastError(e) }
}

async function selectAgent(type) {
  if (selectedAgent.value !== type) {
    selectedAgent.value = type
    editingSkill.value = null
    previewRefPath.value = ''
    previewRefContent.value = ''
  }
  if (type === 'external_agents') {
    await loadExternalSkillsStatus()
    return
  }
  if (type === 'library') {
    agentPane.value = 'skills'
    return
  }
  await loadAgentPrompt(type)
}

const creatingSkill = ref(false)
const SKILL_SEG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

const normalizedSkillSegment = computed(() => {
  const agentDir = skillDirOf(selectedAgent.value)
  let raw = String(newSkillForm.id || '').trim().replace(/^\/+|\/+$/g, '')
  if (raw.toLowerCase().startsWith(`${agentDir}/`)) {
    raw = raw.slice(agentDir.length + 1)
  }
  return raw
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
})

const skillIdError = computed(() => {
  const raw = String(newSkillForm.id || '').trim()
  if (!raw) return ''
  const seg = normalizedSkillSegment.value
  if (!seg || !SKILL_SEG_RE.test(seg) || seg.includes('--')) {
    return locale.value.startsWith('zh')
      ? '仅支持小写英文字母、数字和连字符（例如 custom-rule，不能含中文或特殊符号）'
      : 'Use lowercase letters, numbers, and single hyphens only (e.g. custom-rule)'
  }
  const fullId = `${skillDirOf(selectedAgent.value)}/${seg}`
  if (allSkills.value.some(s => s.id === fullId)) {
    return locale.value.startsWith('zh') ? '该目录名的 Skill 已存在' : 'A skill with this ID already exists'
  }
  return ''
})

function startAddSkill() {
  newSkillForm.id = ''
  newSkillForm.name = ''
  newSkillForm.description = ''
  addSkillDialog.value = true
}

async function confirmAddSkill() {
  if (creatingSkill.value || !normalizedSkillSegment.value || skillIdError.value) return
  const skillId = `${skillDirOf(selectedAgent.value)}/${normalizedSkillSegment.value}`
  creatingSkill.value = true
  try {
    await skillsAPI.create({
      id: skillId,
      name: newSkillForm.name.trim(),
      description: newSkillForm.description.trim(),
    })
    addSkillDialog.value = false
    await loadAllSkills()
    toast.success(t('settings.skills.created'))
    await toggleSkillEdit(skillId)
  } catch (e) {
    toastError(e)
  } finally {
    creatingSkill.value = false
  }
}

const skillToDelete = ref(null)
const deletingSkill = ref(false)

async function confirmDelSkill() {
  const id = skillToDelete.value
  if (!id) return
  try {
    deletingSkill.value = true
    await skillsAPI.del(id)
    if (editingSkill.value === id) editingSkill.value = null
    await loadAllSkills()
    skillToDelete.value = null
    toast.success(t('index.deleted'))
  } catch (e) {
    toastError(e)
  } finally {
    deletingSkill.value = false
  }
}

async function toggleSkillEdit(id) {
  if (editingSkill.value === id) {
    editingSkill.value = null
    previewRefPath.value = ''
    previewRefContent.value = ''
    return
  }
  try {
    const res = await skillsAPI.get(id, editLang.value)
    skillContent.value = res.content
    skillContentFallback.value = editLang.value !== 'zh' && !!res.is_default
    skillSaved.value = null
    previewRefPath.value = ''
    previewRefContent.value = ''
    editingSkill.value = id
  } catch (e) { toastError(e) }
}

async function saveSkill(id) {
  skillSaving.value = true
  skillSaved.value = null
  try {
    await skillsAPI.update(id, skillContent.value, editLang.value)
    await loadAllSkills()
    skillContentFallback.value = false
    skillSaved.value = id
    toast.success(t('common.saved'))
    setTimeout(() => { if (skillSaved.value === id) skillSaved.value = null }, 3000)
  } catch (e) {
    toastError(e)
  } finally {
    skillSaving.value = false
  }
}

// ===== Style Presets =====
const stylePresets = ref([])
const styleDialog = ref(false)
const styleEditId = ref(null)
const styleForm = reactive({ name: '', value: '', prompt: '', description: '', sort_order: 0 })

async function loadStylePresets() {
  try { stylePresets.value = await stylePresetAPI.list(true) } catch (e) { toastError(e) }
}

async function toggleStyle(p) {
  try {
    await stylePresetAPI.update(p.id, { is_active: !p.is_active })
    loadStylePresets()
  } catch (e) { toastError(e) }
}

const styleToDelete = ref(null)
const deletingStyle = ref(false)

async function confirmDelStyle() {
  const p = styleToDelete.value
  if (!p) return
  try {
    deletingStyle.value = true
    await stylePresetAPI.del(p.id)
    styleToDelete.value = null
    toast.success(t('index.deleted'))
    loadStylePresets()
  } catch (e) {
    toastError(e)
  } finally {
    deletingStyle.value = false
  }
}

function startAddStyle() {
  styleEditId.value = null
  Object.assign(styleForm, {
    name: '', value: '', prompt: '', description: '',
    sort_order: (stylePresets.value.at(-1)?.sort_order ?? 0) + 1,
  })
  styleDialog.value = true
}

function startEditStyle(p) {
  styleEditId.value = p.id
  Object.assign(styleForm, {
    name: p.name,
    value: p.value,
    prompt: p.prompt,
    description: p.description || '',
    sort_order: p.sort_order ?? 0,
  })
  styleDialog.value = true
}

async function saveStyle() {
  if (!styleForm.name?.trim() || !styleForm.prompt?.trim() || (!styleEditId.value && !styleForm.value?.trim())) {
    toast.warning(t('settings.styleDialog.required'))
    return
  }
  try {
    if (styleEditId.value) {
      await stylePresetAPI.update(styleEditId.value, {
        name: styleForm.name,
        prompt: styleForm.prompt,
        description: styleForm.description,
        sort_order: styleForm.sort_order,
      })
    } else {
      await stylePresetAPI.create({ ...styleForm })
    }
    styleDialog.value = false
    toast.success(t('common.saved'))
    loadStylePresets()
  } catch (e) { toastError(e) }
}

import { registerAssistantPageState, bumpAssistantContext } from '~/composables/useAssistantContext'

const SETTINGS_TAB_LABELS = {
  ai: 'AI 服务配置',
  agents: 'Agent 配置与技能库',
  styles: '风格预设',
  storage: '存储与配乐',
  general: '常规设置',
}

registerAssistantPageState({
  id: 'settings',
  getState: () => ({
    pageType: 'settings',
    subTab: SETTINGS_TAB_LABELS[tab.value] || tab.value,
  }),
  refresh: () => { loadCfgs(); loadAgents(); loadAllSkills() },
})
function focusActiveSettingsHeading() {
  if (typeof document === 'undefined') return
  nextTick(() => {
    const heading = document.querySelector('.settings-content .settings-title')
    if (heading instanceof HTMLElement) {
      heading.setAttribute('tabindex', '-1')
      heading.focus({ preventScroll: true })
    }
  })
}

watch(tab, () => {
  bumpAssistantContext()
  focusActiveSettingsHeading()
})

onMounted(() => {
  loadCfgs()
  loadAgents()
  loadAllSkills()
  loadAgentPrompt(selectedAgent.value)
  loadStylePresets()
  focusActiveSettingsHeading()
})

// ===== 应用内引导（设置页）：快捷配置 + 手动模板两步 =====
const SETTINGS_TOUR = [
  { element: '.nav-item:has(.lucide-cpu), .nav-item:nth-of-type(1)', titleKey: 'tour.settings.nav.title', descKey: 'tour.settings.nav.desc', popoverSide: 'bottom' },
]
onMounted(() => setTimeout(() => autoTour('settings', SETTINGS_TOUR, t), 800))
function replaySettingsTour() { startTour('settings', SETTINGS_TOUR, t) }

// ===== 存储位置 =====
const desktopBridge = useDesktopBridge()
const { begin: beginMigrate, update: updateMigrate, end: endMigrate } = useMigrateState()

const storageInfo = ref(null)
const migrateDialog = ref(false)
const migrateTarget = ref('')
const migrateTargetFree = ref(null)
const migrateFiles = ref(true)
const migrating = ref(false)

const isDesktopMode = computed(() => storageInfo.value?.mode === 'desktop' && !!desktopBridge)

let usagePollTimer = null

function stopUsagePoll() {
  if (usagePollTimer) { clearInterval(usagePollTimer); usagePollTimer = null }
}

async function loadStorage() {
  try {
    storageInfo.value = await storageAPI.info()
    // 占用为空或统计已过期时 2s 轮询至新鲜（后端 stale-while-revalidate）
    stopUsagePoll()
    if (storageInfo.value?.usageStale || !storageInfo.value?.usage) {
      usagePollTimer = setInterval(async () => {
        try {
          storageInfo.value = await storageAPI.info()
          if (storageInfo.value?.usage && !storageInfo.value?.usageStale) stopUsagePoll()
        } catch { /* 轮询错误静默 */ }
      }, 2000)
    }
  } catch (e) { toastError(e, { fallback: 'settings.storage.loadFailed' }) }
}

watch(tab, (active) => {
  if (active === 'storage') loadStorage()
  else stopUsagePoll()
})

async function pickTarget() {
  if (!desktopBridge) return
  const res = await desktopBridge.pickDirectory()
  if (res.canceled) return
  if (!res.ok || !res.path) { toastError(res.error, { fallback: 'settings.migrate.pickFailed' }); return }
  migrateTarget.value = res.path
  migrateTargetFree.value = res.freeBytes ?? null
  migrateFiles.value = true
  migrateDialog.value = true
}

async function startMigrate() {
  if (!desktopBridge || !migrateTarget.value) return
  migrating.value = true
  beginMigrate()
  try {
    await desktopBridge.startMigration({ targetDir: migrateTarget.value, migrateFiles: migrateFiles.value })
    // 成功的完成提示与页面刷新由全局进度订阅（app.vue）处理
  } catch (e) {
    endMigrate()
    toastError(e, { fallback: 'settings.migrate.failed' })
  } finally {
    migrating.value = false
    migrateDialog.value = false
    stopUsagePoll()
  }
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return '—'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

// ===== 应用内更新（与顶栏 AppUpdateButton 共享同一全局更新状态） =====
const {
  releaseUrl,
  updateState,
  updateChecking,
  updateDownloading,
  updateProgress,
  updateApplying,
  serverUpdateMode,
  refreshUpdateState,
  checkUpdate: runCheckUpdate,
  downloadUpdate: runDownloadUpdate,
  applyUpdate: runApplyUpdate,
} = useAppUpdater()

async function checkUpdate() {
  await runCheckUpdate({
    upToDateMessage: t('settings.about.upToDate'),
    failedFallback: 'settings.about.checkFailedToast',
  })
}

async function downloadUpdate() {
  await runDownloadUpdate({
    doneMessage: t('settings.about.downloadDone'),
    failedFallback: 'settings.about.downloadFailed',
  })
}

async function applyUpdate() {
  await runApplyUpdate({
    serverStartedMessage: t('settings.about.serverApplyStarted'),
    desktopFailedFallback: 'settings.about.installFailed',
    serverFailedFallback: 'settings.about.serverApplyFailed',
  })
}

watch(tab, (t) => {
  if (t === 'about') refreshUpdateState()
  if (t === 'bgm') {
    loadBgmLibrary()
    loadVoiceLibrary()
    loadSfxLibrary()
  } else {
    if (settingsBgmAudioEl.value) { settingsBgmAudioEl.value.pause(); bgmPlayingId.value = null }
    if (settingsVoiceAudioEl.value) { settingsVoiceAudioEl.value.pause(); voicePlayingId.value = null }
    if (settingsSfxAudioEl.value) { settingsSfxAudioEl.value.pause(); sfxPlayingId.value = null }
  }
  // 进入 Agent 页总是按当前内容语言重载（幂等）：兜住「先切语言、后进 Agent」的时序
  if (t === 'agents') {
    loadAgentPrompt(selectedAgent.value)
    loadAllSkills()
    loadExternalSkillsStatus()
  }
})

const audioSubTab = ref('bgm')
function switchAudioSubTab(next) {
  audioSubTab.value = next
  if (settingsBgmAudioEl.value) { settingsBgmAudioEl.value.pause(); bgmPlayingId.value = null }
  if (settingsVoiceAudioEl.value) { settingsVoiceAudioEl.value.pause(); voicePlayingId.value = null }
  if (settingsSfxAudioEl.value) { settingsSfxAudioEl.value.pause(); sfxPlayingId.value = null }
  if (next === 'voice' && !voiceLibrary.value.length) loadVoiceLibrary()
  if (next === 'sfx' && !sfxLibrary.value.length) loadSfxLibrary()
}

// ===== 配乐曲库管理 =====
const BGM_MOOD_OPTIONS = [
  { value: 'warm_healing', labelZh: '温情治愈 / 甜宠', labelEn: 'Warm / Romance' },
  { value: 'conflict_tension', labelZh: '冲突压迫 / 对峙', labelEn: 'Conflict / Tension' },
  { value: 'dark_suspense', labelZh: '悬疑反转 / 暗夜', labelEn: 'Dark / Suspense' },
  { value: 'sad_destiny', labelZh: '虐心哭戏 / 宿命', labelEn: 'Sad / Destiny' },
  { value: 'quirky_irony', labelZh: '荒诞反讽 / 搞笑', labelEn: 'Quirky / Comedy' },
  { value: 'climax_epic', labelZh: '高燃打脸 / 决战', labelEn: 'Climax / Epic' },
]

const bgmLibrary = ref([])
const bgmLoading = ref(false)
const bgmSyncing = ref(false)
const bgmUploading = ref(false)
const bgmFilterMood = ref('all')
const bgmSearch = ref('')
const bgmUploadMood = ref('auto')
const bgmUploadTags = ref('')
const bgmPlayingId = ref(null)
const settingsBgmUploadInput = ref(null)
const settingsBgmAudioEl = ref(null)

const filteredBgmLibrary = computed(() => {
  const kw = bgmSearch.value.trim().toLowerCase()
  return bgmLibrary.value.filter((tr) => {
    if (bgmFilterMood.value !== 'all' && tr.mood !== bgmFilterMood.value) return false
    if (!kw) return true
    const hay = `${tr.title || ''} ${tr.tags || ''} ${tr.mood || ''} ${tr.prompt || ''}`.toLowerCase()
    return hay.includes(kw)
  })
})

function bgmCountByMood(mood) {
  return bgmLibrary.value.filter(t => t.mood === mood).length
}

function splitBgmTags(tags) {
  return String(tags || '').split(/[,，、;；]+/).map(s => s.trim()).filter(Boolean)
}

function bgmSourceLabel(source) {
  if (source === 'curated') return isZhUi.value ? '短剧热曲精选' : 'Curated'
  if (source === 'upload') return isZhUi.value ? '本地导入' : 'Uploaded'
  if (source === 'ai_generated') return isZhUi.value ? 'AI 生成' : 'AI Gen'
  return source || 'BGM'
}

function bgmMediaUrl(url) {
  if (!url) return ''
  if (/^https?:\/\//.test(url)) return url
  return url.startsWith('/') ? url : `/${url}`
}

async function loadBgmLibrary() {
  bgmLoading.value = true
  try {
    bgmLibrary.value = await timelineAPI.listBgm()
  } catch (e) {
    toastError(e)
  } finally {
    bgmLoading.value = false
  }
}

function toggleSettingsBgmPlay(track) {
  const el = settingsBgmAudioEl.value
  if (!el) return
  if (bgmPlayingId.value === track.id) {
    el.pause()
    bgmPlayingId.value = null
    return
  }
  el.src = bgmMediaUrl(track.audioUrl || track.audio_url)
  void el.play().catch(() => {})
  bgmPlayingId.value = track.id
}

async function handleSyncCuratedBgm() {
  bgmSyncing.value = true
  try {
    const res = await timelineAPI.syncCuratedBgm(true)
    bgmLibrary.value = res?.tracks || await timelineAPI.listBgm()
    toast.success(
      isZhUi.value
        ? `同步完成：新增 ${res?.added_count || 0} 首，跳过已有 ${res?.skipped_count || 0} 首，当前共 ${bgmLibrary.value.length} 首`
        : `Synced: +${res?.added_count || 0}, total ${bgmLibrary.value.length}`,
    )
  } catch (e) {
    toastError(e)
  } finally {
    bgmSyncing.value = false
  }
}

async function handleSettingsUploadBgm(ev) {
  const input = ev.target
  const files = Array.from(input?.files || [])
  if (input) input.value = ''
  if (!files.length) return
  bgmUploading.value = true
  let okCount = 0
  try {
    for (const file of files) {
      try {
        const created = await timelineAPI.uploadBgm(file, {
          mood: bgmUploadMood.value,
          tags: bgmUploadTags.value || undefined,
        })
        bgmLibrary.value = [created, ...bgmLibrary.value]
        okCount++
      } catch (e) {
        toastError(e)
      }
    }
    if (okCount > 0) {
      toast.success(isZhUi.value ? `已导入 ${okCount} 首配乐到工作台曲库` : `Uploaded ${okCount} track(s)`)
    }
  } finally {
    bgmUploading.value = false
  }
}

async function handleUpdateBgmMood(track, mood) {
  try {
    const updated = await timelineAPI.updateBgm(track.id, { mood })
    bgmLibrary.value = bgmLibrary.value.map(item => (item.id === track.id ? updated : item))
    toast.success(isZhUi.value ? `已更新「${track.title}」情绪分类` : 'Updated BGM mood')
  } catch (e) {
    toastError(e)
  }
}

async function handleDeleteBgmTrack(track) {
  try {
    if (bgmPlayingId.value === track.id) {
      settingsBgmAudioEl.value?.pause()
      bgmPlayingId.value = null
    }
    await timelineAPI.deleteBgm(track.id)
    bgmLibrary.value = bgmLibrary.value.filter(item => item.id !== track.id)
    toast.success(isZhUi.value ? `已删除配乐「${track.title}」` : `Deleted ${track.title}`)
  } catch (e) {
    toastError(e)
  }
}

// ===== 音色库管理（跨剧复用 + 使用记录） =====
const VOICE_GENDER_OPTIONS = [
  { value: 'male', labelZh: '男声', labelEn: 'Male' },
  { value: 'female', labelZh: '女声', labelEn: 'Female' },
  { value: 'child', labelZh: '少年 / 童声', labelEn: 'Youth / Child' },
  { value: 'elder', labelZh: '长辈 / 成熟', labelEn: 'Elder' },
  { value: 'neutral', labelZh: '中性 / 旁白', labelEn: 'Neutral' },
]

const voiceLibrary = ref([])
const voiceLoading = ref(false)
const voiceSyncing = ref(false)
const voiceUploading = ref(false)
const voiceFilterGender = ref('all')
const voiceSearch = ref('')
const voiceUploadGender = ref('auto')
const voiceUploadTags = ref('')
const voicePlayingId = ref(null)
const settingsVoiceUploadInput = ref(null)
const settingsVoiceAudioEl = ref(null)

const voiceBindTarget = ref(null)
const bindDramas = ref([])
const bindDramaId = ref('')
const bindCharId = ref('')
const bindingVoice = ref(false)

const bindDramaCharacters = computed(() => {
  const d = bindDramas.value.find(item => String(item.id) === String(bindDramaId.value))
  return (d?.characters || []).filter(c => !c.deleted_at)
})

const filteredVoiceLibrary = computed(() => {
  const kw = voiceSearch.value.trim().toLowerCase()
  return voiceLibrary.value.filter((v) => {
    if (voiceFilterGender.value !== 'all' && v.gender !== voiceFilterGender.value) return false
    if (!kw) return true
    const usedText = (v.used_by || []).map(u => `${u.drama_title} ${u.character_name}`).join(' ')
    const hay = `${v.title || ''} ${v.tags || ''} ${v.sampleText || ''} ${usedText}`.toLowerCase()
    return hay.includes(kw)
  })
})

function voiceCountByGender(g) {
  return voiceLibrary.value.filter(v => v.gender === g).length
}

function voiceSourceLabel(source) {
  if (source === 'curated') return isZhUi.value ? '免费常用' : 'Curated'
  if (source === 'ai_designed') return isZhUi.value ? 'AI 音色设计' : 'AI Designed'
  return isZhUi.value ? '本地上传' : 'Uploaded'
}

async function loadVoiceLibrary() {
  voiceLoading.value = true
  try {
    voiceLibrary.value = await voiceLibraryAPI.list()
  } catch (e) {
    toastError(e)
  } finally {
    voiceLoading.value = false
  }
}

function toggleSettingsVoicePlay(v) {
  const el = settingsVoiceAudioEl.value
  if (!el) return
  if (voicePlayingId.value === v.id) {
    el.pause()
    voicePlayingId.value = null
    return
  }
  el.src = bgmMediaUrl(v.audioUrl || v.audio_url)
  void el.play().catch(() => {})
  voicePlayingId.value = v.id
}

async function handleSyncCuratedVoices() {
  voiceSyncing.value = true
  try {
    const res = await voiceLibraryAPI.syncCurated(true)
    voiceLibrary.value = res?.tracks || await voiceLibraryAPI.list()
    toast.success(
      isZhUi.value
        ? `同步完成：新增 ${res?.added_count || 0} 款，回填已有角色音色 ${res?.backfilled_count || 0} 款，共 ${voiceLibrary.value.length} 款`
        : `Synced ${voiceLibrary.value.length} voices`,
    )
  } catch (e) {
    toastError(e)
  } finally {
    voiceSyncing.value = false
  }
}

async function handleSettingsUploadVoice(ev) {
  const input = ev.target
  const files = Array.from(input?.files || [])
  if (input) input.value = ''
  if (!files.length) return
  voiceUploading.value = true
  let okCount = 0
  try {
    for (const file of files) {
      try {
        const created = await voiceLibraryAPI.upload(file, {
          gender: voiceUploadGender.value,
          tags: voiceUploadTags.value || undefined,
        })
        voiceLibrary.value = [created, ...voiceLibrary.value]
        okCount++
      } catch (e) {
        toastError(e)
      }
    }
    if (okCount > 0) toast.success(isZhUi.value ? `已上传 ${okCount} 款音色到音色库` : `Uploaded ${okCount} voice(s)`)
  } finally {
    voiceUploading.value = false
  }
}

async function openVoiceBindModal(v) {
  voiceBindTarget.value = v
  bindDramaId.value = ''
  bindCharId.value = ''
  try {
    const res = await dramaAPI.list()
    bindDramas.value = res?.items || []
  } catch (e) {
    toastError(e)
  }
}

async function confirmBindVoiceToChar() {
  if (!voiceBindTarget.value || !bindCharId.value) return
  bindingVoice.value = true
  try {
    await voiceLibraryAPI.bindCharacter(voiceBindTarget.value.id, Number(bindCharId.value))
    await loadVoiceLibrary()
    toast.success(isZhUi.value ? `已将音色「${voiceBindTarget.value.title}」绑定到该角色` : 'Voice bound to character')
    voiceBindTarget.value = null
  } catch (e) {
    toastError(e)
  } finally {
    bindingVoice.value = false
  }
}

async function handleUnbindVoiceFromChar(v, u) {
  try {
    await voiceLibraryAPI.unbindCharacter(v.id, u.character_id)
    await loadVoiceLibrary()
    toast.success(isZhUi.value ? `已解除《${u.drama_title}》${u.character_name} 的音色绑定` : 'Unbound voice')
  } catch (e) {
    toastError(e)
  }
}

async function handleDeleteVoiceTrack(v) {
  try {
    if (voicePlayingId.value === v.id) {
      settingsVoiceAudioEl.value?.pause()
      voicePlayingId.value = null
    }
    await voiceLibraryAPI.del(v.id)
    voiceLibrary.value = voiceLibrary.value.filter(item => item.id !== v.id)
    toast.success(isZhUi.value ? `已删除音色「${v.title}」` : `Deleted ${v.title}`)
  } catch (e) {
    toastError(e)
  }
}

// ===== 音效库管理（智能打标 + 自动引用） =====
const SFX_CATEGORY_OPTIONS = [
  { value: 'action_impact', labelZh: '动作打击', labelEn: 'Action & Impact' },
  { value: 'foley_life', labelZh: '门窗脚步', labelEn: 'Foley & Life' },
  { value: 'digital_office', labelZh: '数码职场', labelEn: 'Digital & Office' },
  { value: 'weather_env', labelZh: '天气环境', labelEn: 'Weather & Env' },
  { value: 'human_crowd', labelZh: '人群生理', labelEn: 'Human & Crowd' },
  { value: 'cinematic_transition', labelZh: '悬疑转场', labelEn: 'Cinematic & Trans' },
]

const sfxLibrary = ref([])
const sfxLoading = ref(false)
const sfxSyncing = ref(false)
const sfxUploading = ref(false)
const sfxFilterCategory = ref('all')
const sfxSearch = ref('')
const sfxUploadCategory = ref('auto')
const sfxUploadTags = ref('')
const sfxPlayingId = ref(null)
const settingsSfxUploadInput = ref(null)
const settingsSfxAudioEl = ref(null)

const filteredSfxLibrary = computed(() => {
  const kw = sfxSearch.value.trim().toLowerCase()
  return sfxLibrary.value.filter((s) => {
    if (sfxFilterCategory.value !== 'all' && s.category !== sfxFilterCategory.value) return false
    if (!kw) return true
    const hay = `${s.title || ''} ${s.tags || ''} ${s.category || ''}`.toLowerCase()
    return hay.includes(kw)
  })
})

function sfxCountByCategory(cat) {
  return sfxLibrary.value.filter(s => s.category === cat).length
}

async function loadSfxLibrary() {
  sfxLoading.value = true
  try {
    sfxLibrary.value = await timelineAPI.listSfx()
  } catch (e) {
    toastError(e)
  } finally {
    sfxLoading.value = false
  }
}

function toggleSettingsSfxPlay(s) {
  const el = settingsSfxAudioEl.value
  if (!el) return
  if (sfxPlayingId.value === s.id) {
    el.pause()
    sfxPlayingId.value = null
    return
  }
  el.src = bgmMediaUrl(s.audioUrl || s.audio_url)
  void el.play().catch(() => {})
  sfxPlayingId.value = s.id
}

async function handleSyncCuratedSfx() {
  sfxSyncing.value = true
  try {
    const res = await timelineAPI.syncCuratedSfx(true)
    sfxLibrary.value = res?.tracks || await timelineAPI.listSfx()
    toast.success(
      isZhUi.value
        ? `同步完成：新增 ${res?.added_count || 0} 条，跳过已有 ${res?.skipped_count || 0} 条，共 ${sfxLibrary.value.length} 条音效`
        : `Synced ${sfxLibrary.value.length} SFX tracks`,
    )
  } catch (e) {
    toastError(e)
  } finally {
    sfxSyncing.value = false
  }
}

async function handleSettingsUploadSfx(ev) {
  const input = ev.target
  const files = Array.from(input?.files || [])
  if (input) input.value = ''
  if (!files.length) return
  sfxUploading.value = true
  let okCount = 0
  try {
    for (const file of files) {
      try {
        const created = await timelineAPI.uploadSfx(file, {
          category: sfxUploadCategory.value,
          tags: sfxUploadTags.value || undefined,
        })
        sfxLibrary.value = [created, ...sfxLibrary.value]
        okCount++
      } catch (e) {
        toastError(e)
      }
    }
    if (okCount > 0) toast.success(isZhUi.value ? `已上传 ${okCount} 条音效并自动打标` : `Uploaded ${okCount} SFX`)
  } finally {
    sfxUploading.value = false
  }
}

async function handleUpdateSfxCategory(s, category) {
  try {
    const updated = await timelineAPI.updateSfx(s.id, { category })
    sfxLibrary.value = sfxLibrary.value.map(item => (item.id === s.id ? updated : item))
    toast.success(isZhUi.value ? `已更新「${s.title}」分类` : 'Updated SFX category')
  } catch (e) {
    toastError(e)
  }
}

async function handleDeleteSfxTrack(s) {
  try {
    if (sfxPlayingId.value === s.id) {
      settingsSfxAudioEl.value?.pause()
      sfxPlayingId.value = null
    }
    await timelineAPI.deleteSfx(s.id)
    sfxLibrary.value = sfxLibrary.value.filter(item => item.id !== s.id)
    toast.success(isZhUi.value ? `已删除音效「${s.title}」` : `Deleted ${s.title}`)
  } catch (e) {
    toastError(e)
  }
}

useDismissibleLayer({
  open: cfgDialog,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { cfgDialog.value = false },
})
useDismissibleLayer({
  open: addSkillDialog,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!creatingSkill.value) addSkillDialog.value = false },
})
useDismissibleLayer({
  open: styleDialog,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { styleDialog.value = false },
})
useDismissibleLayer({
  open: migrateDialog,
  priority: LAYER_PRIORITY.MODAL,
  onDismiss: () => { if (!migrating.value) migrateDialog.value = false },
})

onBeforeUnmount(stopUsagePoll)
</script>

<style scoped>
.banned-body { display: flex; flex-direction: column; gap: 10px; padding: 16px 22px 18px; }
.banned-textarea { width: 100%; min-height: 120px; font-family: var(--font-mono); font-size: 13px; line-height: 1.7; resize: vertical; }
.banned-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

.settings-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-base);
}

.settings-layout {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  padding-top: 0;
}

.settings-nav {
  width: 216px;
  flex-shrink: 0;
  margin-bottom: 0;
  padding: 20px 12px;
  border-radius: 0;
  background: var(--bg-0);
  border: none;
  border-right: 1px solid var(--border);
  box-shadow: none;
  overflow-y: auto;
}
.nav-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.nav-group-label {
  display: block;
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  padding: 4px 12px 6px;
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  font-size: 13px;
  font-weight: 550;
  border: none;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  white-space: nowrap;
  width: 100%;
  text-align: left;
  transition: all 0.15s var(--ease-out);
}
.nav-item:hover { background: var(--bg-hover); color: var(--text-0); }
.nav-item.active {
  background: var(--accent-bg);
  color: var(--accent-text);
  font-weight: 650;
  box-shadow: none;
}
:root[data-theme="dark"] .nav-item.active {
  background: var(--accent-bg);
}
.nav-item:focus-visible { outline: none; box-shadow: 0 0 0 2.5px var(--button-focus); }

.settings-content { flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.settings-scroll { height: 100%; overflow-y: auto; padding: 24px 32px 96px; animation: fadeUp 0.32s var(--ease-out); }
.settings-scroll > .card + .card { margin-top: 18px; }
.settings-scroll > * { width: 100%; }
.settings-head { margin-bottom: 22px; }
.settings-title { font-size: 24px; font-weight: 750; letter-spacing: -0.025em; color: var(--text-0); }
.settings-desc { font-size: 13.5px; color: var(--text-2); margin-top: 5px; }

/* Quick Setup Hero Card */
.quick-card {
  padding: 24px 26px;
  margin-bottom: 18px;
  border-radius: 24px;
  background:
    radial-gradient(100% 130% at 0% 0%, var(--accent-bg) 0%, transparent 60%),
    var(--surface-raised);
  box-shadow: var(--shadow-md);
}
.quick-card-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.setup-title { font-size: 15.5px; font-weight: 700; color: var(--text-0); }
.setup-desc { font-size: 13px; color: var(--text-2); margin-bottom: 14px; }
.huobao-site-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--accent-text);
  text-decoration: none;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
}
.huobao-site-link:hover { text-decoration: underline; }
.huobao-quick-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 10px;
  align-items: center;
}
.quick-catalog-toggle-row {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.quick-catalog-summary {
  font-size: 12px;
  color: var(--text-3);
}
.quick-catalog-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}
.quick-catalog-toggle:hover { color: var(--text-0); border-color: var(--border-hover); }
.quick-catalog-toggle svg { transition: transform 0.18s; }
.quick-catalog-toggle svg.is-open { transform: rotate(180deg); }

.hqm-grid {
  margin-top: 12px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 980px) {
  .hqm-grid { grid-template-columns: 1fr; }
}
.hqm-col {
  padding: 12px;
  border-radius: 14px;
  background: var(--bg-1);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.hqm-col-title {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-2);
  letter-spacing: 0.03em;
}
.hqm-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.hqm-provider {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--bg-2);
  color: var(--text-1);
  font-size: 10.5px;
  font-weight: 650;
  text-transform: uppercase;
}
.hqm-provider-icon { width: 12px; height: 12px; object-fit: contain; border-radius: 3px; }
.hqm-chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.hqm-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 7px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-0);
  color: var(--text-2);
  font-size: 11px;
}
.hqm-chip.is-default {
  border-color: var(--accent-border);
  background: var(--accent-bg);
  color: var(--accent-text);
  font-weight: 650;
}
.hqm-chip-price {
  font-size: 10px;
  color: var(--text-3);
  padding-left: 6px;
  border-left: 1px solid var(--border-subtle);
}

.ai-filter-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.ai-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

/* Model Chips Editor */
.model-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-2);
  background: var(--bg-1);
  cursor: pointer;
  user-select: none;
  transition: all 0.16s;
}
.model-chip:hover { border-color: var(--accent-border); color: var(--text-0); }
.model-chip.is-default { color: var(--accent-text); font-weight: 600; border-color: var(--accent-border); background: var(--accent-bg); }
.model-chip em {
  font-style: normal;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 650;
  color: var(--accent-text);
  background: var(--accent-bg);
}
.model-chip-x {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}
.model-chip-x:hover { color: var(--error); background: var(--bg-3); }
.model-add-row { display: flex; gap: 8px; }
.model-add-row .input { flex: 1; }

/* Manual Provider Templates */
.setup-panel { padding: 20px 24px; margin-bottom: 18px; border-radius: 24px; }
.setup-panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
}
.setup-panel-head.compact { margin-bottom: 12px; }
.template-row { display: flex; flex-wrap: wrap; gap: 8px; }
.template-type-chip,
.preset-pill {
  min-height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: var(--radius-pill);
  background: var(--bg-2);
  color: var(--text-1);
  font-size: 12px;
  font-weight: 550;
  line-height: 1;
  cursor: pointer;
  transition: all 0.18s var(--ease-out);
}
.template-type-chip:hover,
.preset-pill:hover {
  background: var(--accent-bg);
  color: var(--accent-text);
}

/* Segmented Pill Picker */
.lang-picker {
  display: inline-flex;
  gap: 2px;
  padding: 4px;
  border-radius: var(--radius-pill);
  background: var(--overlay-track);
}
.lang-option {
  min-height: 28px;
  padding: 0 14px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 550;
  line-height: 1;
  cursor: pointer;
  transition: all 0.18s var(--ease-out);
  white-space: nowrap;
}
.lang-option:hover { color: var(--text-0); }
.lang-option.on {
  background: var(--seg-active-bg);
  color: var(--text-0);
  font-weight: 650;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08);
}

/* Service Groups */
.settings-title:focus { outline: none; }
.sections { display: flex; flex-direction: column; gap: 18px; }
.svc-group { overflow: hidden; border-radius: var(--radius-lg); box-shadow: var(--elev-1); contain: layout style; }
.svc-group-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px 22px;
  border-bottom: 1px solid var(--border-subtle);
}
.svc-group-heading { min-width: 0; }
.svc-group-title { font-size: 14.5px; font-weight: 700; color: var(--text-0); }
.svc-group-sub { font-size: 12px; color: var(--text-2); margin-top: 2px; }
.config-row { display: flex; align-items: center; gap: 14px; min-height: 52px; padding: 12px 22px; }
.config-row + .config-row { border-top: 1px solid var(--border-subtle); }
.ai-config-row {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 22px;
  transition: opacity 0.16s;
}
.ai-config-row.is-disabled { opacity: 0.6; }
.ai-config-row + .ai-config-row { border-top: 1px solid var(--border-subtle); }
.config-row-top {
  display: flex;
  align-items: center;
  gap: 12px;
}
.config-header-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.config-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.tag-firemux {
  background: rgba(255, 176, 118, 0.14);
  color: #f59e0b;
  border: 1px solid rgba(255, 176, 118, 0.28);
}
.tag-tokensatu {
  background: rgba(16, 163, 127, 0.14);
  color: #10a37f;
  border: 1px solid rgba(16, 163, 127, 0.3);
}

/* 拓途办公 · 企业内部聚合中转专属品牌面板 */
.tuotu-brand-panel {
  padding: 24px 26px;
  margin-bottom: 24px;
  border-radius: 22px;
  border: 1px solid color-mix(in srgb, #10a37f 26%, var(--border));
  background:
    radial-gradient(90% 120% at 0% 0%, rgba(16, 163, 127, 0.11) 0%, transparent 58%),
    radial-gradient(60% 100% at 100% 0%, var(--accent-bg) 0%, transparent 55%),
    var(--surface-raised);
  box-shadow: var(--shadow-md);
}
.tuotu-hero-head {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  margin-bottom: 14px;
}
.tuotu-logo-mark {
  width: 44px;
  height: 44px;
  border-radius: 13px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  font-weight: 800;
  color: #ffffff;
  letter-spacing: -0.02em;
  background: linear-gradient(135deg, #0ea57a 0%, #0d9488 52%, #2563eb 100%);
  box-shadow: 0 6px 16px rgba(14, 165, 122, 0.25);
}
.tuotu-hero-copy {
  flex: 1;
  min-width: 0;
}
.tuotu-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.tuotu-brand-name {
  font-size: 18px;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: var(--text-0);
}
.tuotu-brand-sub {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-2);
}
.tuotu-brand-copy {
  margin-top: 6px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-2);
}
.tuotu-console-link {
  flex-shrink: 0;
  margin-top: 2px;
}
.tag-tuotu-brand {
  background: rgba(16, 163, 127, 0.14);
  color: #0d9488;
  border: 1px solid rgba(16, 163, 127, 0.3);
  font-weight: 650;
}
:root[data-theme="dark"] .tag-tuotu-brand {
  color: #34d399;
}
.tag-tuotu-default {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: var(--accent-bg);
  color: var(--accent-text);
  border: 1px solid var(--accent-border);
  font-weight: 650;
}
.tuotu-pillars {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.tuotu-pillar {
  display: inline-flex;
  align-items: center;
  padding: 4px 11px;
  border-radius: var(--radius-pill);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-1);
  background: color-mix(in srgb, var(--bg-1) 82%, transparent);
  border: 1px solid var(--border-subtle);
}
.tuotu-key-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
  margin-bottom: 16px;
}
@media (max-width: 780px) {
  .tuotu-key-bar { grid-template-columns: 1fr; }
  .tuotu-hero-head { flex-wrap: wrap; }
}
.tuotu-probe-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  margin: -8px 0 14px;
  border-radius: 10px;
  font-size: 12px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-1);
}
.tuotu-probe-banner.ok { border-color: rgba(16, 163, 127, 0.35); }
.tuotu-probe-banner.bad { border-color: rgba(239, 68, 68, 0.35); }

.tuotu-cap-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.tuotu-cap-card {
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--border-subtle);
  background: color-mix(in srgb, var(--bg-0) 86%, var(--bg-1));
  transition: border-color 0.16s, opacity 0.16s;
}
.tuotu-cap-card:hover {
  border-color: var(--border-hover);
}
.tuotu-cap-card.is-disabled {
  opacity: 0.6;
}
.tuotu-cap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.tuotu-cap-title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.tuotu-cap-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text-0);
}
.tuotu-cap-count {
  font-size: 11.5px;
  color: var(--text-3);
}
.tuotu-cap-sub {
  font-size: 12px;
  color: var(--text-3);
  margin: 4px 0 10px;
}
.tuotu-cap-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.tuotu-restore-btn {
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--accent-border);
  background: transparent;
  color: var(--accent-text);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tuotu-restore-btn:hover {
  background: var(--accent-bg);
}
.tuotu-model-list {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.tuotu-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.tuotu-chip.is-preview {
  cursor: default;
  opacity: 0.78;
}
.tuotu-chip-icon {
  width: 13px;
  height: 13px;
  object-fit: contain;
  border-radius: 3px;
  flex-shrink: 0;
}

/* 专区二：自定义与第三方直连服务分区头 */
.custom-zone-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  padding-top: 8px;
  margin-bottom: 14px;
  border-top: 1px solid var(--border-subtle);
}
.custom-zone-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.custom-zone-title {
  font-size: 16px;
  font-weight: 720;
  color: var(--text-0);
}
.custom-zone-desc {
  font-size: 12.5px;
  color: var(--text-3);
  margin-top: 3px;
}
.provider-badge {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 14px;
  color: #ffffff;
  background: var(--accent);
}
.provider-badge[data-provider="openai"] { background: #10a37f; }
.provider-badge[data-provider="gemini"] { background: #4285f4; }
.provider-badge[data-provider="volcengine"] { background: #ff5c39; }
.provider-badge.has-icon { background: var(--bg-2); border: 1px solid var(--border-subtle); }
.provider-badge-icon { width: 19px; height: 19px; object-fit: contain; }
.config-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.config-line { display: flex; align-items: center; gap: 7px; min-width: 0; flex-wrap: wrap; }
.config-name { font-size: 14px; font-weight: 650; color: var(--text-0); }
.config-sub { font-size: 11.5px; color: var(--text-3); }
.config-models {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-left: 48px;
}
.cfg-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--bg-1);
  color: var(--text-1);
  font-family: var(--font-mono);
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.15s;
}
.cfg-model-chip:hover {
  border-color: var(--accent-border);
  color: var(--accent-text);
  background: var(--accent-bg);
}
.cfg-model-chip.is-default {
  border-color: var(--accent-border);
  background: var(--accent-bg);
  color: var(--accent-text);
  font-weight: 650;
  cursor: default;
}
.cfg-model-star { fill: currentColor; flex-shrink: 0; }
.cfg-model-name { white-space: nowrap; }
.cfg-model-price {
  margin-left: 2px;
  padding-left: 6px;
  border-left: 1px solid var(--border-subtle);
  font-size: 10.5px;
  font-weight: 500;
  color: var(--text-3);
  white-space: nowrap;
}
.cfg-model-chip.is-default .cfg-model-price {
  color: var(--accent-text);
  border-left-color: var(--accent-border);
  opacity: 0.85;
}
.cfg-model-more {
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}
.cfg-model-more:hover {
  color: var(--accent-text);
  border-color: var(--accent-border);
  background: var(--accent-bg);
}
.config-empty { font-size: 12.5px; color: var(--text-3); padding: 16px 22px; }
.config-switch { display: inline-flex; flex-shrink: 0; cursor: pointer; }
.btn-icon.btn-sm { width: 30px; min-width: 30px; height: 30px; min-height: 30px; }

/* Agent Studio */
.agent-card { overflow: hidden; border-radius: 24px; }
.agent-type-badge {
  width: 36px;
  height: 36px;
  border-radius: 12px;
  background: var(--accent-bg);
  color: var(--accent-text);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  flex-shrink: 0;
}
.agent-card-body { padding: 18px 22px 20px; display: flex; flex-direction: column; gap: 14px; }
.agent-card-foot { display: flex; align-items: center; gap: 8px; padding-top: 4px; }

.agent-pane-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--border-subtle);
}
.agent-pane-tabs-wrap { padding: 0; margin-bottom: 16px; overflow: hidden; border-radius: 24px; }
.agent-pane-tabs-nav {
  display: inline-flex;
  padding: 4px;
  background: var(--overlay-track);
  border-radius: var(--radius-pill);
}
.agent-pane-tab {
  padding: 6px 18px;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-2);
  font: 600 12.5px var(--font-body);
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.18s;
}
.agent-pane-tab:hover { color: var(--text-0); }
.agent-pane-tab.active { background: var(--seg-active-bg); color: var(--text-0); box-shadow: var(--shadow-xs); }

.agent-lang-follow { font-size: 11.5px; }
.agent-fallback-tag { margin-left: 6px; background: var(--bg-2); color: var(--text-3); font-size: 10.5px; }

.agent-prompt-input { min-height: max(320px, calc(100vh - 380px)); font-family: var(--font-mono); font-size: 13px; line-height: 1.75; resize: vertical; }
.skill-content-input { min-height: max(300px, calc(100vh - 440px)); font-family: var(--font-mono); font-size: 13px; line-height: 1.75; resize: vertical; }

/* Agents & Skills Split View */
.skills-layout {
  display: flex;
  height: 100%;
  max-width: 1200px;
  width: 100%;
  margin: 0 auto;
  gap: 20px;
  padding: 14px 36px 40px;
  overflow: hidden;
}
.skills-agent-list {
  width: 230px;
  flex-shrink: 0;
  border-radius: 24px;
  background: var(--island-bg);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid var(--island-border);
  box-shadow: var(--shadow-card);
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  padding: 14px 10px;
}
.skills-agent-title {
  font-size: 11px;
  font-weight: 650;
  color: var(--text-3);
  padding: 6px 12px 4px;
}
.skills-agent-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 12px;
  font-size: 13px;
  font-weight: 550;
  cursor: pointer;
  border: none;
  border-radius: 14px;
  background: transparent;
  color: var(--text-2);
  transition: all 0.18s var(--ease-out);
  width: 100%;
  text-align: left;
}
.skills-agent-item:hover { background: var(--bg-hover); color: var(--text-0); }
.skills-agent-item.active {
  background: var(--bg-0);
  color: var(--text-0);
  font-weight: 650;
  box-shadow: var(--shadow-xs);
}
:root[data-theme="dark"] .skills-agent-item.active { background: var(--bg-2); }
.skills-agent-item .agent-type-badge { width: 26px; height: 26px; border-radius: 8px; font-size: 13px; }
.skills-agent-label { flex: 1; min-width: 0; }
.skill-count-badge {
  font-size: 10.5px;
  font-weight: 650;
  background: var(--overlay-track);
  color: var(--text-2);
  padding: 1px 7px;
  border-radius: var(--radius-pill);
}
.skills-agent-item.active .skill-count-badge { background: var(--accent-bg); color: var(--accent-text); }
.skills-main { flex: 1; min-width: 0; }
.skills-main.settings-scroll { padding: 4px 4px 40px; }
.skills-head { display: flex; align-items: flex-start; gap: 12px; }
.skills-head .settings-title { line-height: 28px; }
.skills-head-badge { width: 34px; height: 34px; font-size: 16px; }
.skills-head-copy { min-width: 0; }
.skills-empty { padding: 48px 24px; text-align: center; border-radius: 24px; }
.skills-empty-icon {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  margin: 0 auto 12px;
  background: var(--accent-bg);
  color: var(--accent-text);
  display: flex;
  align-items: center;
  justify-content: center;
}
.skills-empty-title { font-size: 15px; font-weight: 650; color: var(--text-0); }
.skills-empty-desc { font-size: 12.5px; color: var(--text-2); margin-top: 4px; }

.skill-list { display: flex; flex-direction: column; gap: 12px; }
.skill-card { overflow: hidden; border-radius: 20px; transition: opacity 0.15s; }
.skill-card.is-disabled { opacity: 0.65; }
.skill-card-head { display: flex; align-items: center; gap: 10px; padding: 14px 18px; cursor: pointer; transition: background 0.15s; }
.skill-card-head:hover { background: var(--bg-hover); }
.skill-card-body { padding: 16px 18px 18px; display: flex; flex-direction: column; gap: 12px; border-top: 1px solid var(--border-subtle); }
.skill-card-foot { display: flex; align-items: center; gap: 8px; }
.skill-meta-row { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.skill-trigger-chip { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; background: var(--bg-2); color: var(--text-2); border: 1px solid var(--border-subtle); }
.skill-toggle-btn { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--border); background: var(--bg-2); color: var(--text-2); cursor: pointer; transition: all 0.15s; flex-shrink: 0; }
.skill-toggle-btn .skill-toggle-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--text-3); }
.skill-toggle-btn.on { border-color: color-mix(in srgb, var(--success, #22c55e) 45%, transparent); background: color-mix(in srgb, var(--success, #22c55e) 12%, transparent); color: var(--success, #16a34a); }
.skill-toggle-btn.on .skill-toggle-dot { background: var(--success, #22c55e); }
.skill-refs-box { padding: 10px 12px; border-radius: 12px; background: var(--bg-2); border: 1px solid var(--border-subtle); }
.skill-refs-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; font-weight: 600; color: var(--text-1); margin-bottom: 6px; }
.skill-refs-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.skill-ref-chip { font-size: 11px; padding: 3px 8px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-1); color: var(--text-1); cursor: pointer; transition: all 0.15s; }
.skill-ref-chip:hover, .skill-ref-chip.active { border-color: var(--accent); color: var(--accent-text); background: var(--accent-bg); }
.skill-ref-preview { margin-top: 8px; max-height: 240px; overflow: auto; padding: 10px 12px; border-radius: 10px; background: var(--bg-0); border: 1px solid var(--border-subtle); font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }

/* External Agent Skills Installer */
.ext-agents-wrap { display: flex; flex-direction: column; gap: 14px; }
.ext-section { padding: 16px 18px; border-radius: 20px; display: flex; flex-direction: column; gap: 12px; }
.ext-section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ext-section-title { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 650; color: var(--text-0); }
.ext-cli-grid { display: flex; flex-direction: column; gap: 8px; }
.ext-cli-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 12px; background: var(--bg-2); border: 1px solid var(--border-subtle); }
.ext-cli-label { font-size: 11.5px; color: var(--text-2); width: 116px; flex-shrink: 0; }
.ext-cli-code { flex: 1; min-width: 0; font-size: 11.5px; color: var(--text-0); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ext-agent-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
.ext-agent-tile { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 14px; border: 1px solid var(--border-subtle); background: var(--bg-1); cursor: pointer; transition: all 0.15s; }
.ext-agent-tile:hover { border-color: var(--border); background: var(--bg-hover); }
.ext-agent-tile.selected { border-color: color-mix(in srgb, var(--accent) 45%, transparent); background: color-mix(in srgb, var(--accent) 6%, var(--bg-1)); }
.ext-agent-tile input[type="checkbox"] { margin-top: 3px; accent-color: var(--accent); cursor: pointer; }
.ext-agent-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.ext-agent-name-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ext-agent-name { font-size: 12.5px; font-weight: 600; color: var(--text-0); }
.ext-agent-path { font-size: 10.5px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ext-agent-state { font-size: 11px; margin-top: 2px; }
.ext-state-ok { color: var(--success, #16a34a); font-weight: 550; }
.ext-state-warn { color: var(--accent-text); font-weight: 550; }
.ext-skill-list { display: flex; flex-direction: column; gap: 10px; }
.ext-skill-row { display: flex; align-items: flex-start; gap: 12px; padding: 10px 12px; border-radius: 14px; background: var(--bg-1); border: 1px solid var(--border-subtle); }

/* Shared Fields & Dialogs */
.field { display: flex; flex-direction: column; gap: 6px; }
.field-label { font-size: 12.5px; font-weight: 600; color: var(--text-1); }
.field-hint { font-size: 11.5px; color: var(--text-3); margin-top: 2px; }
.required { color: var(--error); }
.field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }

.config-dialog { width: min(720px, calc(100vw - 40px)); }
.config-dialog-body { display: flex; flex-direction: column; gap: 14px; }
.skill-dialog { width: 448px; }
.skill-dialog-body { display: flex; flex-direction: column; gap: 12px; }
.skill-id-error { color: var(--error); }
.dialog-sub { margin-top: 4px; font-size: 12.5px; color: var(--text-2); }
.test-draft-btn { margin-right: auto; }
.preset-picker { display: flex; flex-wrap: wrap; gap: 8px; }
.test-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-radius: 16px;
  padding: 12px 16px;
  background: var(--bg-1);
}
.test-result.ok { background: var(--success-bg); }
.test-result.bad { background: var(--error-bg); }
.test-result-head { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text-0); }
.test-result-url,
.test-result-preview { font-size: 11.5px; color: var(--text-2); word-break: break-all; }

.storage-breakdown { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
.bgm-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; }
.bgm-upload-meta-row { display: flex; align-items: center; gap: 10px; padding: 10px 16px 14px; flex-wrap: wrap; }
.bgm-select { width: 190px; }
.bgm-tags-input { flex: 1; min-width: 220px; }
.bgm-filter-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--border-subtle); flex-wrap: wrap; }
.bgm-mood-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.bgm-pill { border: 1px solid var(--border); background: var(--bg-1); color: var(--text-2); border-radius: 999px; padding: 4px 10px; font-size: 11.5px; cursor: pointer; transition: all 0.15s ease; }
.bgm-pill:hover { color: var(--text-0); border-color: var(--accent); }
.bgm-pill.on { background: var(--accent-bg); color: var(--accent); border-color: var(--accent); font-weight: 600; }
.bgm-search-input { width: 210px; }
.bgm-track-list { display: flex; flex-direction: column; }
.bgm-track-row { align-items: center; gap: 12px; }
.bgm-play-btn { flex-shrink: 0; }
.bgm-tag-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.bgm-tag-chip { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; background: var(--bg-2); color: var(--text-2); }
.bgm-row-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.bgm-inline-mood { width: 150px; font-size: 12px; }
.audio-subtabs { display: inline-flex; gap: 6px; margin-top: 12px; padding: 4px; border-radius: 12px; background: var(--bg-2); border: 1px solid var(--border-subtle); }
.audio-subtab { display: inline-flex; align-items: center; gap: 6px; padding: 6px 14px; border-radius: 9px; border: none; background: transparent; color: var(--text-2); font-size: 12.5px; font-weight: 600; cursor: pointer; transition: all 0.15s ease; }
.audio-subtab:hover { color: var(--text-0); }
.audio-subtab.on { background: var(--bg-0); color: var(--accent); box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
.voice-usage-line { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-top: 5px; font-size: 11px; }
.voice-usage-label { color: var(--text-3); }
.voice-usage-badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; background: var(--accent-bg); color: var(--accent); font-weight: 500; font-size: 11px; }
.voice-unbind-x { border: none; background: none; color: inherit; cursor: pointer; padding: 0 2px; font-size: 12px; line-height: 1; opacity: 0.7; }
.voice-unbind-x:hover { opacity: 1; color: var(--error); }
.voice-usage-empty { color: var(--text-3); font-size: 11px; opacity: 0.8; }
.voice-bind-dialog { width: min(460px, 92vw); }
.voice-bind-body { display: flex; flex-direction: column; gap: 14px; padding: 14px 18px; }
.migrate-warn { color: var(--error); }
.update-bar {
  width: 220px;
  height: 6px;
  border-radius: 99px;
  background: var(--bg-3);
  overflow: hidden;
  margin-top: 6px;
}
.update-bar-fill {
  height: 100%;
  border-radius: 99px;
  background: var(--accent);
  transition: width 0.2s ease;
}

.assistant-float-switch-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  margin-bottom: 10px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-1);
}
.assistant-float-switch-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-1);
  white-space: nowrap;
}

@media (max-width: 860px) {
  .settings-layout { padding-top: 74px; }
  .settings-scroll { padding: 14px 18px 44px; }
  .huobao-quick-row { grid-template-columns: 1fr; }
  .skills-layout { flex-direction: column; padding: 10px 18px 36px; overflow-y: auto; }
  .skills-agent-list { width: 100%; flex-direction: row; overflow-x: auto; padding: 8px; border-radius: 999px; }
  .skills-agent-title { display: none; }
  .skills-agent-item { width: auto; white-space: nowrap; border-radius: 999px; }
}
</style>
