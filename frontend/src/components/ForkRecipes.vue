<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, type AppInfo, type ContainerInfo, type EnvironmentVariable } from '../api';
import workflow from '../../../docs/examples/preview.yml?raw';

interface Recipe {
  id: string;
  name: string;
  sourceAppId: string;
  services: string[];
  seeded: boolean;
  ttlHours: number;
  hasToken: boolean;
  inheritEnvironment: boolean;
}

const props = defineProps<{ apps: AppInfo[]; initialSource: string }>();
const emit = defineEmits<{ deployed: [] }>();
const endpoint = '/api/fork-recipes';
const origin = window.location.origin;
const sources = computed(() => props.apps.filter((app) => app.source?.currentCommit && !app.fork));
const recipes = ref<Recipe[]>([]);
const recipeId = ref('');
const recipe = computed(() => recipes.value.find((entry) => entry.id === recipeId.value));
const sourceId = ref('');
const source = computed(() => sources.value.find((app) => app.id === sourceId.value));
const name = ref('');
const ttlHours = ref(24);
const selected = ref<string[]>([]);
const environments = ref<Record<string, string>>({});
const inheritEnvironment = ref(true);
const selectedServices = computed(() => source.value?.services.filter((s) => selected.value.includes(s.serviceId)) ?? []);
const hasGitService = computed(() => selectedServices.value.some((s) => s.image.startsWith('halfcloud/app-')));
const seedService = ref('');
const seedCommand = ref('');
const branch = ref('');
const busy = ref('');
const error = ref('');
const notice = ref('');
const urls = ref<string[]>([]);
const token = ref('');

function resetMessages() {
  token.value = error.value = notice.value = '';
  urls.value = [];
}

function selectSource(id: string) {
  sourceId.value = id;
  name.value = `${source.value?.name.slice(0, 52) ?? ''} previews`;
  selected.value = source.value?.services.map((s) => s.serviceId) ?? [];
  environments.value = {};
  inheritEnvironment.value = true;
  seedService.value = seedCommand.value = '';
}

function selectRecipe(id: string) {
  resetMessages();
  recipeId.value = id;
  branch.value = '';
  ttlHours.value = recipe.value?.ttlHours ?? 24;
  selectSource(props.initialSource || sources.value[0]?.id || '');
}

async function run(label: string, action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = label;
  resetMessages();
  try { await action(); }
  catch (err) { error.value = err instanceof Error ? err.message : 'Could not complete the request'; }
  finally { busy.value = ''; }
}

onMounted(() => run('Loading recipes…', async () => {
  recipes.value = await api<Recipe[]>(endpoint);
  const initial = recipes.value.find((r) => !props.initialSource || r.sourceAppId === props.initialSource);
  selectRecipe(initial?.id ?? '');
}));

function parseEnvironment(serviceId: string) {
  const values = new Map<string, string>();
  for (const line of (environments.value[serviceId] ?? '').split('\n')) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || values.has(match[1])) throw new Error('Use one unique KEY=value per line.');
    values.set(match[1], match[2]);
  }
  return Object.fromEntries(values);
}

function importValues(service: ContainerInfo) {
  run('Reading variables…', async () => {
    const { variables } = await api<{ variables: EnvironmentVariable[] }>(`/api/containers/${service.id}/environment`);
    const lines = variables.filter((v) => !v.protectedFromAI && !/[\r\n]/.test(v.value)).map((v) => `${v.name}=${v.value}`);
    environments.value[service.serviceId] = lines.join('\n');
    notice.value = lines.length ? 'Review imported values before saving. Branch code can read them.' : 'No unprotected single-line values to import.';
  });
}

function saveLifetime() {
  const current = recipe.value;
  if (!current) return;
  run('Saving preview lifetime…', async () => {
    const result = await api<{ ttlHours: number }>(`${endpoint}/${current.id}/lifetime`, {
      method: 'PUT', body: JSON.stringify({ ttlHours: ttlHours.value }),
    });
    current.ttlHours = ttlHours.value = result.ttlHours;
    notice.value = 'Lifetime saved. Existing previews use it on their next successful deploy.';
  });
}

