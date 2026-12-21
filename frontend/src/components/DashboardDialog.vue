<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';

defineProps<{ id: string; title: string; closeLabel: string }>();
defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
onMounted(() => dialog.value?.showModal());
onBeforeUnmount(() => dialog.value?.close());
</script>

<template>
  <dialog ref="dialog" :id="id" class="dashboard-dialog" :aria-labelledby="`${id}-title`"
    @click.self="dialog?.close()" @close="$emit('close')">
    <div class="dialog-top">
      <div class="dialog-heading">
        <span class="dialog-symbol" aria-hidden="true"><slot name="icon" /></span>
        <h2 :id="`${id}-title`">{{ title }}</h2>
        <button type="button" :aria-label="closeLabel" autofocus @click="dialog?.close()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
        </button>
      </div>
      <slot name="navigation" />
    </div>
    <div class="dialog-body"><slot /></div>
  </dialog>
</template>

<style scoped>
.dashboard-dialog { --inset: clamp(18px, 4vw, 28px); margin: auto; padding: 0; width: min(var(--dialog-width, 510px), calc(100% - 24px)); max-width: none; max-height: min(90dvh, 860px); overflow: hidden; border: 1px solid var(--line); border-radius: 20px; background: var(--panel); color: var(--ink); box-shadow: 0 24px 90px #0003, 0 6px 20px #0001; font-size: 14px; line-height: 1.5; }
.dashboard-dialog[open] { display: flex; flex-direction: column; }
.dashboard-dialog::backdrop { background: var(--backdrop); backdrop-filter: blur(6px); }
.dialog-top { padding: 20px var(--inset) 0; }
.dialog-heading { display: flex; align-items: center; gap: 12px; }
.dialog-symbol, .dialog-heading button { display: grid; place-items: center; flex: none; width: 38px; height: 38px; border-radius: 12px; }
.dialog-symbol { background: var(--surface-selected); color: var(--link); }
.dialog-heading h2 { margin: 0; font-size: 21px; letter-spacing: -.04em; }
.dialog-heading button { margin: 0 -6px 0 auto; padding: 0; border: none; background: none; color: var(--text-secondary); cursor: pointer; }
.dialog-heading button:hover { background: var(--surface-subtle); color: var(--ink); }
.dashboard-dialog :deep(svg) { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; flex: none; }
.dialog-body { overflow: auto; overscroll-behavior: contain; padding: 20px var(--inset) var(--inset); overflow-wrap: anywhere; }
.dashboard-dialog :deep(.button) { padding: 10px 16px; border: 1px solid var(--line); border-radius: 10px; font-size: 13px; line-height: 1.5; transition: background .15s, border-color .15s; }
.dashboard-dialog :deep(.button:not(.primary)) { background: var(--field); }
.dashboard-dialog :deep(.button:not(.primary):hover) { border-color: var(--border-hover); background: var(--surface-hover); }
.dashboard-dialog :deep(.button.primary) { border-color: transparent; }
.dashboard-dialog :deep(.wide) { justify-content: center; }
.dashboard-dialog :deep(:is(button, summary):focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: no-preference) {
  .dashboard-dialog[open] { animation: reveal .16s ease-out; }
  @keyframes reveal { from { opacity: 0; transform: translateY(6px) scale(.99); } }
}
</style>
