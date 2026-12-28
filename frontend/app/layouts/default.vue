<template>
  <div class="shell">
    <!-- Unified Top Header (60px Web / 48px Native Desktop Chrome) -->
    <header class="topbar app-drag" :class="{ 'is-scrolled': contentScrolled }">
      <div class="topbar-left">
        <button class="brand" @click="navigateTo('/')">
          <div class="brand-mark">
            <Clapperboard :size="15" :stroke-width="2.1" />
          </div>
          <span class="brand-name">{{ t('app.title') }}</span>
        </button>
      </div>

      <nav class="topbar-nav">
        <NuxtLink
          to="/"
          class="nav-link"
          :class="{ active: route.path === '/' || route.path.startsWith('/drama') }"
        >
          <LayoutGrid :size="15" :stroke-width="1.9" />
          <span>{{ t('layout.nav.projects') }}</span>
        </NuxtLink>
        <NuxtLink
          to="/assets"
          class="nav-link"
          :class="{ active: route.path.startsWith('/assets') }"
        >
          <Users :size="15" :stroke-width="1.9" />
          <span>{{ t('layout.nav.assets') }}</span>
        </NuxtLink>
        <NuxtLink
          to="/replace"
          class="nav-link"
          :class="{ active: route.path.startsWith('/replace') }"
        >
          <Sparkles :size="15" :stroke-width="1.9" />
          <span>{{ t('layout.nav.replace') }}</span>
        </NuxtLink>
        <NuxtLink
          to="/remake"
          class="nav-link"
          :class="{ active: route.path.startsWith('/remake') }"
        >
          <Repeat2 :size="15" :stroke-width="1.9" />
          <span>{{ t('layout.nav.remake') }}</span>
        </NuxtLink>
        <NuxtLink
          to="/settings"
          class="nav-link"
          :class="{ active: route.path === '/settings' }"
        >
          <Settings :size="15" :stroke-width="1.9" />
          <span>{{ t('layout.nav.settings') }}</span>
          <span v-if="missingConfigLabels.length" class="nav-dot" />
        </NuxtLink>
      </nav>

      <div class="topbar-right">
        <AppUpdateButton />
        <ThemeToggle />
        <LocaleSwitcher />
      </div>
    </header>

    <!-- AI 服务未配置提示条 -->
    <div v-if="missingConfigLabels.length && route.path !== '/settings'" class="config-banner">
      <TriangleAlert :size="14" :stroke-width="1.9" />
      <span>{{ t('layout.banner.missing', { types: missingConfigLabels.join(t('common.listJoin')) }) }}</span>
      <NuxtLink to="/settings" class="config-banner-link">{{ t('layout.banner.goSettings') }} →</NuxtLink>
    </div>

    <main ref="contentEl" class="content" @scroll.capture="onContentScroll">
      <slot />
    </main>
  </div>
</template>

<script setup>
import { Clapperboard, LayoutGrid, Repeat2, Settings, Sparkles, TriangleAlert, Users } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import AppUpdateButton from '~/components/AppUpdateButton.vue'
import { aiConfigAPI } from '~/composables/useApi'

const { t, locale } = useI18n()
const route = useRoute()

const SERVICE_TYPE_LABELS = computed(() => ({
  text: t('common.serviceType.text'),
  image: t('common.serviceType.image'),
  video: t('common.serviceType.video'),
}))
const missingConfigLabels = ref([])
const contentScrolled = ref(false)
const contentEl = ref(null)

function onContentScroll(e) {
  const target = e?.target
  if (!target || typeof target.scrollTop !== 'number') return
  // 仅响应主内容区自身或页面级顶层滚动容器，忽略 textarea / 内嵌列表 / 下拉菜单等子容器滚动
  const isPrimaryScroller =
    target === contentEl.value
    || target.parentElement === contentEl.value
    || Boolean(target.classList?.contains('settings-scroll'))
    || Boolean(target.classList?.contains('studio-main'))
  if (!isPrimaryScroller) return
  contentScrolled.value = target.scrollTop > 4
}