function seedArgs() {
  if (!seedCommand.value.startsWith('[')) return seedCommand.value.split(/\s+/);
  try { return JSON.parse(seedCommand.value); }
  catch { throw new Error('Enter a command or a JSON array of arguments.'); }
}

function save() {
  run('Saving recipe…', async () => {
    const services = selected.value.map((serviceId) => ({ serviceId, environment: parseEnvironment(serviceId) }));
    const seed = seedService.value ? { serviceId: seedService.value, command: seedArgs() } : undefined;
    const saved = await api<Recipe>(endpoint, {
      method: 'POST',
      body: JSON.stringify({ name: name.value, sourceAppId: sourceId.value, services, seed, ttlHours: ttlHours.value, inheritEnvironment: inheritEnvironment.value }),
    });
    recipes.value.unshift(saved);
    recipeId.value = saved.id;
    environments.value = {};
    notice.value = 'Recipe saved. Deploy a branch or create a token for GitHub Actions.';
    if (branch.value) await deploy();
  });
}

function changeEnvironmentInheritance() {
  const current = recipe.value!;
  const enabled = !current.inheritEnvironment;
  if (enabled && !window.confirm('Copy the source App’s environment, including secrets, to new previews? Code in branches deployed with this recipe can read those values.')) return;
  run('Saving environment setting…', async () => {
    await api(`${endpoint}/${current.id}/environment-inheritance`, { method: 'PUT', body: JSON.stringify({ enabled }) });
    current.inheritEnvironment = enabled;
    notice.value = 'Environment setting saved for new previews. Your deployment token still works.';
  });
}

async function deploy() {
  busy.value = `Deploying ${branch.value}…`;
  notice.value = '';
  try {
    const result = await api<{ updated: boolean; commit: string; urls: string[]; expiresAt: string }>(`${endpoint}/${recipeId.value}/deploy`, {
      method: 'POST', body: JSON.stringify({ branch: branch.value }),
    });
    urls.value = result.urls;
    notice.value = `${result.updated ? 'Deployed' : 'Already up to date'} · ${result.commit.slice(0, 8)} · Expires ${new Date(result.expiresAt).toLocaleString()}`;
  } finally { emit('deployed'); }
}

function changeToken(issue: boolean) {
  const current = recipe.value!;
  if (current.hasToken && !window.confirm(`${issue ? 'Replace' : 'Revoke'} this token? The current token will stop working immediately.`)) return;
  run('Updating access…', async () => {
    const result = await api<{ token: string } | undefined>(`${endpoint}/${current.id}/token`, { method: issue ? 'POST' : 'DELETE', body: '{}' });
    current.hasToken = issue;
    token.value = result?.token ?? '';
    if (!issue) notice.value = 'Token revoked.';
  });
}

function deleteRecipe() {
  if (!window.confirm('Delete this recipe and revoke its token? Existing previews will keep running.')) return;
  run('Deleting recipe…', async () => {
    await api(`${endpoint}/${recipeId.value}`, { method: 'DELETE', body: '{}' });
    recipes.value = recipes.value.filter((r) => r.id !== recipeId.value);
    selectRecipe(recipes.value[0]?.id ?? '');
  });
}
</script>

