<template>
  <div v-if="open && estimate" class="modal-mask" @click.self="$emit('close')">
    <div class="modal-box">
      <h3>确认提交 HappyWan 视频编辑</h3>
      <p class="hint">
        HappyWan 视频编辑（<code>reference_task_type="edit"</code>）按<strong>输入参考视频秒数 + 输出生成视频秒数</strong>双向计费，且输出时自动关闭模型音频以保留原片音轨。
      </p>

      <div class="stat-grid">
        <div class="stat-item">
          <span class="k">提交分段数</span>
          <span class="v">{{ estimate.segmentCount }} 段</span>
        </div>
        <div class="stat-item">
          <span class="k">模型 / 分辨率</span>
          <span class="v">{{ estimate.model || '未配置 HappyWan' }} · {{ estimate.resolution }}</span>
        </div>
        <div class="stat-item">
          <span class="k">输入参考视频</span>
          <span class="v">{{ estimate.inputVideoSec }}s</span>
        </div>
        <div class="stat-item">
          <span class="k">预计输出视频</span>
          <span class="v">约 {{ estimate.estimatedOutputVideoSec }}s</span>
        </div>
        <div class="stat-item full">
          <span class="k">双向预估总计费秒数</span>
          <span class="v accent">约 {{ estimate.totalBilledSec }} 秒</span>
        </div>
        <div v-if="estimate.estimatedCostCny !== null" class="stat-item full">
          <span class="k">Firemux 网关预估费用</span>
          <span class="v accent">¥{{ estimate.estimatedCostCny.toFixed(3) }} (${{ estimate.estimatedCostUsd?.toFixed(4) }})</span>
        </div>
      </div>

      <div v-if="!estimate.hasHappyWanConfig" class="warn-box err">
        未检测到已启用的 HappyWan 视频模型配置。请先前往「设置 → 视频模型」添加阿里云百炼或兼容网关的 <code>happywan</code> / <code>happywan-prime</code> 配置。
      </div>

      <div v-if="estimate.relayWarning" class="warn-box">
        {{ estimate.relayWarning }}
      </div>

      <div class="modal-actions">
        <button class="btn btn-ghost" @click="$emit('close')">取消</button>
        <button
          class="btn btn-primary"
          :disabled="submitting || !estimate.hasHappyWanConfig || estimate.segmentCount === 0"
          @click="$emit('confirm')"
        >
          {{ submitting ? '正在入队…' : `确认提交 ${estimate.segmentCount} 段` }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { LAYER_PRIORITY, useDismissibleLayer } from '~/composables/useLayerStack'

const props = defineProps<{
  open: boolean
  estimate: any | null
  submitting: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'confirm'): void
}>()

useDismissibleLayer({
  open: () => Boolean(props.open && props.estimate),
  priority: LAYER_PRIORITY.CONFIRM,
  onDismiss: () => { if (!props.submitting) emit('close') },
})
</script>

<style scoped>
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
  width: 480px;
  max-width: 94vw;
  background: var(--bg-0);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 20px;
}
.modal-box h3 {
  margin: 0 0 8px;
  font-size: 16px;
  color: var(--text-1);
}
.hint {
  margin: 0 0 14px;
  font-size: 12.5px;
  color: var(--text-2);
  line-height: 1.5;
}
.stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-bottom: 12px;
}
.stat-item {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.stat-item.full {
  grid-column: span 2;
}
.k {
  font-size: 11px;
  color: var(--text-3);
}
.v {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-1);
}
.v.accent {
  color: var(--accent);
}
.warn-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.4);
  color: #b45309;
  font-size: 12px;
  line-height: 1.45;
  margin-bottom: 10px;
}
.warn-box.err {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.4);
  color: #dc2626;
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
</style>
