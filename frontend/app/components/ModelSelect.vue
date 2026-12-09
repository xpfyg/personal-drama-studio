<template>
  <AppMenu v-model:open="isOpen" placement="bottom-end" :min-width="320" :max-width="640" :max-height="420">
    <template #trigger>
      <button type="button" class="model-pill" :class="{ open: isOpen }" :title="label">
        <span v-if="label" class="model-pill-label">{{ label }}</span>
        <span v-if="label" class="model-pill-sep" aria-hidden="true" />
        <img v-if="triggerIcon" :src="triggerIcon" class="model-pill-icon" alt="" />
        <span class="model-pill-val">{{ currentLabel }}</span>
        <ChevronDown :size="13" class="model-pill-arrow" :class="{ open: isOpen }" />
      </button>
    </template>

    <div v-if="label" class="app-menu-group-label">{{ label }}</div>

    <AppMenuItem v-if="!hideDefault" :selected="modelValue === ''" @click="pick('')">
      <span class="menu-icon-tile">
        <img v-if="defaultIcon" :src="defaultIcon" class="menu-provider-icon" alt="" />
        <span v-else class="menu-provider-dot" />
      </span>
      <span class="menu-opt-main">{{ effectiveDefaultLabel }}</span>
    </AppMenuItem>

    <div v-if="!hideDefault && options.length" class="app-menu-divider" />

    <template v-if="hasTuotuOptions">
      <div class="app-menu-group-label tuotu-menu-group-label">
        ✦ {{ isZh ? '拓途办公 · 企业首选' : 'Tuotu Office · Primary' }}
      </div>
      <AppMenuItem
        v-for="o in tuotuOptions"
        :key="o.key || o.model"
        :selected="modelValue === (o.key || o.model)"
        :title="`${o.model} · ${isZh ? '拓途办公' : 'Tuotu Office'}`"
        @click="pick(o.key || o.model)"
      >
        <span class="menu-icon-tile">
          <img v-if="modelIconUrl(o.provider, o.model)" :src="modelIconUrl(o.provider, o.model)" class="menu-provider-icon" alt="" />
          <span v-else class="menu-provider-dot" />
        </span>
        <span class="menu-opt-main">{{ o.model }}</span>
        <template v-if="o.priceBadge || showConfig" #trailing>
          <span class="menu-opt-trailing">
            <span v-if="o.priceBadge" class="menu-opt-price mono">{{ o.priceBadge }}</span>
            <span v-if="showConfig" class="menu-opt-badge menu-opt-badge-tuotu">{{ isZh ? '拓途办公' : 'Tuotu' }}</span>
          </span>
        </template>
      </AppMenuItem>

      <template v-if="otherOptions.length">
        <div class="app-menu-divider" />
        <div class="app-menu-group-label">{{ isZh ? '自定义 / 第三方直连' : 'Custom & Direct' }}</div>
        <AppMenuItem
          v-for="o in otherOptions"
          :key="o.key || o.model"
          :selected="modelValue === (o.key || o.model)"
          :title="`${o.model}${o.configName ? ` · ${o.configName}` : ''}`"
          @click="pick(o.key || o.model)"
        >
          <span class="menu-icon-tile">
            <img v-if="modelIconUrl(o.provider, o.model)" :src="modelIconUrl(o.provider, o.model)" class="menu-provider-icon" alt="" />
            <span v-else class="menu-provider-dot" />
          </span>
          <span class="menu-opt-main">{{ o.model }}</span>
          <template v-if="(showConfig && o.configName) || o.priceBadge" #trailing>
            <span class="menu-opt-trailing">
              <span v-if="o.priceBadge" class="menu-opt-price mono">{{ o.priceBadge }}</span>
              <span v-if="showConfig && o.configName" class="menu-opt-badge">{{ o.configName }}</span>
            </span>
          </template>
        </AppMenuItem>
      </template>
    </template>

    <AppMenuItem
      v-else
      v-for="o in options"
      :key="o.key || o.model"
      :selected="modelValue === (o.key || o.model)"
      :title="`${o.model}${o.configName ? ` · ${o.configName}` : ''}`"
      @click="pick(o.key || o.model)"
    >
      <span class="menu-icon-tile">
        <img v-if="modelIconUrl(o.provider, o.model)" :src="modelIconUrl(o.provider, o.model)" class="menu-provider-icon" alt="" />
        <span v-else class="menu-provider-dot" />
      </span>
      <span class="menu-opt-main">{{ o.model }}</span>
      <template v-if="(showConfig && o.configName) || o.priceBadge" #trailing>
        <span class="menu-opt-trailing">
          <span v-if="o.priceBadge" class="menu-opt-price mono">{{ o.priceBadge }}</span>
          <span v-if="showConfig && o.configName" class="menu-opt-badge">{{ o.configName }}</span>
        </span>
      </template>
    </AppMenuItem>
  </AppMenu>
