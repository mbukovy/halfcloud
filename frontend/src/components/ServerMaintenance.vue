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
let timer: number | undefined;
let active = true;
const stale = computed(() => state.value?.available && (!state.value.checkedAt || Date.now() - Date.parse(state.value.checkedAt) > 48 * 3600_000));
function date(value: string) {
  return new Date(value).toLocaleString();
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
  <details class="server-maintenance">
    <summary>
      <span>VPS maintenance</span>
      <strong v-if="state?.available && state.running">Maintenance running</strong>
      <strong v-else-if="state?.available && state.rebootRequired" class="attention">Reboot needed</strong>
      <strong v-else-if="state?.available && state.error" class="attention">Maintenance failed</strong>
      <strong v-else-if="stale" class="attention">Update check needed</strong>
      <strong v-else-if="state?.available">{{ state.securityUpdates ?? 'Unknown' }} security updates pending</strong>
      <strong v-else>{{ state ? 'Unavailable' : 'Loading…' }}</strong>
    </summary>
    <div class="maintenance-content">
      <template v-if="state?.available">
        <p>{{ state.pendingUpdates ?? 'Unknown' }} OS package updates pending · {{ state.securityUpdates ?? 'Unknown' }} security updates.</p>
        <p>Last successful check: {{ state.checkedAt ? date(state.checkedAt) : 'Not yet checked' }}. Checks run daily at 04:00–05:00 server time.</p>
        <p v-if="stale" class="attention">Update information is missing or more than 48 hours old.</p>
        <p v-if="state.error" class="attention" role="alert">{{ state.error }}</p>
        <p v-if="state.rebootRequired" class="attention" role="status">Ubuntu requires a reboot to finish applying updates. Plan downtime and reboot through your VPS provider or SSH.</p>
        <p>HalfCloud automatic security patches: <strong>{{ state.automaticSecurityUpdates ? 'Enabled' : 'Disabled' }}</strong>.</p>
        <p>Patching may restart host services and interrupt apps. Reboots stay manual. Existing Ubuntu or provider update policies operate independently.</p>
        <div v-if="confirming">
          <p>{{ state.automaticSecurityUpdates ? 'Disable future HalfCloud security patch runs? A running patch will continue.' : 'Enable daily Ubuntu security-only patches, including future runs?' }}</p>
          <button class="button primary" :disabled="saving" @click="save">{{ saving ? 'Saving…' : 'Confirm' }}</button>
          <button class="button" :disabled="saving" @click="confirming = false">Cancel</button>
        </div>
        <button v-else class="button" @click="confirming = true">{{ state.automaticSecurityUpdates ? 'Disable automatic patches' : 'Enable automatic patches' }}</button>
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
.server-maintenance { grid-column: 1 / -1; font-size: 13px; }
.server-maintenance > summary { display: flex; justify-content: space-between; gap: 16px; cursor: pointer; padding: 8px 0; }
.server-maintenance strong { font-size: 13px; }
.maintenance-content { line-height: 1.6; padding: 8px 0; }
.maintenance-content p { margin: 8px 0; }
.maintenance-content .button { margin: 4px 8px 4px 0; }
.attention { color: var(--accent); }
.maintenance-history { margin-top: 14px; }
.maintenance-history summary { cursor: pointer; }
.maintenance-history ul { padding-left: 20px; }
</style>