<template>
  <section class="forks">
    <h3>Branch previews</h3>
    <p>Save a recipe to deploy branches from here or through GitHub Actions. Each branch gets its own preview.</p>
    <fieldset :disabled="!!busy">
      <label for="recipe">Fork recipe</label>
      <select id="recipe" :value="recipeId" @change="selectRecipe(($event.target as HTMLSelectElement).value)">
        <option value="">＋ New recipe</option>
        <option v-for="r in recipes" :key="r.id" :value="r.id">{{ r.name }} · {{ apps.find((app) => app.id === r.sourceAppId)?.name }}</option>
      </select>
      <template v-if="recipe">
        <div class="recipe-tags">
          <span v-for="service in recipe.services" :key="service">{{ service }}</span>
          <span>{{ recipe.seeded ? 'Seed on first deploy' : 'No seed' }}</span>
          <span>Expires after {{ recipe.ttlHours }}h</span>
          <span>{{ recipe.inheritEnvironment ? 'Copies source environment' : 'Custom environment only' }}</span>
        </div>
        <form class="inline" @submit.prevent="saveLifetime">
          <label for="saved-preview-lifetime">Preview lifetime (hours)</label>
          <input id="saved-preview-lifetime" v-model.number="ttlHours" type="number" min="1" max="720" step="1" required>
          <button class="button" :disabled="ttlHours === recipe.ttlHours">Save lifetime</button>
        </form>
        <button type="button" class="text-button" @click="changeEnvironmentInheritance">{{ recipe.inheritEnvironment ? 'Stop copying source environment' : 'Copy source environment for new previews' }}</button>
        <form class="inline" @submit.prevent="run('Deploying…', deploy)">
          <input v-model.trim="branch" required maxlength="200" placeholder="feature/my-branch" aria-label="Git branch">
          <button class="button primary" :disabled="!branch">Deploy branch</button>
        </form>
        <div class="token-panel">
          <div class="token-heading"><strong>Bearer token</strong><span :class="{ 'connection-badge': recipe.hasToken }">{{ recipe.hasToken ? 'Active' : 'Off' }}</span></div>
          <p>This token can only deploy branches with this recipe.</p>
          <pre>POST {{ origin }}/api/deploy
{"branch":"feature/demo"}</pre>
          <div class="inline">
            <button class="button" @click="changeToken(true)">{{ recipe.hasToken ? 'Rotate token' : 'Create token' }}</button>
            <button v-if="recipe.hasToken" class="button danger" @click="changeToken(false)">Revoke</button>
          </div>
          <template v-if="token">
            <label for="token">Copy now · shown only once</label>
            <input id="token" :value="token" readonly @focus="($event.target as HTMLInputElement).select()">
          </template>
        </div>
        <details>
          <summary>Set up GitHub Actions</summary>
          <p>Set repository secret <code>HALFCLOUD_TOKEN</code> and variable <code>HALFCLOUD_URL</code> = <code>{{ origin }}</code>. Save this as <code>.github/workflows/preview.yml</code> for same-repository pull requests.</p>
          <p>Add the <code>HALFCLOUD_PREVIEW</code> label to a pull request to deploy it. New commits redeploy the preview while the label is present. Each successful run comments on the pull request with the deployed commit and any preview URLs.</p>
          <pre>{{ workflow }}</pre>
        </details>
        <button class="text-button danger" @click="deleteRecipe">Delete recipe</button>
      </template>
      <p v-else-if="!sources.length">Deploy and verify a Git App first to create a fork recipe.</p>
      <form v-else @submit.prevent="save">
        <label for="source">Source Git App</label>
        <select id="source" :value="sourceId" @change="selectSource(($event.target as HTMLSelectElement).value)">
          <option v-for="app in sources" :key="app.id" :value="app.id">{{ app.name }}</option>
        </select>
        <div class="recipe-fields">
          <div><label for="recipe-name">Recipe name</label>
          <input id="recipe-name" v-model.trim="name" required maxlength="64"></div>
          <div><label for="preview-lifetime">Preview lifetime (hours)</label>
          <input id="preview-lifetime" v-model.number="ttlHours" type="number" min="1" max="720" step="1" required></div>
        </div>
        <p>Each successful deploy resets the timer. Expiration removes the preview and its data.</p>
        <h4>Services</h4>
        <p>Choose at least one Git Service. Storage starts empty. Published web ports get new public URLs.</p>
        <label class="custom-model-toggle">
          <input v-model="inheritEnvironment" type="checkbox">
          <strong>Copy environment from the source App</strong>
        </label>
        <p v-if="inheritEnvironment">HalfCloud copies all variables, including secrets, and adjusts recognized local URLs and PostgreSQL credentials. Branch code can read inherited secrets and reach configured external services. Use this for trusted branches.</p>
        <div v-for="s in source?.services" :key="s.serviceId" class="service">
          <label class="custom-model-toggle">
            <input v-model="selected" type="checkbox" :value="s.serviceId" @change="seedService === s.serviceId && (seedService = '')">
            <strong>{{ s.name }}</strong> {{ s.image.startsWith('halfcloud/app-') ? 'Git build' : s.image }}
          </label>
          <details v-if="selected.includes(s.serviceId)">
            <summary>{{ inheritEnvironment ? 'Environment overrides' : 'Preview environment' }} {{ environments[s.serviceId] ? '· configured' : '' }}</summary>
            <p>Enter one <code>KEY=value</code> per line. Use <code v-pre>{{secret:db}}</code> for a shared per-preview password or <code v-pre>{{url:web}}</code> for the web URL. Branch code can read these values.</p>
            <textarea v-model="environments[s.serviceId]" rows="3" spellcheck="false" :aria-label="`${s.name} preview variables`" placeholder="NODE_ENV=staging"></textarea>
            <button v-if="!inheritEnvironment && !environments[s.serviceId]" type="button" class="text-button" @click="importValues(s)">Import unprotected values</button>
          </details>
        </div>
        <label for="seed">Seed database on first deploy</label>
        <select id="seed" v-model="seedService">
          <option value="">No seed</option>
          <option v-for="s in selectedServices" :key="s.serviceId" :value="s.serviceId">Run from {{ s.name }}</option>
        </select>
        <template v-if="seedService">
          <label for="seed-command">Seed command</label>
          <input id="seed-command" v-model.trim="seedCommand" required placeholder="npm run db:seed">
          <p>Runs after saved migrations. Separate arguments with spaces or use a JSON array.</p>
        </template>
        <label for="branch">Branch to deploy now (optional)</label>
        <input id="branch" v-model.trim="branch" maxlength="200" placeholder="feature/my-branch">
        <button class="button primary wide" :disabled="!hasGitService || !name">{{ branch ? 'Save and deploy branch' : 'Save recipe' }}</button>
      </form>
    </fieldset>
    <p v-if="error" role="alert" class="form-error">{{ error }}</p>
    <p v-if="busy || notice" role="status">{{ busy || notice }}</p>
    <a v-for="url in urls" :key="url" :href="url" target="_blank" rel="noopener noreferrer">{{ url }}</a>
  </section>