</template>

<script setup>
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown } from 'lucide-vue-next'
import { modelIconUrl } from '~/composables/useProviderIcon'

const props = defineProps({
  label: { type: String, required: true },
  modelValue: { type: String, default: '' },
  options: { type: Array, default: () => [] },
  defaultLabel: { type: String, default: '' },
  showConfig: { type: Boolean, default: false },
  hideDefault: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue'])

const { t, locale } = useI18n()
const isZh = computed(() => String(locale.value || 'zh').startsWith('zh'))
const isOpen = ref(false)
const hasTuotuOptions = computed(() => props.options.some(o => o.isTuotu))
const tuotuOptions = computed(() => props.options.filter(o => o.isTuotu))
const otherOptions = computed(() => props.options.filter(o => !o.isTuotu))

const effectiveDefaultLabel = computed(() => props.defaultLabel || t('common.default'))
const currentOption = computed(() => props.options.find(o => (o.key || o.model) === props.modelValue) || null)
const currentLabel = computed(() => currentOption.value?.model || effectiveDefaultLabel.value)
const defaultIcon = computed(() => modelIconUrl(props.options[0]?.provider, props.options[0]?.model))
const triggerIcon = computed(() =>
  currentOption.value
    ? modelIconUrl(currentOption.value.provider, currentOption.value.model)
    : defaultIcon.value)

function pick(model) {
  emit('update:modelValue', model)
  isOpen.value = false
}
</script>

<style scoped>
.model-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-0);
  color: var(--text-1);
  font-family: var(--font-body);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: var(--button-shadow);
  transition: all 0.15s var(--ease-out);
}
.model-pill:hover,
.model-pill.open {
  background: var(--bg-hover);
  border-color: var(--border-hover);
  color: var(--text-0);
}
.model-pill.open {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-bg);
}
.model-pill:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px var(--button-focus);
}
.model-pill-label {
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 600;
}
.model-pill-sep {
  width: 1px;
  height: 12px;
  background: var(--border);
  flex-shrink: 0;
}
.model-pill-icon {
  width: 15px;
  height: 15px;
  object-fit: contain;
  border-radius: 3px;
  flex-shrink: 0;
}
.model-pill-val {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-0);
  font-weight: 600;
}
.model-pill-arrow {
  color: var(--text-3);
  transition: transform 0.18s var(--ease-out);
  flex-shrink: 0;
}
.model-pill-arrow.open { transform: rotate(180deg); color: var(--accent); }

.menu-icon-tile {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: var(--bg-1);
  border: 1px solid var(--border-subtle);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.menu-provider-icon {
  width: 14px;
  height: 14px;
  object-fit: contain;
  display: block;
}
.menu-provider-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.menu-opt-main {
  font-weight: 550;
  color: inherit;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.menu-opt-trailing {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.menu-opt-price {
  font-size: 10.5px;
  font-weight: 550;
  color: var(--accent-text, var(--accent));
  background: var(--accent-bg);
  padding: 1px 6px;
  border-radius: 5px;
  white-space: nowrap;
}
.menu-opt-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 5px;
  background: var(--bg-2);
  border: 1px solid var(--border-subtle);
  font-size: 11px;
  font-weight: 500;
  color: var(--text-2);
  white-space: nowrap;
}
.tuotu-menu-group-label {
  color: #0d9488;
  font-weight: 700;
}
:root[data-theme="dark"] .tuotu-menu-group-label {
  color: #34d399;
}
.menu-opt-badge-tuotu {
  background: rgba(16, 163, 127, 0.12);
  border-color: rgba(16, 163, 127, 0.28);
  color: #0d9488;
  font-weight: 600;
}
:root[data-theme="dark"] .menu-opt-badge-tuotu {
  color: #34d399;
}
</style>