async function checkAiConfigs() {
  try {
    const configs = await aiConfigAPI.list()
    const labels = SERVICE_TYPE_LABELS.value
    missingConfigLabels.value = Object.entries(labels)
      .filter(([type]) => !configs.some(c => c.service_type === type && c.is_active))
      .map(([, label]) => label)
  } catch { /* 配置检查失败不阻塞页面 */ }
}

onMounted(checkAiConfigs)
watch(() => route.path, () => {
  contentScrolled.value = false
  void checkAiConfigs()
})
watch(locale, checkAiConfigs)
</script>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
  background:
    radial-gradient(980px 360px at 12% -6%, rgba(79, 70, 229, 0.075), transparent 68%),
    radial-gradient(860px 320px at 88% -4%, rgba(14, 165, 233, 0.06), transparent 64%),
    var(--bg-base);
}
:root[data-theme="dark"] .shell {
  background:
    radial-gradient(980px 360px at 15% -8%, rgba(99, 102, 241, 0.13), transparent 68%),
    radial-gradient(820px 300px at 88% -5%, rgba(56, 189, 248, 0.08), transparent 64%),
    var(--bg-base);
}

.topbar {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  height: 60px;
  padding: 0 28px;
  background: var(--header-bg);
  backdrop-filter: var(--chrome-blur);
  -webkit-backdrop-filter: var(--chrome-blur);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  z-index: 20;
  transition:
    padding-left var(--dur-3) var(--ease-standard),
    padding-right var(--dur-3) var(--ease-standard),
    box-shadow var(--dur-2) var(--ease-out);
}
.topbar.is-scrolled {
  box-shadow: 0 1px 0 var(--border), var(--shadow-xs);
}
:root[data-desktop] .topbar {
  height: var(--titlebar-h);
  padding-left: max(28px, calc(var(--safe-left) + var(--chrome-pad-x)));
  padding-right: max(28px, calc(var(--safe-right) + var(--chrome-pad-x)));
}
:root[data-desktop][data-ga-docked="true"] .topbar,
:root[data-desktop].assistant-docked .topbar {
  padding-right: 28px;
}

.topbar-left {
  display: flex;
  align-items: center;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 5px 10px 5px 4px;
  border: none;
  border-radius: var(--radius);
  background: transparent;
  cursor: pointer;
  transition: background-color var(--dur-1) var(--ease-out), box-shadow var(--dur-1) var(--ease-out);
}
.brand:hover { background: var(--bg-hover); }
.brand:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.brand-mark {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #06b6d4, #4f46e5);
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(79, 70, 229, 0.28);
  overflow: hidden;
}
.brand-name { font-size: 15px; font-weight: 700; letter-spacing: -0.02em; color: var(--text-0); }

.topbar-nav {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--button-radius);
  background: var(--overlay-track);
}

.nav-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 15px;
  border-radius: calc(var(--button-radius) - 2px);
  font-size: 13px;
  font-weight: var(--fw-medium);
  color: var(--text-2);
  text-decoration: none;
  transition:
    background-color var(--dur-2) var(--ease-standard),
    color var(--dur-1) var(--ease-out),
    box-shadow var(--dur-2) var(--ease-standard);
}
.nav-link:hover { color: var(--text-0); background: var(--bg-hover); }
.nav-link:focus-visible { outline: none; box-shadow: var(--focus-ring); }
.nav-link.active {
  background: var(--seg-active-bg);
  color: var(--text-0);
  font-weight: var(--fw-semibold);
  box-shadow: var(--elev-1);
}
.nav-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warning);
}

.topbar-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}

.github-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--button-radius);
  color: var(--text-2);
  transition: all 0.16s var(--ease-out);
}
.github-link:hover { color: var(--text-0); background: var(--bg-hover); }

.config-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 24px;
  flex-shrink: 0;
  font-size: 12.5px;
  color: var(--warn-text);
  background: var(--warn-bg);
  border-bottom: 1px solid var(--warn-border);
}
.config-banner-link {
  margin-left: auto;
  font-weight: 600;
  color: var(--warn-link);
  text-decoration: none;
}
.config-banner-link:hover { text-decoration: underline; }

.content {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

@media (max-width: 680px) {
  .topbar { padding: 0 12px; }
  .brand-name { display: none; }
  .nav-link { padding: 0 11px; font-size: 12.5px; }
}
</style>
