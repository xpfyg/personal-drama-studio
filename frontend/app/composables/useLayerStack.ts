/**
 * 全局 Esc 弹层层级关闭栈（useLayerStack）
 *
 * 排序规则（严格后进先出 LIFO）：
 * - 以打开顺序 seq 为主排序：最后打开的层（例如弹窗内新展开的 BaseSelect / AppMenu 下拉）永远在栈顶最先关闭；
 * - priority 仅在同一时刻并列注册时做次级裁决；
 * - 全局 keydown 注册在冒泡阶段，若目标输入框已自行处理 Esc 并 preventDefault（如 NLE 内联字幕编辑取消），本栈自动跳过。
 */
import { onBeforeUnmount, watch, type ComputedRef, type Ref } from 'vue'

function isComposingEvent(ev: Pick<KeyboardEvent, 'isComposing'> & { keyCode?: number }): boolean {
  return Boolean(ev.isComposing || ev.keyCode === 229)
}

export interface LayerEntry {
  id: string
  priority: number
  seq: number
  close: () => void
}

export const LAYER_PRIORITY = {
  NLE: 10,
  FLOATING_ASSISTANT: 20,
  DRAWER: 30,
  POPOVER: 40,
  MODAL: 50,
  LIGHTBOX: 55,
  CONFIRM: 60,
} as const

let nextSeq = 1
const stack: LayerEntry[] = []

export function pushDismissibleLayer(id: string, priority: number, close: () => void) {
  const idx = stack.findIndex(item => item.id === id)
  const entry: LayerEntry = { id, priority, seq: nextSeq++, close }
  if (idx >= 0) stack.splice(idx, 1, entry)
  else stack.push(entry)
}

export function removeDismissibleLayer(id: string) {
  const idx = stack.findIndex(item => item.id === id)
  if (idx >= 0) stack.splice(idx, 1)
}

export function getTopDismissibleLayer(): LayerEntry | null {
  if (!stack.length) return null
  let best = stack[0]!
  for (let i = 1; i < stack.length; i += 1) {
    const cur = stack[i]!
    if (cur.seq > best.seq || (cur.seq === best.seq && cur.priority > best.priority)) {
      best = cur
    }
  }
  return best
}

export function handleGlobalEscapeKey(ev: KeyboardEvent): boolean {
  if (ev.key !== 'Escape' || ev.defaultPrevented || isComposingEvent(ev)) return false
  const top = getTopDismissibleLayer()
  if (!top) return false
  ev.preventDefault()
  ev.stopPropagation()
  ;(ev as KeyboardEvent & { stopImmediatePropagation?: () => void }).stopImmediatePropagation?.()
  top.close()
  return true
}

export function clearDismissibleLayersForTest() {
  stack.length = 0
}

let layerCounter = 0

export function useDismissibleLayer(options: {
  open: Ref<boolean> | ComputedRef<boolean> | (() => boolean)
  priority?: number
  onDismiss: () => void
}) {
  const id = `layer-${++layerCounter}`
  const priority = options.priority ?? LAYER_PRIORITY.MODAL
  const getter = typeof options.open === 'function' ? options.open : () => Boolean(options.open.value)

  watch(
    getter,
    (isOpen) => {
      if (isOpen) pushDismissibleLayer(id, priority, options.onDismiss)
      else removeDismissibleLayer(id)
    },
    { immediate: true },
  )

  onBeforeUnmount(() => removeDismissibleLayer(id))
}