</template>

<style scoped>
.forks { font-size: 13px; overflow-wrap: anywhere; }
h4 { margin: 20px 0 0; font-size: 15px; }
fieldset { padding: 0; border: 0; min-width: 0; margin: 0; }
p { line-height: 1.55; color: var(--text-secondary); margin: 6px 0; }
.form-error, .danger { color: var(--danger); }
.recipe-fields { display: grid; grid-template-columns: minmax(0, 1fr) 165px; gap: 14px; }
.recipe-tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 18px; }
.recipe-tags span { border: 1px solid var(--line); background: var(--surface); border-radius: 16px; padding: 3px 9px; color: var(--text-secondary); font-size: 12px; }
.token-heading { display: flex; justify-content: space-between; align-items: center; font-size: 14px; }
pre, textarea, #token { font: 11px/1.6 'DM Mono', monospace; }
textarea { resize: vertical; margin: 10px 0; }
.service, .token-panel { margin-top: 9px; padding: 14px 16px; border-radius: 12px; border: 1px solid var(--line); background: var(--surface); }
.token-panel { margin-top: 20px; }
.service label { margin: 0; font-size: 13px; color: var(--text-secondary); }
.service label strong { color: var(--ink); }
.service input { flex: none; }
.service details { margin: 8px 0 0 24px; font-size: 12px; }
details { margin: 16px 0; }
summary { cursor: pointer; color: var(--text-action); font-weight: 600; }
pre { background: var(--surface-subtle); padding: 12px; overflow: auto; border-radius: 9px; }
.token-panel pre { white-space: pre-wrap; }
.token-panel .inline { margin-bottom: 0; }
.inline { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.inline input { flex: 1 1 180px; }
.button { padding: 11px 15px; }
a { display: block; color: var(--domain-link); }
@media (max-width: 480px) { .recipe-fields { grid-template-columns: 1fr; gap: 0; } }
</style>
