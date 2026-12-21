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
const rebootDialog = ref<HTMLDialogElement | null>(null);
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
function date(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
async function refresh() {
  try {
    const value = await api<MaintenanceStatus>('/api/server/maintenance');
    if (active && !saving.value) state.value = value;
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
  <Teleport defer to="#server-notifications">
    <template v-if="state?.available && state.rebootRequired">
      <button class="notification-bell" type="button" title="Server reboot needed" aria-label="Server reboot needed" aria-haspopup="dialog" aria-controls="reboot-notice" @click="rebootDialog?.showModal()">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>
        <span class="notification-dot" aria-hidden="true"></span>
      </button>
      <dialog ref="rebootDialog" id="reboot-notice" class="modal reboot-notice" aria-labelledby="reboot-title" aria-describedby="reboot-description" @click.self="rebootDialog?.close()">
        <div class="reboot-content">
          <div class="reboot-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 11a8 8 0 1 1 1.8 6.2M4 5v6h6"/></svg></div>
          <p class="eyebrow">VPS MAINTENANCE</p>
          <h2 id="reboot-title">Server reboot needed</h2>
          <p id="reboot-description">Ubuntu needs a restart for updates already installed to take effect. Your apps will be offline during the restart. Choose a quiet time, then restart the server from your hosting provider’s dashboard or over SSH. HalfCloud won’t restart it for you.</p>
          <form method="dialog"><button class="button primary" autofocus>Got it</button></form>
        </div>
      </dialog>
    </template>
  </Teleport>
  <details class="server-maintenance">
    <summary>
      <span>VPS maintenance</span>
      <strong v-if="guidance" :class="{ attention: guidance.attention }">{{ guidance.title }}</strong>
      <strong v-else>{{ state ? 'Unavailable' : 'Loading…' }}</strong>
    </summary>
    <div class="maintenance-content">
      <template v-if="state?.available && guidance">
        <div class="maintenance-next">
          <p v-if="state.rebootRequired"><strong>Plan a server restart.</strong> Some updates are already installed but need a restart to take effect. <button type="button" class="restart-help" @click="rebootDialog?.showModal()">How to restart</button></p>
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
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    </div>
  </details>
</template>

<style scoped>
.notification-bell { position: relative; display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 1px solid var(--line); border-radius: 50%; background: var(--surface); color: var(--ink); cursor: pointer; }
.notification-bell:hover { background: var(--warning-surface); color: var(--warning-text); }
.notification-bell:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.notification-bell svg, .reboot-icon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.notification-dot { position: absolute; top: 4px; right: 4px; width: 9px; height: 9px; border: 2px solid var(--surface); border-radius: 50%; background: var(--warning); }
.reboot-notice { margin: auto; padding: 0; width: min(420px, calc(100% - 32px)); border: 1px solid var(--line); border-radius: 14px; color: var(--ink); }
.reboot-notice::backdrop { background: var(--backdrop); backdrop-filter: blur(3px); }
.reboot-content { padding: 28px; }
.reboot-icon { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 18px; border-radius: 12px; background: var(--warning-surface); color: var(--warning-text); }
.reboot-notice h2 { margin: 6px 0 10px; font-size: 24px; }
.reboot-notice p:not(.eyebrow) { color: var(--muted); font-size: 14px; line-height: 1.6; }
.reboot-notice form { display: flex; justify-content: flex-end; margin-top: 24px; }
@media (max-width: 760px) { .notification-bell { width: 44px; height: 44px; } }
.server-maintenance { grid-column: 1 / -1; font-size: 13px; }
.server-maintenance > summary { display: flex; justify-content: space-between; gap: 16px; cursor: pointer; padding: 8px 0; }
.server-maintenance strong { font-size: 13px; }
.maintenance-content { line-height: 1.6; padding: 8px 0; }
.maintenance-content p { margin: 8px 0; }
.maintenance-next { margin-bottom: 14px; padding: 12px 16px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.maintenance-next p { margin: 0; max-width: 78ch; }
.maintenance-next p + p { margin-top: 12px; }
.restart-help { border: 0; padding: 0; color: inherit; background: none; text-decoration: underline; cursor: pointer; }
.maintenance-schedule { color: var(--muted); }
.maintenance-content .button { margin: 4px 8px 4px 0; }
.attention { color: var(--accent); }
.maintenance-history { margin-top: 14px; }
.maintenance-history summary { cursor: pointer; }
.maintenance-history ul { padding-left: 20px; }
</style>
