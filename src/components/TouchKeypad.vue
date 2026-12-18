<script setup>
/**
 * 触屏数字键盘 —— 给仓库的触屏大屏（类似点餐机，没有实体键盘、系统也不弹软键盘）用。
 *
 * 只负责按键，不管输入框：父组件用 v-model 绑定字符串，自己决定什么时候提交。
 * 按键用 pointerdown 而不是 click：触屏上响应更快，也不会抢走输入框焦点（扫码枪照常能打进去）。
 *
 * 以后其他页面要兼容触屏，直接复用这个组件。
 */
const model = defineModel({ type: String, default: '' })
const props = defineProps({
  /** 最多几个字符（含前缀），到了就不再收 */
  maxlength: { type: Number, default: 0 },
  /** 输入为空时第一个数字前自动补的前缀，如 'WMS' */
  prefix: { type: String, default: '' },
  disabled: { type: Boolean, default: false },
})
const emit = defineEmits(['enter'])

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back']

function press(key) {
  if (props.disabled) return
  if (key === 'clear') { model.value = ''; return }
  if (key === 'back') {
    // 只剩前缀时一起删掉，免得员工以为删不动
    const v = model.value.slice(0, -1)
    model.value = props.prefix && v === props.prefix.slice(0, v.length) ? '' : v
    return
  }
  let v = model.value
  if (props.prefix && !v.toUpperCase().startsWith(props.prefix.toUpperCase())) v = props.prefix + v
  if (props.maxlength && v.length >= props.maxlength) return
  model.value = v + key
}
</script>

<template>
  <div class="grid grid-cols-3 gap-2 select-none" :class="disabled && 'opacity-50'">
    <button
      v-for="k in KEYS"
      :key="k"
      type="button"
      tabindex="-1"
      class="h-14 rounded-lg border text-xl font-semibold transition-colors active:scale-95"
      :class="k === 'clear' || k === 'back'
        ? 'bg-gray-100 border-gray-200 text-gray-600 active:bg-gray-200 text-base'
        : 'bg-white border-gray-300 text-gray-800 active:bg-gray-100'"
      @pointerdown.prevent="press(k)"
    >
      {{ k === 'clear' ? '清除' : k === 'back' ? '⌫' : k }}
    </button>
    <button
      type="button"
      tabindex="-1"
      class="col-span-3 h-14 rounded-lg g-btn g-btn-teal text-base"
      @pointerdown.prevent="!disabled && emit('enter')"
    >
      <slot name="enter">確定</slot>
    </button>
  </div>
</template>
