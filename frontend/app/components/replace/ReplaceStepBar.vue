<template>
  <header class="studio-topbar">
    <div class="bar-left">
      <button class="btn btn-ghost btn-sm" @click="navigateTo('/replace')">
        <ArrowLeft :size="15" />
        列表
      </button>
      <div class="title-block">
        <span class="proj-title">{{ project?.title || '替换工作室' }}</span>
        <span v-if="project?.duration_sec" class="proj-meta">
          {{ formatSec(project.duration_sec) }} · {{ project.fps || 24 }}fps · {{ project.width }}×{{ project.height }}
        </span>
      </div>
    </div>

    <nav class="step-pills">
      <button
        v-for="s in steps"
        :key="s.id"
        type="button"
        class="step-pill"
        :class="{ active: activeStep === s.id }"
        @click="$emit('update:activeStep', s.id)"
      >
        <span class="step-num">{{ s.num }}</span>
        <span>{{ s.label }}</span>
        <span v-if="s.badge" class="step-badge">{{ s.badge }}</span>
      </button>
    </nav>

    <div class="bar-right">
      <button class="btn btn-ghost btn-sm" @click="$emit('openSettings')">
        <SlidersHorizontal :size="14" />
        参数
      </button>
    </div>
  </header>
</template>

<script setup lang="ts">
import { ArrowLeft, SlidersHorizontal } from 'lucide-vue-next'
import { formatSec } from '~/composables/useReplaceApi'

export interface StepItem {
  id: number
  num: string
  label: string
  badge?: string
}

defineProps<{
  project: any
  activeStep: number
  steps: StepItem[]
}>()

defineEmits<{
  (e: 'update:activeStep', step: number): void
  (e: 'openSettings'): void
}>()
</script>

<style scoped>
.studio-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-0);
  flex-shrink: 0;
}
.bar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.title-block {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.proj-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 220px;
}
.proj-meta {
  font-size: 11px;
  color: var(--text-3);
}
.step-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.step-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-1);
  color: var(--text-2);
  font-size: 12.5px;
  cursor: pointer;
  transition: all 0.14s ease;
}
.step-pill:hover {
  border-color: var(--accent);
  color: var(--text-1);
}
.step-pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.step-num {
  font-weight: 700;
  font-size: 12px;
}
.step-badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  background: rgba(255, 255, 255, 0.22);
}
.step-pill:not(.active) .step-badge {
  background: var(--bg-2);
  color: var(--text-2);
}
.bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
