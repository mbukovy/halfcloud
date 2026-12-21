<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api';

type MaintenanceStatus = { available: false; error: string } | {
  available: true;
  automaticSecurityUpdates: boolean;
  rebootRequired: boolean;
  running: boolean;
  checkedAt: string | null;
  pendingUpdates: number | null;
  securityUpdates: number | null;
  error: string | null;
  history: Array<{ at: string; action: string; result: string }>;
};
const state = ref<MaintenanceStatus | null>(null);
const saving = ref(false);
const error = ref('');
const confirming = ref(false);
const dialog = ref<HTMLDialogElement | null>(null);
let timer: number | undefined;
let active = true;
const guidance = computed(() => {
  const status = state.value;
  if (!status?.available) return null;
  const { running, checkedAt, securityUpdates: count, automaticSecurityUpdates: automatic } = status;
  if (running) return { title: 'Checking for updates…', message: 'Wait for this check to finish. This panel will refresh automatically.' };
  if (status.error) return { title: 'Server maintenance failed', attention: true,
    message: 'HalfCloud couldn’t finish the last update check or installation. Ask your server administrator to review the error below.' };
  if (!checkedAt) return { title: 'Waiting for the first check', message: 'HalfCloud hasn’t checked this server yet. Check back after the next daily check.' };
  if (Date.now() - Date.parse(checkedAt) > 48 * 3600_000 || count === null) return {
    title: 'Update status unknown', attention: true,
    message: 'HalfCloud has no recent update count. Ask your server administrator to check that daily maintenance is running.',
  };
  const other = status.pendingUpdates === null ? null : status.pendingUpdates - count;
  if (count === 0) return { title: 'No security updates pending', message: 'The last check found no security fixes to install.', other };
  const updates = `${count} security ${count === 1 ? 'update' : 'updates'}`;
  return automatic ? {
    title: `${updates} · Automatic installation on`, other,
    message: `No manual installation needed right now. HalfCloud will try to install ${count === 1 ? 'the security update' : 'the security updates'} at the next daily check.`,
  } : {
    title: `${updates} · Automatic installation off`, attention: true, other,
    message: 'Turn on automatic security updates below, or ask whoever manages your server to install the security fixes.',
  };
});
const notification = computed(() => {
  const status = state.value;
  if (status?.available && status.rebootRequired) return 'Server reboot needed';
  if (error.value || status?.available === false) return 'Maintenance status unavailable';
  if (status?.available && (status.securityUpdates || status.error || guidance.value?.attention)) return guidance.value?.title;
  return null;
});
function date(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
async function refresh() {
  try {
    const value = await api<MaintenanceStatus>('/api/server/maintenance');
    if (active && !saving.value) {
      state.value = value;
      if (!confirming.value) error.value = '';
    }
  } catch (reason) {
    if (active) error.value = reason instanceof Error ? reason.message : 'Could not read VPS maintenance status';
  }
}
async function save() {
  if (!state.value?.available) return;
  saving.value = true;
  error.value = '';
  try {
    state.value = await api<MaintenanceStatus>('/api/server/maintenance', {
      method: 'PUT', body: JSON.stringify({ enabled: !state.value.automaticSecurityUpdates }),
    });
    confirming.value = false;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Could not save update policy';
  } finally {
    saving.value = false;
  }
}
onMounted(() => { void refresh(); timer = window.setInterval(refresh, 30_000); });
onBeforeUnmount(() => { active = false; window.clearInterval(timer); });
</script>

<template>
  <button class="header-control notification-bell" type="button" :title="notification || 'VPS maintenance'"
    :aria-label="notification ? `VPS maintenance: ${notification}` : 'VPS maintenance'"
    aria-haspopup="dialog" aria-controls="maintenance-dialog" @click="dialog?.showModal()">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>
    <span v-if="notification" class="notification-dot" aria-hidden="true"></span>
  </button>
  <dialog ref="dialog" id="maintenance-dialog" class="modal server-maintenance" aria-labelledby="maintenance-title"
    @click.self="dialog?.close()" @close="confirming = false">
    <div class="maintenance-content">
      <button type="button" class="modal-close" aria-label="Close maintenance" autofocus @click="dialog?.close()">×</button>
      <h2 id="maintenance-title">VPS maintenance</h2>
      <template v-if="state?.available && guidance">
        <div v-if="state.rebootRequired" class="maintenance-next restart">
          <strong>Server reboot needed</strong>
          <p>Ubuntu needs a restart for installed updates to take effect. Your apps will be offline during the restart. Choose a quiet time, then restart the server from your hosting provider’s dashboard or over SSH.</p>
        </div>
        <div class="maintenance-next">
          <strong :class="{ attention: guidance.attention }">{{ guidance.title }}</strong>
          <p>{{ guidance.message }}</p>
          <p v-if="state.error" class="attention" role="alert">{{ state.error }}</p>
          <p v-if="guidance.other && guidance.other > 0"><strong>{{ guidance.other }} other server {{ guidance.other === 1 ? 'update' : 'updates' }}.</strong> These aren’t marked as Ubuntu security fixes, so HalfCloud won’t install them. You can review them during your next planned maintenance.</p>
        </div>
        <p class="maintenance-schedule">HalfCloud checks daily between 04:00 and 05:00 (server time).<template v-if="state.checkedAt"> Last successful check: {{ date(state.checkedAt) }} (your time).</template></p>
        <div v-if="confirming">
          <p>{{ state.automaticSecurityUpdates ? 'HalfCloud will still check for updates daily, but won’t install them. Any installation already in progress will finish.' : 'Starting with the next daily check, HalfCloud will try to install Ubuntu security fixes. This can briefly interrupt apps. You decide when to restart the server.' }}</p>
          <p>This setting only controls HalfCloud. Ubuntu and your hosting provider may also install updates separately.</p>
          <button class="button primary" :disabled="saving" @click="save">{{ saving ? 'Saving…' : 'Confirm' }}</button>
          <button class="button" :disabled="saving" @click="confirming = false">Cancel</button>
        </div>
        <button v-else class="button" @click="confirming = true">{{ state.automaticSecurityUpdates ? 'Turn off automatic security updates' : 'Turn on automatic security updates' }}</button>
        <details class="maintenance-history">
          <summary>Recent maintenance history</summary>
          <p v-if="!state.history.length">No maintenance events yet.</p>
          <ul><li v-for="(entry, index) in state.history.slice(0, 15)" :key="index">{{ date(entry.at) }} · {{ entry.action }} · {{ entry.result }}</li></ul>
        </details>
      </template>
      <p v-else-if="state" class="attention">{{ state.error }}</p>
      <p v-else-if="!error">Checking server status…</p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    </div>
  </dialog>
</template>

<style scoped>
.notification-bell { position: relative; }
.notification-dot { position: absolute; top: calc(50% - 12px); left: calc(50% + 2px); width: 11px; height: 11px; border: 2px solid var(--paper); border-radius: 50%; background: var(--warning); }
.server-maintenance { position: fixed; margin: auto; padding: 0; width: min(480px, calc(100% - 32px)); border: 1px solid var(--line); border-radius: 14px; color: var(--ink); font-size: 13px; }
.server-maintenance::backdrop { background: var(--backdrop); backdrop-filter: blur(3px); }
.server-maintenance h2 { margin: 0 24px 16px 0; font-size: 24px; }
.maintenance-content { line-height: 1.6; padding: 24px; overflow-wrap: anywhere; }
.maintenance-content p { margin: 8px 0; }
.maintenance-next { margin-bottom: 14px; padding: 12px 16px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.maintenance-next p { margin: 0; max-width: 78ch; }
.maintenance-next p + p { margin-top: 12px; }
.maintenance-next > strong { display: block; margin-bottom: 6px; }
.restart { background: var(--warning-surface); color: var(--warning-text); }
.maintenance-schedule { color: var(--muted); }
.maintenance-content .button { margin: 4px 8px 4px 0; }
.attention { color: var(--accent); }
.maintenance-history { margin-top: 14px; }
.maintenance-history summary { cursor: pointer; }
.maintenance-history ul { padding-left: 20px; }
</style>
