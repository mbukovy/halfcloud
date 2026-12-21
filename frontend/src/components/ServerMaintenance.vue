<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api } from '../api';
import DashboardDialog from './DashboardDialog.vue';

type UpdateMode = 'off' | 'security' | 'all';
type MaintenanceStatus = { available: false; error: string } | {
  available: true;
  automaticSecurityUpdates: boolean;
  automaticUpdateMode?: UpdateMode;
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
const draftMode = ref<UpdateMode | null>(null);
const open = ref(false);
let timer: number | undefined;
let active = true;
const updateMode = computed(() => {
  const status = state.value;
  if (!status?.available) return 'off';
  return status.automaticUpdateMode ?? (status.automaticSecurityUpdates ? 'security' : 'off');
});
const selectedMode = computed({
  get: () => draftMode.value ?? updateMode.value,
  set: (mode: UpdateMode) => {
    draftMode.value = mode === updateMode.value ? null : mode;
    error.value = '';
  },
});
const confirming = computed(() => draftMode.value !== null && draftMode.value !== updateMode.value);
const modeLabels: Record<UpdateMode, string> = {
  off: 'Check only', security: 'Ubuntu security fixes only', all: 'All server updates overnight',
};
const policyMessages: Record<UpdateMode, string> = {
  off: 'HalfCloud will keep checking daily. Any installation already in progress will finish.',
  security: 'HalfCloud will try to install Ubuntu security fixes at the next daily check. Apps may be interrupted briefly. You decide when to reboot.',
  all: 'HalfCloud will try to install security fixes and other package updates from your server’s trusted repositories. The update job starts only between 04:00 and 05:00 server time. Apps may be interrupted briefly. You decide when to reboot.',
};
const guidance = computed(() => {
  const status = state.value;
  if (!status?.available) return null;
  const { running, checkedAt, securityUpdates: count } = status;
  if (running) return { title: 'Server maintenance in progress', message: 'HalfCloud is checking for or installing updates. This panel will refresh automatically.' };
  if (status.error) return { title: 'Server maintenance failed', attention: true,
    message: 'HalfCloud couldn’t finish the last update check or installation. Ask your server administrator to review the error below.' };
  if (!checkedAt) return { title: 'Waiting for the first check', message: 'HalfCloud hasn’t checked this server yet. Check back after the next daily check.' };
  if (Date.now() - Date.parse(checkedAt) > 48 * 3600_000 || count === null) return {
    title: 'Update status unknown', attention: true,
    message: 'HalfCloud has no recent update count. Ask your server administrator to check that daily maintenance is running.',
  };
  const other = status.pendingUpdates === null ? null : status.pendingUpdates - count;
  if (count === 0) return { title: 'No security updates pending', message: 'The last check found no Ubuntu security fixes to install.', other };
  const updates = `${count} security ${count === 1 ? 'update' : 'updates'}`;
  return updateMode.value !== 'off' ? {
    title: updates, other,
    message: `HalfCloud will try to install security fixes at the next ${updateMode.value === 'all' ? 'overnight run' : 'daily check'}.`,
  } : {
    title: updates, attention: true, other,
    message: 'Choose an automatic update option below, or ask whoever manages your server to install the security fixes.',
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
const actions: Record<string, string> = {
  'disk-cleanup': 'Disk cleanup',
  refresh: 'Update check', 'security-patches': 'Security updates', 'server-updates': 'Server updates',
  'automatic-security-updates': 'Automatic security updates', 'automatic-update-mode': 'Automatic update setting',
};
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
  if (!state.value?.available || !draftMode.value) return;
  const mode = draftMode.value;
  const policy = state.value.automaticUpdateMode === undefined ? { enabled: mode === 'security' } : { mode };
  saving.value = true;
  error.value = '';
  try {
    state.value = await api<MaintenanceStatus>('/api/server/maintenance', {
      method: 'PUT', body: JSON.stringify(policy),
    });
    draftMode.value = null;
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
    aria-haspopup="dialog" :aria-controls="open ? 'maintenance-dialog' : undefined" @click="open = true">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>
    <span v-if="notification" class="notification-dot" aria-hidden="true"></span>
  </button>
  <DashboardDialog v-if="open" id="maintenance-dialog" title="VPS maintenance" close-label="Close maintenance"
    @close="open = false; draftMode = null">
    <template #icon>
      <svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>
    </template>
    <div class="maintenance-content">
      <template v-if="state?.available && guidance">
        <div v-if="state.rebootRequired" class="status-row restart">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11a8 8 0 1 1 1.8 6.2M4 5v6h6"/></svg>
          <strong>Server reboot needed</strong>
          <p>Ubuntu needs a restart to finish applying updates. Pick a quiet time to restart from your hosting dashboard or over SSH. Apps will be offline briefly.</p>
        </div>
        <div class="update-list">
          <div class="status-row" :class="{ attention: guidance.attention }">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5Z"/><path v-if="guidance.attention" d="M12 8v4m0 3v.1"/><path v-else-if="!state.running && state.checkedAt" d="m8.5 12 2.5 2.5 4.5-5"/></svg>
            <strong>{{ guidance.title }}</strong>
            <p>{{ guidance.message }}</p>
            <p v-if="state.error" class="attention" role="alert">{{ state.error }}</p>
          </div>
          <div v-if="guidance.other && guidance.other > 0" class="status-row other">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7Zm0 20V12L3 7m9 5 9-5M7.5 4.5l9 5"/></svg>
            <strong>{{ guidance.other }} other server {{ guidance.other === 1 ? 'update' : 'updates' }}</strong>
            <p v-if="updateMode === 'all'">HalfCloud will try to install these updates at the next overnight run.</p>
            <p v-else-if="state.automaticUpdateMode !== undefined">To install these automatically, choose <strong>All server updates overnight</strong> below.</p>
            <p v-else>Ask whoever manages your server to review and install these package updates.</p>
          </div>
        </div>
        <div class="policy">
          <label for="maintenance-update-mode"><strong>Automatic server updates</strong></label>
          <select id="maintenance-update-mode" v-model="selectedMode" :disabled="saving">
            <option value="off">{{ modeLabels.off }}</option>
            <option value="security">{{ modeLabels.security }}</option>
            <option v-if="state.automaticUpdateMode !== undefined" value="all">{{ modeLabels.all }}</option>
          </select>
        </div>
        <div v-if="confirming" class="policy-confirm">
          <p>{{ policyMessages[selectedMode] }}</p>
          <p>This setting only controls HalfCloud. Ubuntu and your hosting provider may also install updates separately.</p>
          <button class="button primary" :disabled="saving" @click="save">{{ saving ? 'Saving…' : 'Save setting' }}</button>
          <button class="button" :disabled="saving" @click="draftMode = null; error = ''">Cancel</button>
        </div>
        <dl class="schedule">
          <div><dt>Daily check</dt><dd>04:00–05:00 · server time</dd></div>
          <div><dt>Last successful check</dt><dd>{{ state.checkedAt ? date(state.checkedAt) + ' · local' : 'Not checked yet' }}</dd></div>
        </dl>
        <details class="maintenance-history">
          <summary><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2"/></svg>Recent activity<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>
          <p v-if="!state.history.length">No maintenance events yet.</p>
          <ul>
            <li v-for="(entry, index) in state.history.slice(0, 15)" :key="index">
              <div>{{ actions[entry.action] ?? entry.action }}<time :datetime="entry.at">{{ date(entry.at) }}</time></div>
              <span :class="{ attention: entry.result === 'failed' }">
                {{ entry.action === 'automatic-update-mode' ? modeLabels[entry.result as UpdateMode] ?? entry.result : entry.result }}
              </span>
            </li>
          </ul>
        </details>
      </template>
      <p v-else-if="state" class="attention">{{ state.error }}</p>
      <p v-else-if="!error">Checking server status…</p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    </div>
  </DashboardDialog>
</template>

<style scoped>
.notification-bell { position: relative; }
.notification-dot { position: absolute; top: calc(50% - 12px); left: calc(50% + 2px); width: 11px; height: 11px; border: 2px solid var(--paper); border-radius: 50%; background: var(--warning); }
.maintenance-content p { margin: 0; font-size: 13px; color: var(--text-secondary); line-height: 1.6; }
.update-list, .restart, .policy-confirm { border: 1px solid var(--line); border-radius: 14px; background: var(--surface); }
.status-row { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; padding: 16px; }
.status-row svg { color: var(--success-text); }
.status-row p { grid-column: 2; }
.other { border-top: 1px solid var(--border-row); }
.other svg { color: var(--text-secondary); }
.restart { margin-bottom: 12px; border-color: transparent; }
.restart svg, .restart p, .attention svg, .maintenance-content .attention { color: var(--warning-text); }
.restart { background: var(--warning-surface); color: var(--warning-text); }
.schedule div, .maintenance-history li { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.policy { display: grid; gap: 8px; margin: 18px 0 10px; }
.policy-confirm { padding: 16px; }
.policy-confirm p { margin-bottom: 10px; }
.policy-confirm button + button { margin-left: 8px; }
.schedule { margin: 12px 0 20px; font-size: 12px; color: var(--text-secondary); }
.schedule div { flex-wrap: wrap; gap: 3px 12px; margin-top: 6px; }
.schedule dd { margin: 0; font-variant-numeric: tabular-nums; }
.maintenance-history { border-top: 1px solid var(--line); padding-top: 16px; }
.maintenance-history summary { display: flex; align-items: center; gap: 9px; font-size: 13px; font-weight: 600; cursor: pointer; list-style: none; }
.maintenance-history summary::-webkit-details-marker { display: none; }
.maintenance-history summary svg:last-child { margin-left: auto; }
.maintenance-history[open] summary svg:last-child { transform: rotate(180deg); }
.maintenance-history ul { padding: 0; margin: 8px 0 0; }
.maintenance-history li { padding: 9px 0; font-size: 13px; }
.maintenance-history time { display: block; font-size: 12px; color: var(--text-secondary); }
.maintenance-history span { text-transform: capitalize; }
</style>
