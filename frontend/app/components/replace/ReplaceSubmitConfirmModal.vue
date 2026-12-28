<template>
  <div v-if="open && estimate" class="modal-mask" @click.self="$emit('close')">
    <div class="modal-box">
      <h3>确认提交 HappyWan 全模态参考分镜复刻</h3>
      <p class="hint">
        采用纯全模态参考生成（<code>reference_task_type="reference"</code>，<strong>不传输入视频</strong>），仅按<strong>输出生成秒数单向计费</strong>（较视频编辑省 50%），彻底杜绝原片面孔与中文字幕直透。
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
          <span class="k">音频演绎模式</span>
          <span class="v">
            {{ estimate.audioOutputMode === 'native_voice' ? '模式 A · 原生音色克隆+拟音' : '模式 B · 外部译制音轨对轨' }}
          </span>
        </div>
        <div class="stat-item">
          <span class="k">资产就绪度</span>
          <span class="v">
            开场图1 {{ estimate.openingAnchorReadyCount ?? 0 }}/{{ estimate.segmentCount }} · 音色 {{ estimate.voiceRefBoundCount ?? 0 }} 人
          </span>
        </div>
        <div class="stat-item full">
          <span class="k">单向输出计费总时长（零输入视频计费）</span>
          <span class="v accent">约 {{ estimate.totalBilledSec }} 秒</span>
        </div>
        <div v-if="estimate.estimatedCostCny !== null" class="stat-item full">
          <span class="k">Firemux 网关预估费用</span>
          <span class="v accent">¥{{ estimate.estimatedCostCny.toFixed(3) }} (${{ estimate.estimatedCostUsd?.toFixed(4) }})</span>
        </div>
      </div>

      <div v-if="(estimate.openingAnchorReadyCount ?? 0) < estimate.segmentCount" class="warn-box">
        有 {{ estimate.segmentCount - (estimate.openingAnchorReadyCount ?? 0) }} 个分段尚未生成「开场构图锚点图（图1）」。建议先在步骤 ② 点击「一键准备视觉与音色资产矩阵」，以获得更高的开场构图与光影一致性（亦可直接继续生成）。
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
  width: 500px;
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
  font-size: 13px;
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
