<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { usePersistentChat, savedConversationId, type TokenUsage, type ConversationSummary, type ConversationRecord } from './persistent-chat';
import MarkdownIt from 'markdown-it';
import { api, safeGitHubWebhookSetup, type GitHubWebhookSetup as GitHubWebhookSetupInfo, type AppInfo, type ContainerInfo, type EnvironmentVariable, type LlmProvider, type LlmSettingsResponse, type ModelInfo, type ProviderMetadata, type PublicSettings, type ServerStats, type ServiceDomain } from './api';
import GitHubWebhookSetup from './components/GitHubWebhookSetup.vue';
import ForkRecipes from './components/ForkRecipes.vue';
import ServerMaintenance from './components/ServerMaintenance.vue';
import DashboardDialog from './components/DashboardDialog.vue';
import { useTheme } from './theme';

const { theme, toggleTheme } = useTheme();

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
  tokens[index]!.attrSet('target', '_blank');
  tokens[index]!.attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};

const authenticated = ref(false);
const loading = ref(true);
const accessCode = ref('');
const loginError = ref('');
const loginSubmitting = ref(false);
const showLoginLoading = ref(false);
const settings = ref<PublicSettings | null>(null);
const serverName = ref('My server');
const serverNameDraft = ref('My server');
const serverNameSaving = ref(false);
const providers = ref<ProviderMetadata[]>([]);
const settingsForm = reactive({ provider: '' as LlmProvider | '', endpoint: '', apiKey: '', model: '', customModel: '' });
const settingsOpen = ref(false);
const settingsTab = ref<'ai' | 'api'>('ai');
const forkSource = ref('');
const settingsStage = ref<'summary' | 'picker' | 'configure'>('picker');
const savingSettings = ref(false);
const testingSettings = ref(false);
const credentialsVerified = ref(false);
const availableModels = ref<ModelInfo[]>([]);
const useCustomModel = ref(false);
const settingsError = ref('');
const apps = ref<AppInfo[]>([]);
const server = ref<ServerStats | null>(null);
const dashboardError = ref('');
const dashboardNotice = ref<{ message: string; href?: string } | null>(null);
const actionId = ref('');
const domainAction = ref('');
const editingAppId = ref('');
const appNameDraft = ref('');
const expandedAppIds = reactive(new Set<string>());
const environmentDialog = reactive<{
  container: ContainerInfo | null;
  variables: EnvironmentVariable[];
  loading: boolean;
  error: string;
  saving: boolean;
}>({ container: null, variables: [], loading: false, error: '', saving: false });
const environmentSnapshot = ref('[]');
const revealedEnvironmentValues = reactive(new Set<string>());
const environmentRequestForms = reactive<Record<string, { value: string; protectedFromAI: boolean; saving: boolean; error: string }>>({});
const basicAuthRequestForms = reactive<Record<string, { username: string; password: string; saving: boolean; error: string }>>({});
const repositorySetupForms = reactive<Record<string, { verifying: boolean; copied: boolean; error: string }>>({});
const githubWebhookScope = shallowRef(new AbortController());
const logs = ref<{ id: string; name: string; content: string; tail: number; search: string; reverse: boolean; loading: boolean; error: string } | null>(null);
const prompt = ref('');
const transcript = ref<HTMLElement>();
const composerInput = ref<HTMLTextAreaElement>();
const respondingApprovalId = ref('');
const continuedRequestIds = reactive(new Set<string>());
const activeConversationId = ref('');
const recentConversations = ref<ConversationSummary[]>([]);
const historyMenu = ref<HTMLDetailsElement>();
const historyLoading = ref(false);
const activityElapsedSeconds = ref(0);
const debugCopyState = ref<'idle' | 'copied' | 'failed'>('idle');
const mobileTab = ref<'operator' | 'apps' | 'server'>('operator');
let refreshTimer: number | undefined;
let activityTimer: number | undefined;
let debugCopyTimer: number | undefined;
let loginLoadingTimer: number | undefined;

const instanceHostname = window.location.hostname || 'This server';
const instanceIp = computed(() => {
  const match = instanceHostname.match(/^halfcloud\.(\d{1,3}(?:\.\d{1,3}){3})\.nip\.io$/);
  return match?.[1] ?? '';
});

const { messages, sendMessage, status, error: chatError, stop, detach, activate, persistConversation, clearError, addToolApprovalResponse, agentStatus, agentErrorDetails, reconnecting } = usePersistentChat(activeConversationId, updateRecentConversation);

const chatBusy = computed(() => status.value === 'submitted' || status.value === 'streaming');
const conversationTokenUsage = computed<TokenUsage>(() => messages.value.reduce((total, message) => {
  const usage = message.metadata?.tokenUsage;
  if (!usage) return total;
  total.input += usage.input;
  total.output += usage.output;
  total.thinking += usage.thinking;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  return total;
}, { input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0 }));
const conversationTokens = computed(() => conversationTokenUsage.value.input + conversationTokenUsage.value.output);
const agentActivityLabel = computed(() => {
  if (!chatBusy.value) return '';
  if (reconnecting.value) return 'Reconnecting to conversation';
  if (agentStatus.value?.phase === 'pulling-image') return `Pulling ${agentStatus.value.image}`;
  if (agentStatus.value?.phase === 'activity') return agentStatus.value.label;
  if (status.value === 'submitted') return 'Contacting AI provider';

  const latestMessage = messages.value.at(-1);
  if (latestMessage?.role === 'assistant') {
    for (let index = latestMessage.parts.length - 1; index >= 0; index -= 1) {
      const part = latestMessage.parts[index];
      if (textPart(part) && part.text) return 'Writing response';
      const currentTool = toolPart(part);
      if (!currentTool) continue;
      return toolState(currentTool) === 'working' ? toolLabel(currentTool) : 'Reviewing results';
    }
  }
  return 'Planning next step';
});
const environmentChanges = computed(() => environmentSnapshot.value !== environmentSignature(environmentDialog.variables));
const visibleLogs = computed(() => {
  if (!logs.value?.content) return 'No recent logs.';
  const search = logs.value.search.trim().toLowerCase();
  let lines = logs.value.content.split(/\r?\n/);
  if (search) lines = lines.filter((line) => line.toLowerCase().includes(search));
  if (logs.value.reverse) lines.reverse();
  return lines.join('\n') || 'No matching log lines.';
});
const selectedProvider = computed(() => providers.value.find((provider) => provider.id === settingsForm.provider));
const selectedModel = computed(() => useCustomModel.value ? settingsForm.customModel.trim() : settingsForm.model);
const activeProvider = computed(() => providers.value.find((provider) => provider.id === settings.value?.provider));

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value.toFixed(index >= 3 ? 1 : 0)} ${units[index]}`;
}

function formatUptime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function formatCompactTokens(tokens: number) {
  if (tokens < 1000) return tokens.toLocaleString('en-US');
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(tokens / 1000)}k`;
}

function formatTokenCount(tokens: number) {
  return tokens.toLocaleString('en-US');
}

function relativeTime(timestamp: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d`;
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(timestamp));
}

function deploymentDate(timestamp: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(timestamp));
}

function conversationId() {
  return `conversation_${crypto.randomUUID()}`;
}

function updateRecentConversation(summary: ConversationSummary) {
  const { id, title, createdAt, updatedAt } = summary;
  recentConversations.value = [{ id, title, createdAt, updatedAt }, ...recentConversations.value.filter((conversation) => conversation.id !== id)].slice(0, 10);
}

async function refreshConversationHistory() {
  historyLoading.value = true;
  try {
    recentConversations.value = await api<ConversationSummary[]>('/api/conversations?limit=10');
  } catch (error) {
    dashboardError.value = error instanceof Error ? `Conversation history could not be loaded: ${error.message}` : 'Conversation history could not be loaded';
  } finally {
    historyLoading.value = false;
  }
}

async function restoreRecentConversation() {
  await refreshConversationHistory();
  const savedId = savedConversationId();
  if (savedId) {
    try {
      activate(await api<ConversationRecord>(`/api/conversations/${encodeURIComponent(savedId)}`, { cache: 'no-store' }));
      return;
    } catch { /* Fall back to the most recent server-side conversation. */ }
  }
  const mostRecent = recentConversations.value[0];
  if (!mostRecent) return;
  const conversation = await api<ConversationRecord>(`/api/conversations/${encodeURIComponent(mostRecent.id)}`);
  activate(conversation);
}

async function loadConversation(id: string) {
  const scope = suspendGitHubWebhookWidgets();
  try {
    await persistConversation();
    const conversation = await api<ConversationRecord>(`/api/conversations/${encodeURIComponent(id)}`);
    activate(conversation);
    prompt.value = '';
    continuedRequestIds.clear();
    historyMenu.value?.removeAttribute('open');
    await nextTick();
    transcript.value?.scrollTo({ top: transcript.value.scrollHeight });
    composerInput.value?.focus();
  } catch (error) {
    dashboardError.value = error instanceof Error ? `Conversation could not be loaded: ${error.message}` : 'Conversation could not be loaded';
  } finally {
    if (authenticated.value && githubWebhookScope.value === scope) githubWebhookScope.value = new AbortController();
  }
}

function handleHistoryToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) void refreshConversationHistory();
}

function closeHistoryOutside(event: PointerEvent) {
  if (historyMenu.value?.open && !historyMenu.value.contains(event.target as Node)) historyMenu.value.removeAttribute('open');
}

async function copyConversationDebug() {
  const payload = {
    format: 'halfcloud-conversation-debug',
    version: 1,
    exportedAt: new Date().toISOString(),
    provider: settings.value?.provider ?? null,
    model: settings.value?.model ?? null,
    status: status.value,
    tokenUsage: conversationTokenUsage.value,
    agentStatus: agentStatus.value,
    error: agentErrorDetails.value ?? (chatError.value ? {
      name: chatError.value.name,
      message: chatError.value.message,
    } : null),
    messages: messages.value,
  };

  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    debugCopyState.value = 'copied';
  } catch {
    debugCopyState.value = 'failed';
  }
  if (debugCopyTimer) window.clearTimeout(debugCopyTimer);
  debugCopyTimer = window.setTimeout(() => { debugCopyState.value = 'idle'; }, 2000);
}

function textPart(part: unknown): part is { type: 'text'; text: string } {
  return typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text';
}

function renderMarkdown(text: string) {
  return markdown.render(text);
}

function privateAddresses(container: ContainerInfo) {
  return container.internalPorts
    .filter((port) => port.protocol === 'tcp')
    .map((port) => `${container.name}:${port.port}`);
}

function toggleApp(appId: string) {
  if (expandedAppIds.has(appId)) expandedAppIds.delete(appId);
  else expandedAppIds.add(appId);
}

function toolPart(part: unknown) {
  if (typeof part !== 'object' || part === null) return null;
  const value = part as Record<string, unknown>;
  if (typeof value.type !== 'string' || (!value.type.startsWith('tool-') && value.type !== 'dynamic-tool')) return null;
  return value;
}

function toolName(part: Record<string, unknown>) {
  const type = String(part.type);
  return type === 'dynamic-tool' ? String(part.toolName ?? 'tool') : type.slice(5);
}

type MessagePartGroup =
  | { kind: 'text'; key: string; part: { type: 'text'; text: string } }
  | { kind: 'tools'; key: string; parts: Record<string, unknown>[] };

function groupMessageParts(parts: readonly unknown[]): MessagePartGroup[] {
  const groups: MessagePartGroup[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (textPart(part)) {
      groups.push({ kind: 'text', key: `text-${index}`, part });
      continue;
    }

    const currentTool = toolPart(part);
    if (!currentTool) continue;
    const previous = groups.at(-1);
    if (previous?.kind === 'tools' && toolName(previous.parts[0]!) === toolName(currentTool)) {
      previous.parts.push(currentTool);
    } else {
      groups.push({ kind: 'tools', key: `tools-${index}`, parts: [currentTool] });
    }
  }
  return groups;
}

function latestTool(parts: Record<string, unknown>[]) {
  return parts[parts.length - 1]!;
}

function toolGroupDetails(parts: Record<string, unknown>[]) {
  return parts.flatMap((part) => toolDetails(part));
}

function toolLabel(part: Record<string, unknown>) {
  const name = toolName(part);
  if (['createApp', 'addService', 'createGitApp', 'retryGitAppClone', 'resumePrivateGitApp', 'buildRepositoryImage', 'updateGitApp'].includes(name) && toolState(part) === 'working') {
    if (agentStatus.value?.phase === 'pulling-image') return `Pulling ${agentStatus.value.image}`;
    if (agentStatus.value?.phase === 'activity') return agentStatus.value.label;
  }
  const labels: Record<string, string> = {
    searchContainerImages: 'Finding the right software',
    getServerMaintenance: 'Checking VPS security updates', configureServerSecurityUpdates: 'Configuring automatic security patches',
    updateGitApp: 'Updating App', refreshGitRepository: 'Fetching latest Git changes', resetGitRepository: 'Resetting local repository changes', clearStaleGitLocks: 'Checking for stale Git locks', deployRepositoryImage: 'Updating Service', copyEnvironmentVariables: 'Copying application environment',
    retryGitAppClone: 'Retrying repository clone', resumePrivateGitApp: 'Cloning private repository',
    listApps: 'Inspecting Apps', createApp: 'Creating App', createGitApp: 'Cloning repository', inspectRepository: 'Inspecting repository', listRepositoryDirectory: 'Browsing repository', readRepositoryFile: 'Reading project file', writeRepositoryDeploymentFile: 'Preparing Docker configuration', buildRepositoryImage: 'Building application', addService: 'Adding Service', renameApp: 'Renaming App',
    startApp: 'Starting App', stopApp: 'Stopping App', restartApp: 'Restarting App', recreateApp: 'Recreating App', startService: 'Starting Service', stopService: 'Stopping Service', restartService: 'Restarting Service', recreateService: 'Recreating Service', removeService: 'Removing Service', deleteApp: 'Deleting App',
    getAppLogs: 'Reading App logs', getServiceLogs: 'Reading Service logs', runServiceCommand: 'Running Service command', runServiceInitializationCommand: 'Initializing Service', configureServiceUpdateCommand: 'Configuring deployment command', configureServiceDeploymentStrategy: 'Configuring deployment strategy', verifyGitDeployment: 'Verifying application', getApp: 'Inspecting App', getHostStatus: 'Inspecting host',
    setEnvironmentVariable: 'Updating application environment', listEnvironment: 'Inspecting application environment',
    inspectContainer: 'Inspecting application', requestEnvironmentVariable: 'Requesting an environment variable', generateEnvironmentSecret: 'Generating application secret',
    listManagedVolumes: 'Inspecting managed storage', listDockerVolumes: 'Inspecting all storage', inspectManagedVolume: 'Inspecting managed volume',
    reconcileManagedVolume: 'Reconciling managed volume', deleteManagedVolume: 'Deleting managed volume', deleteUnusedVolume: 'Deleting unused volume',
    listUnusedImages: 'Finding removable software', pruneUnusedImages: 'Removing unused software',
    analyzeServerDisk: 'Analyzing server disk usage', cleanServerDisk: 'Freeing server disk space',
    repairStorageOwnership: 'Repairing storage ownership', addServiceStorage: 'Adding persistent storage', addServiceConfigurationFile: 'Preparing configuration file',
    listServiceDomains: 'Inspecting service domains', addServiceDomain: 'Adding service domain',
    removeServiceDomain: 'Removing service domain', setPrimaryServiceDomain: 'Changing primary domain',
    listHostnameRedirects: 'Inspecting hostname redirects', addHostnameRedirect: 'Adding hostname redirect',
    removeHostnameRedirect: 'Removing hostname redirect',
    inspectRouteAccess: 'Inspecting route access', requestBasicAuthSetup: 'Protecting route',
    requestBasicAuthPasswordChange: 'Changing route credentials', removeRouteProtection: 'Making route public',
    requestGitHubWebhookSetup: 'Setting up GitHub automatic updates', getGitHubWebhookSetup: 'Checking GitHub automatic updates',
    listForkRecipes: 'Checking preview recipes', deployBranchPreview: 'Deploying branch preview',
    getPreviewSeedStatus: 'Checking preview seed setup', configurePreviewSeedPreparation: 'Configuring preview seed preparation',
    getBranchRecipePlan: 'Reading the verified deployment', createBranchRecipeFromDeployment: 'Saving the branch recipe',
    replaceBranchRecipeFromDeployment: 'Replacing the branch recipe',
    configureBranchRecipeLifetime: 'Saving preview lifetime',
    getContainerLogs: 'Reading logs', getContainerStats: 'Reading container metrics', getServerStats: 'Reading server metrics',
  };
  return labels[name] ?? name;
}

function basicAuthRequest(part: Record<string, unknown>) {
  const name = toolName(part);
  if (name !== 'requestBasicAuthSetup' && name !== 'requestBasicAuthPasswordChange') return undefined;
  const output = recordValue(part.output);
  const requestId = output?.requestId;
  const routeId = output?.routeId;
  if (!output || typeof requestId !== 'string' || typeof routeId !== 'string') return undefined;
  if (!basicAuthRequestForms[requestId]) basicAuthRequestForms[requestId] = { username: '', password: '', saving: false, error: '' };
  return {
    requestId,
    routeId,
    hostname: typeof output.hostname === 'string' ? output.hostname : 'this route',
    changing: output.operation === 'change',
    status: output.status === 'completed' ? 'completed' : 'pending',
    form: basicAuthRequestForms[requestId]!,
  };
}

function repositorySetup(part: Record<string, unknown>) {
  const name = toolName(part);
  if (name !== 'createGitApp' && name !== 'retryGitAppClone' && name !== 'getRepositoryDeployKey') return undefined;
  const output = recordValue(part.output);
  const setup = recordValue(output?.repositorySetup) ?? output;
  const appId = setup?.appId ?? output?.appId;
  if (!setup || typeof appId !== 'string' || (setup.status !== 'pending' && setup.status !== 'verified')) return undefined;
  if (!repositorySetupForms[appId]) repositorySetupForms[appId] = { verifying: false, copied: false, error: '' };
  return {
    appId,
    status: setup.status as 'pending' | 'verified',
    repository: typeof setup.repository === 'string' ? setup.repository : 'this repository',
    settingsUrl: typeof setup.settingsUrl === 'string' ? setup.settingsUrl : '',
    publicKey: typeof setup.publicKey === 'string' ? setup.publicKey : '',
    title: typeof setup.title === 'string' ? setup.title : 'HalfCloud',
    form: repositorySetupForms[appId]!,
  };
}

function githubWebhookSetup(part: Record<string, unknown>) {
  const name = toolName(part);
  if (name !== 'requestGitHubWebhookSetup' && name !== 'getGitHubWebhookSetup') return undefined;
  return safeGitHubWebhookSetup(part.output);
}

function automaticDeployOffer(part: Record<string, unknown>) {
  if (toolName(part) !== 'verifyGitDeployment' || part.state !== 'output-available') return undefined;
  const output = recordValue(part.output);
  if (output?.verified !== true || output.firstDeployment !== true || typeof output.appId !== 'string') return undefined;
  return { appId: output.appId, provider: output.provider, choice: output.automaticDeployChoice };
}

async function chooseAutomaticDeploy(part: Record<string, unknown>, choice: 'yes' | 'no') {
  const offer = automaticDeployOffer(part);
  if (!offer || offer.choice || chatBusy.value || (choice === 'yes' && !settings.value?.llmReady)) return;
  part.output = { ...recordValue(part.output), automaticDeployChoice: choice };
  await persistConversation();
  if (choice === 'no') return;
  try {
    if (!activeConversationId.value) activeConversationId.value = conversationId();
    await sendMessage({ text: `Yes, set up automatic deployments for App ${offer.appId}. Use the GitHub webhook setup if supported; if not, explain the limitation. Do not enable it until I complete the setup widget.` });
  } catch {
    part.output = { ...recordValue(part.output), automaticDeployChoice: undefined };
    await persistConversation();
  }
}

function updateGitHubWebhookSetup(part: Record<string, unknown>, value: GitHubWebhookSetupInfo) {
  if (!authenticated.value || githubWebhookScope.value.signal.aborted
    || !messages.value.some((message) => message.parts.some((candidate) => candidate === part))) return;
  const safe = safeGitHubWebhookSetup(value);
  if (!safe || safe.appId !== githubWebhookSetup(part)?.appId) return;
  part.output = safe;
  void persistConversation();
}

function suspendGitHubWebhookWidgets() {
  githubWebhookScope.value.abort();
  const scope = new AbortController();
  scope.abort();
  githubWebhookScope.value = scope;
  return scope;
}

async function copyRepositoryPublicKey(part: Record<string, unknown>) {
  const setup = repositorySetup(part);
  if (!setup?.publicKey) return;
  try {
    await navigator.clipboard.writeText(setup.publicKey);
    setup.form.copied = true;
  } catch {
    setup.form.error = 'Could not copy automatically. Select the public key and copy it manually.';
  }
}

async function verifyRepositorySetup(part: Record<string, unknown>) {
  const setup = repositorySetup(part);
  if (!setup || setup.status === 'verified' || setup.form.verifying || chatBusy.value) return;
  const origin = activeConversationId.value;
  setup.form.verifying = true;
  setup.form.error = '';
  try {
    const result = await api<Record<string, unknown>>(`/api/apps/${encodeURIComponent(setup.appId)}/repository/verify`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (!authenticated.value || activeConversationId.value !== origin
      || !messages.value.some((message) => message.parts.some((candidate) => candidate === part))) return;
    part.output = result;
    await persistConversation();
    await Promise.all([
      refreshDashboard(),
      activeConversationId.value === origin && repositorySetup(part)?.status === 'verified'
        ? continueAfterInput(setup.appId)
        : undefined,
    ]);
  } catch (error) {
    setup.form.error = error instanceof Error ? error.message : 'HalfCloud still cannot access this repository using the deploy key.';
  } finally {
    setup.form.verifying = false;
  }
}

async function submitBasicAuthRequest(part: Record<string, unknown>) {
  const request = basicAuthRequest(part);
  if (!request || request.status === 'completed' || !request.form.username || request.form.password.length < 8) return;
  request.form.saving = true;
  request.form.error = '';
  try {
    const result = await api<Record<string, unknown>>(`/api/routes/${encodeURIComponent(request.routeId)}/basic-auth-requests/${encodeURIComponent(request.requestId)}`, {
      method: 'PUT',
      body: JSON.stringify({ username: request.form.username, password: request.form.password }),
    });
    request.form.password = '';
    part.output = result;
    await persistConversation();
    await refreshDashboard();
  } catch (error) {
    request.form.error = error instanceof Error ? error.message : 'Could not configure password protection';
  } finally {
    request.form.saving = false;
  }
}

function toolState(part: Record<string, unknown>) {
  const state = String(part.state ?? '');
  const command = serviceCommandResult(part);
  if (command && (command.running || command.exitCode !== 0)) return 'failed';
  if (state === 'output-available') return 'complete';
  if (state === 'output-error' || state === 'output-denied') return 'failed';
  if (state === 'approval-requested') return 'approval';
  return 'working';
}

function toolStateLabel(part: Record<string, unknown>) {
  const state = String(part.state ?? '');
  if (state === 'input-streaming') return 'preparing';
  if (state === 'approval-requested') return 'confirmation';
  if (state === 'approval-responded') return recordValue(part.approval)?.approved ? 'confirmed' : 'dismissed';
  if (state === 'output-available') return 'complete';
  if (state === 'output-error') return 'failed';
  if (state === 'output-denied') return 'dismissed';
  return 'executing';
}

function recordValue(value: unknown) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function toolDetails(part: Record<string, unknown>) {
  const details: Array<{ text: string; href?: string }> = [];
  const name = toolName(part);
  const input = recordValue(part.input);
  const output = recordValue(part.output);

  if (name === 'listApps') details.push({ text: 'Reading Apps, Services, status, CPU and memory' });
  if (name === 'deployBranchPreview' && typeof input?.branch === 'string') details.push({ text: `Branch: ${input.branch}` });
  if (name === 'getHostStatus') details.push({ text: 'Reading host CPU, memory, disk and uptime' });
  if (name === 'createGitApp' || name === 'retryGitAppClone') {
    if (typeof input?.name === 'string') details.push({ text: `Name: ${input.name}` });
    if (typeof input?.repositoryUrl === 'string') details.push({ text: `Repository: ${input.repositoryUrl}` });
    if (typeof output?.source === 'object') {
      const source = recordValue(output.source);
      if (typeof source?.branch === 'string') details.push({ text: `Branch: ${source.branch}` });
      if (typeof source?.resolvedCommit === 'string') details.push({ text: `Commit: ${source.resolvedCommit.slice(0, 12)}` });
    }
  }
  if (name === 'readRepositoryFile' || name === 'writeRepositoryDeploymentFile') {
    if (typeof input?.path === 'string') details.push({ text: `File: ${input.path}` });
  }
  if (name === 'buildRepositoryImage' && typeof output?.image === 'string') details.push({ text: `Built: ${output.image}` });
  if (name === 'verifyGitDeployment' && typeof output?.publicUrl === 'string') details.push({ text: output.publicUrl, href: output.publicUrl });
  if (name === 'createApp') {
    if (typeof input?.name === 'string') details.push({ text: `Name: ${input.name}` });
    if (Array.isArray(input?.services)) {
      for (const service of input.services) {
        const value = recordValue(service);
        if (typeof value?.name === 'string' && typeof value.image === 'string') details.push({ text: `${value.name}: ${value.image}` });
      }
    }
    const ports = recordValue(input?.ports);
    if (ports) for (const [host, container] of Object.entries(ports)) details.push({ text: `Port: ${host} → ${String(container)}` });
    const volumes = recordValue(input?.volumes);
    if (volumes) for (const [source, destination] of Object.entries(volumes)) details.push({ text: `Storage: ${source} → ${String(destination)}` });
    const namedVolumes = recordValue(input?.namedVolumes);
    if (namedVolumes) for (const [source, destination] of Object.entries(namedVolumes)) details.push({ text: `Named storage: ${source} → ${String(destination)}` });
    const environment = recordValue(input?.environment);
    if (environment && Object.keys(environment).length) details.push({ text: `Environment keys: ${Object.keys(environment).join(', ')}` });
    if (typeof input?.hostname === 'string') details.push({ text: `Hostname: ${input.hostname}` });
    if (Array.isArray(output?.steps)) {
      for (const step of output.steps) if (typeof step === 'string') details.push({ text: step });
    }
    if (typeof output?.url === 'string' && /^https?:\/\//.test(output.url)) details.push({ text: output.url, href: output.url });
  }
  const appTarget = input?.appId;
  let targetedApp: AppInfo | undefined;
  if (typeof appTarget === 'string') {
    targetedApp = apps.value.find((candidate) => candidate.id === appTarget || candidate.id.startsWith(appTarget) || candidate.name === appTarget);
    const appName = typeof output?.appName === 'string' ? output.appName : targetedApp?.name;
    details.push({ text: `App: ${appName ?? appTarget}` });
  }
  const serviceTarget = input?.containerId ?? input?.serviceId;
  if (typeof serviceTarget === 'string') {
    const candidates = (targetedApp ? [targetedApp] : apps.value).flatMap((app) => app.services.map((service) => ({ app, service })));
    const match = candidates.find(({ service }) => service.id === serviceTarget || service.id.startsWith(serviceTarget) || service.serviceId === serviceTarget || service.name === serviceTarget);
    details.push({ text: `Service: ${match ? `${match.app.name} / ${match.service.name}` : serviceTarget}` });
  }
  if (name === 'getApplicationLogs' && typeof input?.tail === 'number') details.push({ text: `Recent lines: ${input.tail}` });
  if (name === 'setEnvironmentVariable' && typeof input?.name === 'string') details.push({ text: `Environment key: ${input.name}` });
  if (['runServiceCommand', 'runServiceInitializationCommand', 'configureServiceUpdateCommand'].includes(name) && Array.isArray(input?.command)) details.push({ text: `Arguments: ${JSON.stringify(input.command)}` });
  if (name === 'configureServiceUpdateCommand') details.push({ text: input?.command === null ? 'Remove saved pre-deploy command' : 'Runs before every future Git deployment, including GitHub pushes' });
  if (name === 'configurePreviewSeedPreparation' && Array.isArray(input?.commands)) {
    details.push({ text: `Recipe: ${input.recipeId}` });
    details.push({ text: input.commands.length ? `Commands: ${JSON.stringify(input.commands)}` : 'Remove preparation commands' });
  }
  if (['createBranchRecipeFromDeployment', 'replaceBranchRecipeFromDeployment'].includes(name) && Array.isArray(input?.extraSetup)) {
    for (const raw of input.extraSetup) {
      const step = recordValue(raw);
      if (step) details.push({ text: `${step.phase === 'after-start' ? 'After start' : 'Before start'} · ${step.serviceId}: ${JSON.stringify(step.command)}` });
    }
  }
  if (name === 'configureServiceDeploymentStrategy') details.push({ text: input?.strategy === 'blue-green' ? 'Deployment: healthy blue/green HTTP traffic switch' : 'Deployment: stop/start replacement' });
  if (name === 'runServiceInitializationCommand') details.push({ text: input?.networkMode === 'service' ? 'Network: live Service localhost' : 'Network: private App network' });
  if (typeof input?.volumeName === 'string') details.push({ text: `Volume: ${input.volumeName}` });
  if (typeof input?.mountTarget === 'string') details.push({ text: `Mount: ${input.mountTarget}` });
  if (name === 'addServiceStorage' && typeof input?.target === 'string') details.push({ text: `Data directory: ${input.target}` });
  if (name === 'addServiceStorage' && typeof input?.localName === 'string') details.push({ text: `New storage: ${input.localName}` });
  if (typeof input?.hostname === 'string' && name.includes('ServiceDomain')) details.push({ text: `Domain: ${input.hostname}` });
  if (typeof input?.routeId === 'string') {
    const match = apps.value.flatMap((app) => app.services.flatMap((service) => service.domains)).find((domain) => domain.id === input.routeId);
    details.push({ text: `Route: ${match?.hostname ?? input.routeId}` });
  }
  if (name === 'cleanServerDisk' && Array.isArray(input?.categories)) {
    const labels: Record<string, string> = {
      journal: 'System journal: rotate and erase existing history',
      rotatedLogs: 'Archived system logs, including sign-in and package history',
      coreDumps: 'System crash dumps', aptCache: 'Downloaded Ubuntu packages',
      npmCache: 'HalfCloud npm download cache', buildCache: 'All unused Docker build cache',
      unusedImages: 'All software images unused by existing containers',
    };
    for (const key of new Set(input.categories)) {
      if (typeof key === 'string' && Object.hasOwn(labels, key)) details.push({ text: labels[key] });
    }
  }
  if (name === 'pruneUnusedImages') details.push({ text: 'Software: all images unused by existing Apps' });
  if (name === 'listUnusedImages' && Array.isArray(output?.images)) details.push({ text: `Found ${output.images.length} unused software image${output.images.length === 1 ? '' : 's'}` });
  if (name === 'listApps' && Array.isArray(part.output)) details.push({ text: `Found ${part.output.length} App${part.output.length === 1 ? '' : 's'}` });
  if (typeof part.errorText === 'string') details.push({ text: part.errorText });
  return details;
}

function serviceCommandResult(part: Record<string, unknown>) {
  if (toolName(part) !== 'runServiceCommand' || part.state !== 'output-available') return undefined;
  const output = recordValue(part.output);
  return output && typeof output.output === 'string' ? output : undefined;
}

function environmentRequest(part: Record<string, unknown>) {
  if (toolName(part) !== 'requestEnvironmentVariable') return undefined;
  const input = recordValue(part.input);
  const output = recordValue(part.output);
  const requestId = output?.requestId;
  const serviceId = output?.serviceId ?? input?.serviceId;
  const name = output?.name ?? input?.name;
  if (typeof requestId !== 'string' || typeof serviceId !== 'string' || typeof name !== 'string') return undefined;
  const rawTargets = Array.isArray(output?.targets)
    ? output.targets
    : [{ serviceId, name }, ...(Array.isArray(input?.additionalTargets) ? input.additionalTargets : [])];
  const targets = rawTargets.flatMap((target) => {
    const candidate = recordValue(target);
    return typeof candidate?.serviceId === 'string' && typeof candidate?.name === 'string'
      ? [{ serviceId: candidate.serviceId, name: candidate.name }]
      : [];
  });
  if (!environmentRequestForms[requestId]) environmentRequestForms[requestId] = { value: '', protectedFromAI: true, saving: false, error: '' };
  return {
    requestId,
    serviceId,
    name,
    targets: targets.length ? targets : [{ serviceId, name }],
    description: typeof output?.description === 'string' ? output.description : typeof input?.description === 'string' ? input.description : '',
    status: output?.status === 'completed' ? 'completed' : 'pending',
    form: environmentRequestForms[requestId]!,
  };
}

function environmentTargetLabel(target: { serviceId: string; name: string }) {
  for (const app of apps.value) {
    const service = app.services.find((candidate) => candidate.serviceId === target.serviceId || candidate.id === target.serviceId || candidate.name === target.serviceId);
    if (service) return `${app.name} / ${service.name}: ${target.name}`;
  }
  return target.name;
}

async function submitEnvironmentRequest(part: Record<string, unknown>) {
  const request = environmentRequest(part);
  if (!request || request.status === 'completed' || !request.form.value) return;
  request.form.saving = true;
  request.form.error = '';
  try {
    const result = await api<Record<string, unknown>>(`/api/containers/${encodeURIComponent(request.serviceId)}/environment-requests/${encodeURIComponent(request.requestId)}`, {
      method: 'PUT',
      body: JSON.stringify({ value: request.form.value, protectedFromAI: request.form.protectedFromAI }),
    });
    request.form.value = '';
    part.output = result;
    await persistConversation();
    await refreshDashboard();
  } catch (error) {
    request.form.error = error instanceof Error ? error.message : 'Could not save environment variable';
  } finally {
    request.form.saving = false;
  }
}

async function continueAfterInput(requestId: string) {
  if (chatBusy.value || continuedRequestIds.has(requestId)) return;
  continuedRequestIds.add(requestId);
  try {
    await sendMessage({ text: 'Continue with the task now that I provided the requested information.' });
  } catch {
    continuedRequestIds.delete(requestId);
  }
}

function approvalRequest(part: Record<string, unknown>) {
  if (part.state !== 'approval-requested') return undefined;
  const approval = recordValue(part.approval);
  return typeof approval?.id === 'string' && approval.isAutomatic !== true ? approval.id : undefined;
}

function approvalCopy(part: Record<string, unknown>) {
  const name = toolName(part);
  const targets = toolDetails(part).map((detail) => detail.text);
  if (name === 'cleanServerDisk') return { title: 'Free disk space on this server?', detail: 'The listed items will be permanently deleted. Apps and volumes are kept. Future builds may take longer.', targets };
  if (name === 'deleteManagedVolume') return { title: 'Delete this volume permanently?', detail: 'All data in this managed volume will be permanently removed.', targets };
  if (name === 'deleteUnusedVolume') return { title: 'Delete this unused volume permanently?', detail: 'All data in this volume will be permanently removed. Unlabeled volumes may not have been created by HalfCloud.', targets };
  if (name === 'pruneUnusedImages') return { title: 'Remove all unused software?', detail: 'Apps and saved data will remain. Removed software will be downloaded again if it is needed later.', targets };
  if (name === 'removeService') return { title: 'Remove this Service?', detail: 'The Service will be removed from its App. Managed persistent data will remain.', targets };
  if (name === 'resetGitRepository') return { title: 'Discard local repository changes?', detail: 'Local edits and untracked or ignored files in this App’s checkout will be permanently removed. Running Services, persistent storage, deploy keys and saved deployment recipes will remain.', targets };
  if (name === 'clearStaleGitLocks') return { title: 'Clear stale Git locks for this App?', detail: 'Approve only after any Git commands you started manually in this checkout have finished. HalfCloud checks known lock files at least five minutes old and preserves local changes.', targets };
  if (name === 'repairStorageOwnership') return { title: 'Repair this storage ownership?', detail: 'The application may be briefly stopped while ownership is changed recursively.', targets };
  if (name === 'addServiceStorage') return { title: 'Add persistent storage to this Service?', detail: 'The Service will be briefly stopped while its existing data directory is copied into new persistent storage. Its settings and existing storage will be preserved.', targets };
  if (name === 'runServiceInitializationCommand') {
    const sharesServiceNetwork = recordValue(part.input)?.networkMode === 'service';
    return {
      title: 'Run this Service command?',
      detail: sharesServiceNetwork
        ? 'The command can change persistent data and access the running Service through localhost using configured credentials. It runs in a temporary container and does not restart the original Service.'
        : 'The command can change persistent data and contact private Services using configured credentials. It runs in a temporary container without publishing ports and does not start or stop the original Service.',
      targets,
    };
  }
  if (name === 'configureServiceUpdateCommand') {
    const removing = recordValue(part.input)?.command === null;
    return {
      title: removing ? 'Remove this deployment command?' : 'Save this command for future deployments?',
      detail: removing
        ? 'Future Git updates will no longer run this Service’s saved pre-deploy command.'
        : 'Approve once to run this command with each new image before manual and automatic Git deployments. It uses existing credentials and storage while the old App remains running. Failures stop deployment; database changes are not rolled back.',
      targets,
    };
  }
  if (name === 'configurePreviewSeedPreparation') return {
    title: 'Save these preview preparation commands?',
    detail: 'This replaces the preparation commands for this recipe. They run before the existing seed on the first deployment of each new preview and can change its data.',
    targets,
  };
  if (name === 'createBranchRecipeFromDeployment' || name === 'replaceBranchRecipeFromDeployment') return {
    title: name === 'replaceBranchRecipeFromDeployment' ? 'Replace this branch recipe?' : 'Save this branch recipe?',
    detail: 'New previews copy all source variables, including secrets, and replay saved setup. Branch code can read the variables. Replacing a recipe keeps its token and replaces its custom preview settings.',
    targets,
  };
  if (name === 'removeRouteProtection') return { title: 'Make this route public?', detail: 'Anyone who knows the URL will be able to access it without a password.', targets };
  if (name === 'deleteApp') {
    const deletesData = recordValue(part.input)?.deleteData === true;
    return {
      title: 'Delete this App permanently?',
      detail: deletesData ? 'The App and all its managed persistent data will be permanently removed.' : 'The App will be removed. Its image and managed persistent data will remain.',
      targets,
    };
  }
  return { title: 'Confirm this operation?', detail: 'Review the target before continuing.', targets };
}

async function respondToApproval(part: Record<string, unknown>, approved: boolean) {
  const id = approvalRequest(part);
  if (!id || respondingApprovalId.value || chatBusy.value) return;
  respondingApprovalId.value = id;
  try {
    await addToolApprovalResponse({
      id,
      approved,
      reason: approved ? 'User explicitly approved the requested operation' : 'User dismissed the requested operation',
    });
  } finally {
    respondingApprovalId.value = '';
  }
}

async function bootstrap() {
  loading.value = true;
  try {
    const session = await api<{ authenticated: boolean }>('/api/auth/session');
    authenticated.value = session.authenticated;
    if (authenticated.value) await loadDashboard();
  } finally {
    loading.value = false;
  }
}

async function login() {
  if (loginSubmitting.value) return;
  loginError.value = '';
  loginSubmitting.value = true;
  loginLoadingTimer = window.setTimeout(() => { showLoginLoading.value = true; }, 300);
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ accessCode: accessCode.value.trim() }) });
    authenticated.value = true;
    accessCode.value = '';
    await loadDashboard();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    loginError.value = message === 'Invalid access code'
      ? "That access code doesn't match this HalfCloud instance."
      : message || 'HalfCloud could not sign you in. Please try again.';
  } finally {
    if (loginLoadingTimer) window.clearTimeout(loginLoadingTimer);
    loginLoadingTimer = undefined;
    loginSubmitting.value = false;
    showLoginLoading.value = false;
  }
}

function formatAccessCode(event: Event) {
  const input = event.target as HTMLInputElement;
  const normalized = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  accessCode.value = normalized.length > 6 ? `${normalized.slice(0, 6)}-${normalized.slice(6)}` : normalized;
}

async function saveServerName() {
  const name = serverNameDraft.value.trim();
  if (!name || name === serverName.value || serverNameSaving.value) {
    serverNameDraft.value = serverName.value;
    return;
  }
  serverNameSaving.value = true;
  try {
    const saved = await api<{ name: string }>('/api/settings/instance', {
      method: 'PUT',
      body: JSON.stringify({ name }),
    });
    serverName.value = saved.name;
    serverNameDraft.value = saved.name;
  } catch (error) {
    serverNameDraft.value = serverName.value;
    dashboardError.value = error instanceof Error ? `Server name could not be saved: ${error.message}` : 'Server name could not be saved';
  } finally {
    serverNameSaving.value = false;
  }
}

function cancelServerName(event: Event) {
  serverNameDraft.value = serverName.value;
  (event.currentTarget as HTMLInputElement).blur();
}

async function logout() {
  const scope = suspendGitHubWebhookWidgets();
  try {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    clearSession();
  } finally {
    if (authenticated.value && githubWebhookScope.value === scope) githubWebhookScope.value = new AbortController();
  }
}

function clearSession() {
  githubWebhookScope.value.abort();
  detach();
  authenticated.value = false;
  apps.value = [];
  server.value = null;
  settings.value = null;
  serverName.value = 'My server';
  serverNameDraft.value = 'My server';
  settingsOpen.value = false;
  logs.value = null;
  closeEnvironmentDialog();
  prompt.value = '';
  messages.value = [];
  activeConversationId.value = '';
  recentConversations.value = [];
  continuedRequestIds.clear();
  agentErrorDetails.value = null;
  if (refreshTimer) window.clearInterval(refreshTimer);
}

function closeEnvironmentDialog() {
  Object.assign(environmentDialog, { container: null, variables: [], loading: false, error: '' });
  environmentSnapshot.value = '[]';
  revealedEnvironmentValues.clear();
}

function environmentSignature(variables: EnvironmentVariable[]) {
  return JSON.stringify(variables.map(({ id, name, value, protectedFromAI }) => ({ id, name, value, protectedFromAI })));
}

async function openEnvironmentDialog(container: ContainerInfo) {
  closeEnvironmentDialog();
  environmentDialog.container = container;
  environmentDialog.loading = true;
  try {
    const result = await api<{ variables: EnvironmentVariable[] }>(`/api/containers/${encodeURIComponent(container.id)}/environment`);
    if (environmentDialog.container?.id === container.id) {
      environmentDialog.variables = result.variables;
      environmentSnapshot.value = environmentSignature(result.variables);
    }
  } catch (error) {
    environmentDialog.error = error instanceof Error ? error.message : 'Could not load environment';
  } finally {
    environmentDialog.loading = false;
  }
}

function addEnvironmentVariable() {
  const now = new Date().toISOString();
  environmentDialog.variables.push({
    id: `new:${crypto.randomUUID()}`,
    serviceId: environmentDialog.container?.name ?? '',
    name: '',
    value: '',
    protectedFromAI: true,
    createdAt: now,
    updatedAt: now,
  });
}

async function saveEnvironmentChanges() {
  const container = environmentDialog.container;
  if (!container || !environmentChanges.value) return;
  environmentDialog.saving = true;
  environmentDialog.error = '';
  try {
    const result = await api<{ variables: EnvironmentVariable[] }>(`/api/containers/${encodeURIComponent(container.id)}/environment`, {
      method: 'PUT',
      body: JSON.stringify({
        variables: environmentDialog.variables.map(({ id, name, value, protectedFromAI }) => ({
          ...(!id.startsWith('new:') ? { id } : {}),
          name,
          value,
          protectedFromAI,
        })),
      }),
    });
    environmentDialog.variables = result.variables;
    environmentSnapshot.value = environmentSignature(result.variables);
    revealedEnvironmentValues.clear();
    await refreshDashboard();
  } catch (error) {
    environmentDialog.error = error instanceof Error ? error.message : 'Could not save environment changes';
  } finally {
    environmentDialog.saving = false;
  }
}

function toggleEnvironmentValue(id: string) {
  if (revealedEnvironmentValues.has(id)) revealedEnvironmentValues.delete(id);
  else revealedEnvironmentValues.add(id);
}

function deleteEnvironmentVariable(variable: EnvironmentVariable) {
  environmentDialog.variables = environmentDialog.variables.filter((candidate) => candidate.id !== variable.id);
  revealedEnvironmentValues.delete(variable.id);
}

async function loadDashboard() {
  dashboardError.value = '';
  githubWebhookScope.value = new AbortController();
  try {
    const [newSettings, instance, newApps, newServer] = await Promise.all([
      api<LlmSettingsResponse>('/api/settings/llm'),
      api<{ name: string }>('/api/settings/instance'),
      api<AppInfo[]>('/api/apps'),
      api<ServerStats>('/api/server/stats'),
    ]);
    settings.value = newSettings;
    serverName.value = instance.name;
    serverNameDraft.value = instance.name;
    providers.value = newSettings.providers;
    apps.value = newApps;
    server.value = newServer;
    Object.assign(settingsForm, { provider: newSettings.provider ?? '', endpoint: newSettings.endpoint ?? '', apiKey: '', model: newSettings.model ?? '', customModel: '' });
    settingsStage.value = newSettings.configured ? 'summary' : 'picker';
    if (!newSettings.configured) openSettings();
    if (refreshTimer) window.clearInterval(refreshTimer);
    refreshTimer = window.setInterval(refreshDashboard, 7000);
    await restoreRecentConversation();
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : 'Could not load server state';
  }
}

async function refreshDashboard() {
  if (!authenticated.value) return;
  try {
    [apps.value, server.value] = await Promise.all([
      api<AppInfo[]>('/api/apps'),
      api<ServerStats>('/api/server/stats'),
    ]);
    dashboardError.value = '';
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : 'Refresh failed';
  }
}

function openSettings(sourceAppId = '') {
  forkSource.value = sourceAppId;
  settingsTab.value = sourceAppId ? 'api' : 'ai';
  settingsStage.value = settings.value?.configured ? 'summary' : 'picker';
  settingsOpen.value = true;
}

function chooseProvider(provider: ProviderMetadata) {
  Object.assign(settingsForm, {
    provider: provider.id,
    endpoint: settings.value?.provider === provider.id ? settings.value.endpoint ?? '' : '',
    apiKey: '',
    model: settings.value?.provider === provider.id ? settings.value.model ?? '' : '',
    customModel: '',
  });
  credentialsVerified.value = false;
  availableModels.value = [];
  useCustomModel.value = false;
  settingsError.value = '';
  settingsStage.value = 'configure';
}

async function testConnection() {
  if (!settingsForm.provider) return;
  testingSettings.value = true;
  credentialsVerified.value = false;
  settingsError.value = '';
  try {
    const result = await api<{ success: boolean; models: ModelInfo[] }>('/api/settings/llm/test', {
      method: 'POST',
      body: JSON.stringify({ provider: settingsForm.provider, apiKey: settingsForm.apiKey || undefined, endpoint: settingsForm.endpoint || undefined }),
    });
    availableModels.value = result.models;
    credentialsVerified.value = true;
    if (!settingsForm.model || !result.models.some((model) => model.id === settingsForm.model)) {
      settingsForm.model = result.models.find((model) => model.id === selectedProvider.value?.recommendedModel)?.id ?? result.models[0]?.id ?? '';
    }
    if (!result.models.length) useCustomModel.value = true;
  } catch (error) {
    settingsError.value = error instanceof Error ? error.message : 'Could not test connection';
  } finally {
    testingSettings.value = false;
  }
}

async function saveSettings() {
  if (!settingsForm.provider || !credentialsVerified.value || !selectedModel.value) return;
  savingSettings.value = true;
  settingsError.value = '';
  try {
    settings.value = await api<PublicSettings>('/api/settings/llm', {
      method: 'PUT',
      body: JSON.stringify({ provider: settingsForm.provider, endpoint: settingsForm.endpoint || undefined, apiKey: settingsForm.apiKey || undefined, model: selectedModel.value }),
    });
    settingsForm.apiKey = '';
    settingsStage.value = 'summary';
  } catch (error) {
    settingsError.value = error instanceof Error ? error.message : 'Could not save settings';
  } finally {
    savingSettings.value = false;
  }
}

async function submitPrompt() {
  const text = prompt.value.trim();
  if (!text || chatBusy.value || !settings.value?.configured) return;
  agentStatus.value = null;
  agentErrorDetails.value = null;
  prompt.value = '';
  if (!activeConversationId.value) activeConversationId.value = conversationId();
  await sendMessage({ text });
}

async function createBranchRecipe(app: AppInfo) {
  if (!settings.value?.configured) { openSettings(app.id); return; }
  if (chatBusy.value) return;
  if (!activeConversationId.value) activeConversationId.value = conversationId();
  await sendMessage({ text: `Create a branch recipe from the verified deployment of ${app.name} (${app.id}). Copy all Services and their environment, reuse the deployment and first-deploy setup, and find any missing setup in the repository. Ask me only if a setup choice is needed. If there is already a recipe for this App, tell me so I can choose whether to replace it or create a new one.` });
}

async function newConversation() {
  const scope = suspendGitHubWebhookWidgets();
  try {
    await persistConversation();
    detach();
    activeConversationId.value = '';
    messages.value = [];
    prompt.value = '';
    clearError();
    agentStatus.value = null;
    agentErrorDetails.value = null;
    continuedRequestIds.clear();
    await nextTick();
    composerInput.value?.focus();
  } finally {
    if (authenticated.value && githubWebhookScope.value === scope) githubWebhookScope.value = new AbortController();
  }
}

async function runAction(container: ContainerInfo, action: 'start' | 'stop' | 'restart' | 'delete') {
  if (action === 'delete' && !window.confirm(`Delete ${container.name}? The container will be permanently removed; its image will remain.`)) return;
  actionId.value = container.id;
  dashboardError.value = '';
  try {
    await api(`/api/containers/${encodeURIComponent(container.id)}/${action}`, {
      method: 'POST',
      body: JSON.stringify(action === 'delete' ? { confirmed: true } : {}),
    });
    await refreshDashboard();
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : `${action} failed`;
  } finally {
    actionId.value = '';
  }
}

async function runMenuAction(event: Event, container: ContainerInfo, action: 'start' | 'stop' | 'restart' | 'delete') {
  (event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open');
  await runAction(container, action);
}

async function runAppAction(app: AppInfo, action: 'start' | 'stop' | 'restart' | 'recreate' | 'delete') {
  let body: Record<string, unknown> = {};
  if (action === 'delete') {
    if (!window.confirm(`Delete ${app.name}? Its Services and private network will be removed. Persistent data will be kept.`)) return;
    body = { confirmed: true, deleteData: false };
  }
  actionId.value = app.id;
  dashboardNotice.value = null;
  try {
    const result = await api<{ deployKeyRemovalUrl?: string }>(`/api/apps/${encodeURIComponent(app.id)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
    if (action === 'delete' && result.deployKeyRemovalUrl) {
      dashboardNotice.value = { message: 'The local repository and credential were removed. The deploy key may still exist on GitHub.', href: result.deployKeyRemovalUrl };
    }
    await refreshDashboard();
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : `${action} failed`;
  } finally {
    actionId.value = '';
  }
}

async function beginRenameApp(app: AppInfo) {
  editingAppId.value = app.id;
  appNameDraft.value = app.name;
  await nextTick();
  document.getElementById(`app-name-${app.id}`)?.focus();
}

function cancelRenameApp() {
  editingAppId.value = '';
  appNameDraft.value = '';
}

async function saveAppName(app: AppInfo) {
  if (editingAppId.value !== app.id) return;
  const name = appNameDraft.value.trim();
  if (!name || name === app.name) {
    cancelRenameApp();
    return;
  }
  editingAppId.value = '';
  actionId.value = app.id;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    await refreshDashboard();
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : 'Rename failed';
  } finally {
    appNameDraft.value = '';
    actionId.value = '';
  }
}

async function showAppLogs(app: AppInfo) {
  logs.value = { id: app.id, name: app.name, content: '', tail: 200, search: '', reverse: false, loading: true, error: '' };
  actionId.value = app.id;
  await refreshLogs(true);
  actionId.value = '';
}

async function showLogs(container: ContainerInfo) {
  logs.value = { id: container.id, name: container.name, content: '', tail: 200, search: '', reverse: false, loading: true, error: '' };
  actionId.value = container.id;
  await refreshLogs();
  actionId.value = '';
}

async function refreshLogs(appLevel = false) {
  if (!logs.value) return;
  const current = logs.value;
  current.loading = true;
  current.error = '';
  try {
    const base = appLevel || apps.value.some((app) => app.id === current.id) ? '/api/apps' : '/api/containers';
    const result = await api<{ logs: string }>(`${base}/${encodeURIComponent(current.id)}/logs?tail=${current.tail}`);
    if (logs.value === current) current.content = result.logs;
  } catch (error) {
    if (logs.value === current) current.error = error instanceof Error ? error.message : 'Could not read logs';
  } finally {
    if (logs.value === current) current.loading = false;
  }
}

async function setPrimaryDomain(container: ContainerInfo, domain: ServiceDomain) {
  domainAction.value = `${container.id}:${domain.hostname}`;
  dashboardError.value = '';
  try {
    const base = `/api/containers/${encodeURIComponent(container.id)}/domains/${encodeURIComponent(domain.hostname)}`;
    await api(`${base}/primary`, { method: 'PUT', body: '{}' });
    await refreshDashboard();
  } catch (error) {
    dashboardError.value = error instanceof Error ? error.message : 'Could not change primary domain';
  } finally {
    domainAction.value = '';
  }
}

watch(status, (current, previous) => {
  if (current === 'ready' && previous !== 'ready') {
    agentStatus.value = null;
    void refreshDashboard();
    void nextTick(() => composerInput.value?.focus());
  }
});
watch(agentActivityLabel, (current, previous) => {
  if (current !== previous) activityElapsedSeconds.value = 0;
  if (current && !activityTimer) {
    activityTimer = window.setInterval(() => { activityElapsedSeconds.value += 1; }, 1000);
  } else if (!current && activityTimer) {
    window.clearInterval(activityTimer);
    activityTimer = undefined;
  }
}, { immediate: true });
watch(messages, () => nextTick(() => transcript.value?.scrollTo({ top: transcript.value.scrollHeight, behavior: 'smooth' })), { deep: true });
onMounted(bootstrap);
onMounted(() => window.addEventListener('halfcloud:unauthorized', clearSession));
onMounted(() => document.addEventListener('pointerdown', closeHistoryOutside));
onBeforeUnmount(() => {
  githubWebhookScope.value.abort();
  if (refreshTimer) window.clearInterval(refreshTimer);
  if (activityTimer) window.clearInterval(activityTimer);
  if (debugCopyTimer) window.clearTimeout(debugCopyTimer);
  if (loginLoadingTimer) window.clearTimeout(loginLoadingTimer);
  window.removeEventListener('halfcloud:unauthorized', clearSession);
  document.removeEventListener('pointerdown', closeHistoryOutside);
});
</script>

<template>
  <main v-if="loading" class="loading-screen">
    <img class="brand-mark" src="/halfcloud-logo-ui.png" alt="Halfcloud">
    <p>Connecting to host</p>
  </main>

  <main v-else-if="!authenticated" class="auth-shell">
    <section class="auth-intro">
      <svg class="auth-cloud-outline" viewBox="0 0 640 360" aria-hidden="true">
        <path d="M125 278C57 278 27 230 39 181c10-42 46-70 89-69 14-58 65-98 126-98 64 0 117 43 129 102 18-12 39-19 62-19 56 0 102 42 107 97 30 10 51 38 51 70 0 41-33 74-74 74H125c-46 0-84-27-84-60"></path>
      </svg>

      <header class="auth-brand brand">
        <img class="brand-mark" src="/halfcloud-logo-ui.png" alt="">
        <strong>HalfCloud</strong>
      </header>

      <div class="auth-story">
        <h1>Your VPS.<br><span>Just tell it what to run.</span></h1>
        <p class="auth-copy">Deploy applications, databases and Git repositories to your own server without learning Docker, reverse proxies or cloud infrastructure.</p>

        <div class="product-preview" aria-label="Example HalfCloud deployment conversation">
          <div class="preview-message preview-user">
            <span>YOU</span>
            <strong>Deploy WordPress</strong>
          </div>
          <div class="preview-message preview-halfcloud">
            <span>HALFCLOUD</span>
            <strong>Creating WordPress and MariaDB...</strong>
            <ul>
              <li>WordPress container</li>
              <li>MariaDB database</li>
              <li>Persistent storage</li>
              <li>HTTPS configured</li>
            </ul>
            <div class="preview-url">
              wordpress.example.nip.io
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9"></path></svg>
            </div>
          </div>
        </div>
      </div>

      <footer class="auth-benefits" aria-label="HalfCloud benefits">
        <span>Runs on your VPS</span>
        <span>Private by design</span>
        <span>Standard Docker</span>
      </footer>
    </section>
    <section class="auth-panel">
      <div class="auth-panel-inner">
        <div class="auth-mobile-brand brand"><img class="brand-mark" src="/halfcloud-logo-ui.png" alt=""><strong>HalfCloud</strong></div>
        <form @submit.prevent="login">
          <p class="step-label">WELCOME</p>
          <h2>Welcome to HalfCloud</h2>
          <p>This HalfCloud instance is running on your server.</p>

          <div class="instance-card">
            <div class="instance-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="6" rx="2"></rect><rect x="4" y="14" width="16" height="6" rx="2"></rect><path d="M8 7h.01M8 17h.01"></path></svg>
            </div>
            <div>
              <span>HALFCLOUD INSTANCE</span>
              <strong>{{ instanceHostname }}</strong>
              <small v-if="instanceIp">{{ instanceIp }}</small>
            </div>
            <span class="instance-status" title="Instance reachable"></span>
          </div>

          <p class="access-explanation">Enter the access code generated when HalfCloud was installed on this server.</p>
          <label for="access-code">Access code</label>
          <input
            id="access-code"
            :value="accessCode"
            :class="{ 'input-error': loginError }"
            autofocus
            autocomplete="current-password"
            autocapitalize="characters"
            spellcheck="false"
            inputmode="text"
            maxlength="13"
            placeholder="XXXXXX-XXXXXX"
            :aria-invalid="Boolean(loginError)"
            :aria-describedby="loginError ? 'access-code-error' : undefined"
            required
            @input="formatAccessCode"
          >
          <p v-if="loginError" id="access-code-error" class="form-error" role="alert">{{ loginError }}</p>
          <button class="button primary wide auth-submit" type="submit" :disabled="loginSubmitting">
            <span>{{ showLoginLoading ? 'Opening HalfCloud...' : 'Open HalfCloud' }}</span>
            <span v-if="showLoginLoading" class="login-spinner" aria-hidden="true"></span>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"></path></svg>
          </button>
        </form>

        <div class="auth-help">
          <p><strong>Lost your access code?</strong><br>SSH into the server and run:</p>
          <code>cat /home/halfcloudrunner/.halfcloud/secrets/access-code</code>
        </div>
        <p class="auth-trust">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 4.6 2.8 8.2 7 10 4.2-1.8 7-5.4 7-10V6l-7-3Z"></path><path d="m9 12 2 2 4-4"></path></svg>
          Authentication stays on this server.
        </p>
      </div>
    </section>
  </main>

  <main v-else class="app-shell">
    <header class="topbar">
      <div class="brand">
        <img class="brand-mark" src="/halfcloud-logo-ui.png" alt="">
        <strong>HalfCloud</strong>
        <div class="server-identity">
        <span v-if="server" class="health-dot" role="img" aria-label="Host healthy" title="Host healthy"></span>
        <input
          v-model="serverNameDraft"
          class="server-name"
          type="text"
          aria-label="Server name"
          title="Click to rename this server"
          maxlength="128"
          :readonly="serverNameSaving"
          @blur="saveServerName"
          @keydown.enter.prevent="($event.currentTarget as HTMLInputElement).blur()"
          @keydown.esc.prevent="cancelServerName"
        >
        </div>
      </div>
      <div class="header-actions">
        <button v-if="settings?.llmReady && activeProvider" class="active-model" :title="`${activeProvider.label} · ${settings.model}`" type="button" @click="openSettings()">
          <img :src="activeProvider.icon" alt="">
          <span>{{ settings.model }}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <ServerMaintenance />
        <button
          class="header-control theme-toggle"
          type="button"
          :title="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
          :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
          @click="toggleTheme"
        >
          <svg v-if="theme === 'dark'" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"></path></svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13.5A9 9 0 0 1 10.5 3.5a9 9 0 1 0 10 10Z"></path></svg>
        </button>
        <button class="header-control settings-control" title="Settings" aria-label="Settings" @click="openSettings()">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m9.5 4 .6-2h3.8l.6 2 2.9 1.7 2-.5 1.9 3.3-1.5 1.6v3.8l1.5 1.6-1.9 3.3-2-.5-2.9 1.7-.6 2h-3.8l-.6-2-2.9-1.7-2 .5-1.9-3.3 1.5-1.6v-3.8L2.7 8.5l1.9-3.3 2 .5Z"/></svg>
          <span>Settings</span>
        </button>
        <button class="header-control sign-out" title="Sign out" aria-label="Sign out" @click="logout">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M10 12h11m-5-5 5 5-5 5"/></svg>
        </button>
      </div>
    </header>

    <nav class="mobile-tabs" aria-label="Dashboard sections" role="tablist">
      <button type="button" role="tab" :aria-selected="mobileTab === 'operator'" aria-controls="operator-panel" @click="mobileTab = 'operator'">AI Operator</button>
      <button type="button" role="tab" :aria-selected="mobileTab === 'apps'" aria-controls="apps-panel" @click="mobileTab = 'apps'">Apps</button>
      <button type="button" role="tab" :aria-selected="mobileTab === 'server'" aria-controls="server-panel" @click="mobileTab = 'server'">Server</button>
    </nav>

    <section v-if="server" id="server-panel" class="metrics-strip" :class="{ 'mobile-panel-active': mobileTab === 'server' }" role="tabpanel">
      <div><span>CPU</span><strong>{{ server.cpuPercent.toFixed(1) }}%</strong><i><b :style="{ width: `${Math.min(server.cpuPercent, 100)}%` }"></b></i></div>
      <div><span>Memory</span><strong>{{ formatBytes(server.memoryUsed) }} <span>/ {{ formatBytes(server.memoryTotal) }}</span></strong><i><b :style="{ width: `${server.memoryTotal ? server.memoryUsed / server.memoryTotal * 100 : 0}%` }"></b></i></div>
      <div><span>Disk</span><strong>{{ formatBytes(server.diskUsed) }} <span>/ {{ formatBytes(server.diskTotal) }}</span></strong><i><b :style="{ width: `${server.diskTotal ? server.diskUsed / server.diskTotal * 100 : 0}%` }"></b></i></div>
      <div class="uptime"><span>Uptime</span><strong>{{ formatUptime(server.uptimeSeconds) }}</strong></div>
    </section>

    <p v-if="dashboardError" class="global-error">{{ dashboardError }}</p>
    <p v-if="dashboardNotice" class="global-notice">{{ dashboardNotice.message }} <a v-if="dashboardNotice.href" :href="dashboardNotice.href" target="_blank" rel="noopener noreferrer">Open Deploy Keys settings</a></p>

    <div class="workspace">
      <section id="operator-panel" class="chat-panel" :class="{ 'mobile-panel-active': mobileTab === 'operator' }" role="tabpanel">
         <div class="section-heading">
            <div><p class="eyebrow">AI OPERATOR</p></div>
            <div class="chat-heading-actions">
              <div class="conversation-debug-actions">
                <div class="token-usage" tabindex="0" aria-describedby="token-usage-details">
                  <span>{{ formatCompactTokens(conversationTokens) }} tokens</span>
                  <div id="token-usage-details" class="token-usage-tooltip" role="tooltip">
                    <strong>Conversation usage</strong>
                    <dl>
                      <div><dt>Total</dt><dd>{{ formatTokenCount(conversationTokens) }}</dd></div>
                      <div><dt>Input</dt><dd>{{ formatTokenCount(conversationTokenUsage.input) }}</dd></div>
                      <div><dt>Output</dt><dd>{{ formatTokenCount(conversationTokenUsage.output) }}</dd></div>
                      <div><dt>Thinking</dt><dd>{{ formatTokenCount(conversationTokenUsage.thinking) }}</dd></div>
                      <div><dt>Cache read</dt><dd>{{ formatTokenCount(conversationTokenUsage.cacheRead) }}</dd></div>
                      <div><dt>Cache write</dt><dd>{{ formatTokenCount(conversationTokenUsage.cacheWrite) }}</dd></div>
                    </dl>
                  </div>
                </div>
                <button
                  class="conversation-debug-button"
                  :class="debugCopyState"
                  type="button"
                  :title="debugCopyState === 'copied' ? 'Conversation debug data copied' : debugCopyState === 'failed' ? 'Could not copy conversation' : 'Copy conversation debug data'"
                  :aria-label="debugCopyState === 'copied' ? 'Conversation debug data copied' : debugCopyState === 'failed' ? 'Could not copy conversation' : 'Copy conversation debug data'"
                  @click="copyConversationDebug"
                >
                  <svg v-if="debugCopyState === 'copied'" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"></path></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M8 2v2m8-2v2M9 9h6m-7 4h8m-4-9a6 6 0 0 1 6 6v5a6 6 0 0 1-12 0v-5a6 6 0 0 1 6-6Zm-6 7H3m3 5H3m15-5h3m-3 5h3"></path></svg>
                </button>
              </div>
              <div class="conversation-navigation">
                <button class="new-conversation-button" type="button" @click="newConversation">New conversation</button>
                <details ref="historyMenu" class="history-menu" @toggle="handleHistoryToggle">
                  <summary title="Conversation history" aria-label="Conversation history">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5M12 7v5l3 2"></path></svg>
                  </summary>
                  <div class="history-dropdown">
                    <strong>Recent conversations</strong>
                    <p v-if="historyLoading && recentConversations.length === 0">Loading...</p>
                    <p v-else-if="recentConversations.length === 0">No conversations yet.</p>
                    <button
                      v-for="conversation in recentConversations"
                      v-else
                      :key="conversation.id"
                      type="button"
                      :class="{ active: conversation.id === activeConversationId }"
                      @click="loadConversation(conversation.id)"
                    >
                      <span>{{ conversation.title }}</span>
                      <time :datetime="conversation.updatedAt">{{ relativeTime(conversation.updatedAt) }}</time>
                    </button>
                  </div>
                </details>
              </div>
            </div>
        </div>
        <div ref="transcript" class="transcript">
          <div v-if="messages.length === 0" class="empty-chat">
            <img class="empty-chat-logo" src="/halfcloud-logo-ui.png" alt="HalfCloud">
            <h2>What should be running?</h2>
            <p>Describe the outcome. HalfCloud will inspect Docker, choose sensible defaults, and carry it out.</p>
            <div class="suggestions">
              <button @click="prompt = 'Run nginx'">Run nginx</button>
              <button @click="prompt = 'How is my server doing?'">How is my server doing?</button>
              <button @click="prompt = 'Inspect my Apps and tell me what needs attention'">Find Apps that need attention</button>
            </div>
          </div>
          <article v-for="message in messages" :key="message.id" class="message" :class="message.role">
            <span class="message-author">{{ message.role === 'user' ? 'YOU' : 'HALFCLOUD' }}</span>
            <template v-for="group in groupMessageParts(message.parts)" :key="group.key">
              <div v-if="group.kind === 'text'" class="message-text" v-html="renderMarkdown(group.part.text)"></div>
              <div v-else class="tool-event" :class="toolState(latestTool(group.parts))">
                <span class="tool-icon">{{ toolState(latestTool(group.parts)) === 'complete' ? '✓' : toolState(latestTool(group.parts)) === 'failed' ? '!' : '·' }}</span>
                <div class="tool-content">
                  <span>{{ toolLabel(latestTool(group.parts)) }}</span>
                  <ul v-if="toolGroupDetails(group.parts).length">
                    <li v-for="(detail, detailIndex) in toolGroupDetails(group.parts)" :key="detailIndex"><a v-if="detail.href" :href="detail.href" target="_blank" rel="noopener noreferrer">{{ detail.text }}</a><template v-else>{{ detail.text }}</template></li>
                  </ul>
                   <template v-for="(part, partIndex) in group.parts" :key="partIndex">
                    <div v-if="serviceCommandResult(part)" class="service-command-output">
                      <strong v-if="serviceCommandResult(part)!.running">{{ serviceCommandResult(part)!.timedOut ? 'Wait timed out' : 'Disconnected' }} — command may still be running</strong>
                      <strong v-else>Exit code: {{ serviceCommandResult(part)!.exitCode }}</strong>
                      <pre>{{ serviceCommandResult(part)!.output || '(No output)' }}</pre>
                      <p v-if="serviceCommandResult(part)!.truncated">Output truncated to 32 KiB.</p>
                    </div>
                    <GitHubWebhookSetup
                     v-if="githubWebhookSetup(part)"
                     :key="`${activeConversationId}:${message.id}:${part.toolCallId ?? partIndex}`"
                     :setup="githubWebhookSetup(part)!"
                     :scope="githubWebhookScope.signal"
                     @update="updateGitHubWebhookSetup(part, $event)"
                    />
                    <div v-if="automaticDeployOffer(part)" class="environment-request-widget automatic-deploy-offer">
                      <strong>Set up automatic deployments?</strong>
                      <p v-if="automaticDeployOffer(part)!.provider === 'github'">Deploy new changes automatically when you push to GitHub. Setup requires a few steps in GitHub; nothing turns on until you finish them.</p>
                      <p v-else>Automatic deployments currently require a GitHub repository.</p>
                      <p v-if="automaticDeployOffer(part)!.choice">{{ automaticDeployOffer(part)!.choice === 'no' ? 'Not now. You can ask to set this up later.' : automaticDeployOffer(part)!.provider === 'github' ? 'Setup requested. Follow the GitHub setup below.' : 'Setup is not available for this repository yet.' }}</p>
                      <div v-else class="repository-setup-actions">
                        <button class="button primary" type="button" :disabled="chatBusy || !settings?.llmReady" @click="chooseAutomaticDeploy(part, 'yes')">Yes</button>
                        <button class="button" type="button" :disabled="chatBusy" @click="chooseAutomaticDeploy(part, 'no')">No</button>
                      </div>
                    </div>
                   <div v-if="repositorySetup(part)" class="environment-request-widget repository-setup-widget">
                     <template v-if="repositorySetup(part)!.status === 'verified'">
                       <strong>Repository access confirmed</strong>
                       <p>HalfCloud can now clone {{ repositorySetup(part)!.repository }} using the stored deploy key.</p>
                       <button
                          v-if="!repositorySetup(part)!.form.verifying && !continuedRequestIds.has(repositorySetup(part)!.appId)"
                         class="button primary"
                         type="button"
                         :disabled="chatBusy"
                         @click="continueAfterInput(repositorySetup(part)!.appId)"
                       >Continue deployment</button>
                     </template>
                     <template v-else>
                       <strong>This repository appears to be private</strong>
                       <p>Add this read-only deploy key in GitHub under Repository Settings → Deploy keys → Add deploy key.</p>
                       <dl>
                         <div><dt>Title</dt><dd>{{ repositorySetup(part)!.title }}</dd></div>
                         <div><dt>Repository</dt><dd>{{ repositorySetup(part)!.repository }}</dd></div>
                         <div><dt>Allow write access</dt><dd>Disabled</dd></div>
                       </dl>
                       <label>Public key</label>
                       <textarea readonly rows="4" :value="repositorySetup(part)!.publicKey" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
                       <div class="repository-setup-actions">
                         <button class="button" type="button" @click="copyRepositoryPublicKey(part)">{{ repositorySetup(part)!.form.copied ? 'Copied' : 'Copy public key' }}</button>
                         <a v-if="repositorySetup(part)!.settingsUrl" class="button" :href="repositorySetup(part)!.settingsUrl" target="_blank" rel="noopener noreferrer">Open GitHub Deploy Keys</a>
                         <button class="button primary" type="button" :disabled="chatBusy || repositorySetup(part)!.form.verifying" @click="verifyRepositorySetup(part)">
                           {{ repositorySetup(part)!.form.verifying ? 'Checking…' : "I've added the key" }}
                         </button>
                       </div>
                       <p>The private key stays on this HalfCloud server and is never sent to AI.</p>
                       <p v-if="repositorySetup(part)!.form.error" class="form-error">{{ repositorySetup(part)!.form.error }}</p>
                     </template>
                   </div>
                   <div v-if="environmentRequest(part)" class="environment-request-widget">
                    <template v-if="environmentRequest(part)!.status === 'completed'">
                      <strong>{{ environmentRequest(part)!.targets.length === 1 ? environmentRequest(part)!.name : `Configured for ${environmentRequest(part)!.targets.length} variables` }}</strong>
                      <code v-for="target in environmentRequest(part)!.targets" :key="`${target.serviceId}:${target.name}`">{{ environmentTargetLabel(target) }}</code>
                      <p>Configured directly in HalfCloud. The value was not added to this conversation.</p>
                      <button
                        v-if="!continuedRequestIds.has(environmentRequest(part)!.requestId)"
                        class="button primary"
                        type="button"
                        :disabled="chatBusy"
                        @click="continueAfterInput(environmentRequest(part)!.requestId)"
                      >Continue</button>
                    </template>
                    <form v-else @submit.prevent="submitEnvironmentRequest(part)">
                      <strong>Environment variable required</strong>
                      <code v-for="target in environmentRequest(part)!.targets" :key="`${target.serviceId}:${target.name}`">{{ environmentTargetLabel(target) }}</code>
                      <p v-if="environmentRequest(part)!.description">{{ environmentRequest(part)!.description }}</p>
                      <label>Value</label>
                      <input
                        type="password"
                        autocomplete="off"
                        required
                        :value="environmentRequest(part)!.form.value"
                        @input="environmentRequest(part)!.form.value = ($event.target as HTMLInputElement).value"
                      >
                      <label class="protection-toggle">
                        <input
                          type="checkbox"
                          :checked="environmentRequest(part)!.form.protectedFromAI"
                          @change="environmentRequest(part)!.form.protectedFromAI = ($event.target as HTMLInputElement).checked"
                        >
                        <span>Protect this value from AI</span>
                      </label>
                      <p>This value is submitted directly to HalfCloud and is not included in the AI conversation.</p>
                      <p v-if="environmentRequest(part)!.form.error" class="form-error">{{ environmentRequest(part)!.form.error }}</p>
                      <button class="button primary" type="submit" :disabled="chatBusy || environmentRequest(part)!.form.saving">
                        {{ environmentRequest(part)!.form.saving ? 'Saving…' : 'Save' }}
                      </button>
                    </form>
                  </div>
                  <div v-if="basicAuthRequest(part)" class="environment-request-widget basic-auth-widget">
                    <template v-if="basicAuthRequest(part)!.status === 'completed'">
                      <strong>Password protection enabled</strong>
                      <p>Credentials were configured directly in HalfCloud and were not added to this conversation.</p>
                      <button
                        v-if="!continuedRequestIds.has(basicAuthRequest(part)!.requestId)"
                        class="button primary"
                        type="button"
                        :disabled="chatBusy"
                        @click="continueAfterInput(basicAuthRequest(part)!.requestId)"
                      >Continue</button>
                    </template>
                    <form v-else @submit.prevent="submitBasicAuthRequest(part)">
                      <strong>{{ basicAuthRequest(part)!.changing ? 'Change route credentials' : 'Protect with password' }}</strong>
                      <p>{{ basicAuthRequest(part)!.hostname }}</p>
                      <label>Username</label>
                      <input
                        :value="basicAuthRequest(part)!.form.username"
                        autocomplete="username"
                        maxlength="128"
                        pattern="[A-Za-z0-9][A-Za-z0-9._@-]*"
                        required
                        @input="basicAuthRequest(part)!.form.username = ($event.target as HTMLInputElement).value"
                      >
                      <label>Password</label>
                      <input
                        type="password"
                        autocomplete="new-password"
                        minlength="8"
                        maxlength="1024"
                        required
                        :value="basicAuthRequest(part)!.form.password"
                        @input="basicAuthRequest(part)!.form.password = ($event.target as HTMLInputElement).value"
                      >
                      <p>At least 8 characters. The password goes directly to HalfCloud, is immediately hashed, and is never sent to AI.</p>
                      <p v-if="basicAuthRequest(part)!.form.error" class="form-error">{{ basicAuthRequest(part)!.form.error }}</p>
                      <button class="button primary" type="submit" :disabled="chatBusy || basicAuthRequest(part)!.form.saving">
                        {{ basicAuthRequest(part)!.form.saving ? 'Applying…' : basicAuthRequest(part)!.changing ? 'Change credentials' : 'Enable protection' }}
                      </button>
                    </form>
                  </div>
                  <div v-if="approvalRequest(part)" class="approval-widget">
                    <strong>{{ approvalCopy(part).title }}</strong>
                    <span v-for="target in approvalCopy(part).targets" :key="target" class="approval-target">{{ target }}</span>
                    <p>{{ approvalCopy(part).detail }}</p>
                    <div>
                      <button class="confirm" type="button" :disabled="chatBusy || Boolean(respondingApprovalId)" @click="respondToApproval(part, true)">Continue</button>
                      <button type="button" :disabled="chatBusy || Boolean(respondingApprovalId)" @click="respondToApproval(part, false)">Dismiss</button>
                    </div>
                  </div>
                  </template>
                </div>
                <small>{{ toolStateLabel(latestTool(group.parts)) }}</small>
              </div>
            </template>
          </article>
          <div v-if="chatError" class="form-error chat-error" role="alert">
            <span>{{ chatError.message }}</span>
            <button v-if="agentErrorDetails" class="error-info" type="button" aria-label="Provider error details">
              i
              <span class="error-tooltip" role="tooltip"><b>Provider</b> {{ agentErrorDetails.provider }}<br><b>Model</b> {{ agentErrorDetails.model }}<br><b>Request ID</b> {{ agentErrorDetails.requestId }}<br><b>Error</b> {{ agentErrorDetails.details }}</span>
            </button>
          </div>
        </div>
        <div class="conversation-footer">
          <div class="conversation-loader" :class="{ active: chatBusy }" role="status" aria-live="polite">
            <span>{{ agentActivityLabel }}<template v-if="agentActivityLabel && activityElapsedSeconds"> · {{ activityElapsedSeconds }}s</template></span>
            <i aria-hidden="true"><b></b></i>
          </div>
          <form class="composer" @submit.prevent="submitPrompt">
            <textarea ref="composerInput" v-model="prompt" :disabled="!settings?.llmReady || chatBusy" rows="2" :placeholder="!settings?.llmReady ? 'Configure an AI provider to start…' : chatBusy ? 'HalfCloud is working…' : 'Tell HalfCloud what should be running…'" @keydown.enter.exact.prevent="submitPrompt"></textarea>
            <button v-if="chatBusy" class="send-button stop" type="button" title="Stop" @click="stop">■</button>
            <button v-else class="send-button" type="submit" :disabled="!prompt.trim() || !settings?.llmReady" title="Send">↑</button>
          </form>
        </div>
      </section>

      <section id="apps-panel" class="containers-panel" :class="{ 'mobile-panel-active': mobileTab === 'apps' }" role="tabpanel">
        <div class="section-heading compact">
          <div><p class="eyebrow">DEPLOYED SYSTEMS</p><h2>Apps <sup>{{ apps.length }}</sup></h2></div>
          <button class="refresh-button" title="Refresh" @click="refreshDashboard">↻</button>
        </div>
        <div v-if="apps.length === 0" class="empty-containers">
          <span>00</span><p>No Apps yet.</p><small>Ask HalfCloud to deploy one.</small>
        </div>
        <article v-for="app in apps" :key="app.id" class="container-card app-card" :class="{ 'multi-service': app.services.length > 1, expanded: expandedAppIds.has(app.id) }">
          <div class="app-card-summary">
            <button
              class="app-card-toggle"
              type="button"
              :aria-label="`${expandedAppIds.has(app.id) ? 'Collapse' : 'Expand'} ${app.name}`"
              :aria-expanded="expandedAppIds.has(app.id)"
              :aria-controls="`app-details-${app.id}`"
              @click="toggleApp(app.id)"
            ></button>
            <strong>{{ app.name }}</strong>
            <span class="app-card-domains">
              <template v-for="service in app.services" :key="service.serviceId">
                <a
                  v-for="domain in service.domains"
                  :key="domain.hostname"
                  :href="`https://${domain.hostname}`"
                  target="_blank"
                  rel="noopener noreferrer"
                  :class="{ protected: domain.access.type === 'basic_auth' }"
                  :aria-label="domain.access.type === 'basic_auth' ? `${domain.hostname}, password protected` : domain.hostname"
                  :title="domain.access.type === 'basic_auth' ? 'Password protected' : undefined"
                >
                  <svg v-if="domain.access.type === 'basic_auth'" aria-hidden="true" viewBox="0 0 12 12"><rect x="2.5" y="5" width="7" height="5.5" rx="1"></rect><path d="M4 5V3.5a2 2 0 0 1 4 0V5"></path></svg>
                  {{ domain.hostname }}
                </a>
              </template>
            </span>
            <svg aria-hidden="true" viewBox="0 0 12 12"><path d="m3 4.5 3 3 3-3"></path></svg>
          </div>
          <div v-show="expandedAppIds.has(app.id)" :id="`app-details-${app.id}`" class="app-card-expanded">
            <div class="container-title app-title">
            <span class="status-dot" :class="app.status === 'running' ? 'running' : 'exited'"></span>
            <div class="app-name-block">
              <div class="app-name-row">
                <input
                  v-if="editingAppId === app.id"
                  :id="`app-name-${app.id}`"
                  v-model="appNameDraft"
                  class="app-name-input"
                  maxlength="128"
                  aria-label="App name"
                  @blur="saveAppName(app)"
                  @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
                  @keydown.escape.prevent="cancelRenameApp"
                >
                <h3 v-else>{{ app.name }}</h3>
                <button v-if="editingAppId !== app.id" class="rename-button" type="button" title="Rename App" :aria-label="`Rename ${app.name}`" @click="beginRenameApp(app)">
                  <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 20h4l11-11a2.8 2.8 0 0 0-4-4L4 16v4Z"></path><path d="m13.5 6.5 4 4"></path></svg>
                </button>
              </div>
              <p><template v-if="app.fork">Preview · </template>{{ app.services.length }} service{{ app.services.length === 1 ? '' : 's' }}<template v-if="app.source"> · {{ app.source.branch || 'resolving branch' }}<template v-if="app.source.currentCommit"> @ {{ app.source.currentCommit.slice(0, 8) }}</template></template></p>
            </div>
            <span class="state-label">{{ app.status.replace('_', ' ') }}</span>
            </div>
            <div class="container-data">
            <div><span>SERVICES</span><strong>{{ app.runningServices }}/{{ app.services.length }} running</strong></div>
            <div><span>CPU</span><strong>{{ app.cpuPercent.toFixed(2) }}%</strong></div>
            <div><span>RAM</span><strong>{{ formatBytes(app.memoryUsed) }}</strong></div>
            </div>
            <p v-if="app.source" class="single-service-image">
              {{ app.deployment?.message || 'Git repository deployment' }}
              <template v-if="app.source.provider === 'github' && app.source.authentication === 'ssh-deploy-key' && app.deployment?.message === 'Update complete'">
                · <time :datetime="app.deployment.updatedAt">{{ deploymentDate(app.deployment.updatedAt) }}</time>
              </template>
              · {{ app.source.url }}
            </p>
            <p v-if="app.fork?.expiresAt" class="single-service-image">
              {{ Date.parse(app.fork.expiresAt) <= Date.now() ? 'Expired' : 'Expires' }}
              <time :datetime="app.fork.expiresAt">{{ deploymentDate(app.fork.expiresAt) }}</time>
            </p>
            <div class="app-services" :class="{ single: app.services.length === 1 }">
            <section v-for="service in app.services" :key="service.serviceId" class="service-card">
              <div v-if="app.services.length > 1" class="container-title service-title">
                <span class="status-dot" :class="service.state"></span>
                <div><h3>{{ service.name }}</h3><p>{{ service.image }}</p></div>
                <span class="state-label">{{ service.state }}</span>
              </div>
              <p v-else class="single-service-image">{{ service.image }}</p>
              <section v-if="service.domains.length" class="domains-block">
                <div class="domains-heading"><span>DOMAINS{{ app.services.length > 1 ? ` · ${service.name}` : '' }}</span></div>
                <div v-for="domain in service.domains" :key="domain.hostname" class="domain-row">
                  <span class="domain-state" :class="domain.state"></span>
                  <div class="domain-name"><strong>{{ domain.hostname }}</strong><small><b v-if="domain.primary">Primary</b><b v-if="domain.managed">HalfCloud domain</b><span class="access-state" :class="domain.access.type">{{ domain.access.type === 'basic_auth' ? 'Password protected' : 'Public' }}</span><span>{{ domain.httpsReady ? 'HTTPS ready' : domain.dnsConfigured ? 'HTTPS pending' : `Point DNS to ${domain.dnsTarget || 'this server'}` }}</span></small></div>
                  <div class="domain-actions"><a :href="`https://${domain.hostname}`" target="_blank" rel="noopener noreferrer">Open</a><button v-if="!domain.primary" :disabled="domainAction === `${service.id}:${domain.hostname}`" @click="setPrimaryDomain(service, domain)">Make primary</button></div>
                </div>
              </section>
              <div v-else class="service-endpoint private">
                <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>
                <span><small>PRIVATE IN THIS APP</small><strong>{{ privateAddresses(service).length ? privateAddresses(service).join(', ') : `${service.name}:<port>` }}</strong></span>
              </div>
              <div class="container-actions service-actions">
                <button class="environment-button" :disabled="actionId === service.id" @click="openEnvironmentDialog(service)">Environment</button>
                <button v-if="app.services.length > 1" class="logs-button" :disabled="actionId === service.id" @click="showLogs(service)">Logs</button>
                <button v-if="app.services.length > 1" :disabled="actionId === service.id" @click="runAction(service, 'restart')">Restart</button>
              </div>
            </section>
            </div>
              <div class="container-actions app-actions">
              <button v-if="app.source?.currentCommit && !app.fork" class="logs-button" :disabled="chatBusy" @click="createBranchRecipe(app)">Create branch recipe</button>
             <button v-if="app.services.length" class="logs-button" :disabled="actionId === app.id" @click="showAppLogs(app)">Logs</button>
             <details class="actions-menu">
               <summary>App actions <svg aria-hidden="true" viewBox="0 0 12 12"><path d="m3 4.5 3 3 3-3"></path></svg></summary>
               <div class="actions-menu-list">
                 <button v-if="app.services.length && app.status === 'stopped'" :disabled="actionId === app.id" @click="runAppAction(app, 'start')">Start all</button>
                 <button v-else-if="app.services.length" :disabled="actionId === app.id" @click="runAppAction(app, 'stop')">Stop all</button>
                 <button v-if="app.services.length" :disabled="actionId === app.id" @click="runAppAction(app, 'restart')">Restart all</button>
                 <button v-if="app.services.length" :disabled="actionId === app.id" @click="runAppAction(app, 'recreate')">Recreate all</button>
                <button class="danger" :disabled="actionId === app.id" @click="runAppAction(app, 'delete')">Delete App</button>
              </div>
            </details>
            </div>
          </div>
        </article>
      </section>
    </div>

    <DashboardDialog v-if="settingsOpen" id="settings" class="settings-modal" title="Settings" close-label="Close settings" @close="settingsOpen = false">
      <template #icon>
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="m9.5 4 .6-2h3.8l.6 2 2.9 1.7 2-.5 1.9 3.3-1.5 1.6v3.8l1.5 1.6-1.9 3.3-2-.5-2.9 1.7-.6 2h-3.8l-.6-2-2.9-1.7-2 .5-1.9-3.3 1.5-1.6v-3.8L2.7 8.5l1.9-3.3 2 .5Z"/></svg>
      </template>
      <template #navigation>
        <div class="settings-tabs">
          <button :aria-pressed="settingsTab === 'ai'" @click="settingsTab = 'ai'">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 4 2.4 6.6L19 13l-6.6 2.4L10 22l-2.4-6.6L1 13l6.6-2.4ZM19 2v6m-3-3h6"/></svg>AI Settings
          </button>
          <button :aria-pressed="settingsTab === 'api'" @click="settingsTab = 'api'">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 7-5 5 5 5m12-10 5 5-5 5M14 4l-4 16"/></svg>API access
          </button>
        </div>
      </template>
      <section :key="settingsTab === 'ai' ? settingsStage : 'api'" class="settings-content">
        <ForkRecipes v-if="settingsTab === 'api'" :apps="apps" :initial-source="forkSource" @deployed="refreshDashboard" />
        <template v-else-if="settingsStage === 'summary' && settings?.configured">
          <div class="provider-summary">
            <div class="provider-heading">
              <img v-if="activeProvider" :src="activeProvider.icon" alt="" @error="($event.target as HTMLImageElement).hidden = true">
              <h3>{{ activeProvider?.label ?? settings.provider }}</h3>
              <span class="connection-badge">Connected</span>
            </div>
            <dl>
              <div><dt>Model</dt><dd>{{ settings.model }}</dd></div>
              <div><dt>API key</dt><dd>••••••••••••</dd></div>
            </dl>
            <div v-if="settings.capabilities?.streaming || settings.capabilities?.tools" class="verification-list">
              <span v-if="settings.capabilities?.streaming">Streaming</span>
              <span v-if="settings.capabilities?.tools">Tool calling</span>
            </div>
          </div>
          <div class="settings-actions">
            <button class="button" type="button" @click="settingsStage = 'picker'">Change provider</button>
            <button v-if="activeProvider" class="button primary" type="button" @click="chooseProvider(activeProvider)">Change model or key</button>
          </div>
        </template>

        <template v-else-if="settingsStage === 'picker'">
          <button v-if="settings?.configured" class="settings-back" type="button" @click="settingsStage = 'summary'">← Current provider</button>
          <h3>Choose your AI provider</h3>
          <p>You can switch providers at any time.</p>
          <div class="provider-grid">
            <div v-for="provider in providers" :key="provider.id" class="provider-card">
              <button type="button" :class="{ current: settings?.provider === provider.id }" @click="chooseProvider(provider)">
                <span class="provider-icon-shell">
                  <img :src="provider.icon" alt="" @error="($event.target as HTMLImageElement).hidden = true">
                </span>
                <span class="provider-copy">
                  <strong>{{ provider.label }}</strong>
                </span>
              </button>
            </div>
          </div>
        </template>

        <template v-else>
          <button class="settings-back" type="button" @click="settingsStage = 'picker'">← All providers</button>
          <h3>{{ selectedProvider?.label }}</h3>
          <p>HalfCloud stores your key on this server and keeps it hidden from the AI operator.</p>
          <form @submit.prevent="saveSettings">
            <template v-if="selectedProvider?.requiresEndpoint">
              <label for="endpoint">Endpoint</label>
              <input id="endpoint" v-model.trim="settingsForm.endpoint" type="url" placeholder="https://resource.openai.azure.com/openai/v1/" required @input="credentialsVerified = false">
              <small class="field-help">Use the OpenAI v1-compatible Azure Foundry endpoint ending in /openai/v1/.</small>
            </template>
            <label for="api-key">API key</label>
            <input id="api-key" v-model="settingsForm.apiKey" type="password" autocomplete="new-password" :placeholder="settings?.provider === settingsForm.provider ? '•••••••••••• (leave blank to keep)' : 'Enter API key'" :required="settings?.provider !== settingsForm.provider" @input="credentialsVerified = false">
            <button class="test-connection" type="button" :disabled="testingSettings || !settingsForm.provider || (!settingsForm.apiKey && settings?.provider !== settingsForm.provider)" @click="testConnection">
              {{ testingSettings ? 'Testing…' : credentialsVerified ? '✓ Connected' : 'Test connection' }}
            </button>

            <template v-if="credentialsVerified">
              <label for="model">Model</label>
              <select id="model" v-model="settingsForm.model" :disabled="useCustomModel" required>
                <option value="" disabled>Select a model</option>
                <option v-for="model in availableModels" :key="model.id" :value="model.id">
                  {{ model.name || model.id }}{{ model.id === selectedProvider?.recommendedModel ? ' — Recommended' : '' }}
                </option>
              </select>
              <label class="custom-model-toggle"><input v-model="useCustomModel" type="checkbox"> Other / Custom model</label>
              <template v-if="useCustomModel">
                <label for="custom-model">Model ID</label>
                <input id="custom-model" v-model.trim="settingsForm.customModel" autocomplete="off" placeholder="Provider model ID" required>
              </template>
              <p class="compatibility-note">HalfCloud will verify streaming and tool calling before switching models.</p>
            </template>
            <p v-if="settingsError" class="form-error">{{ settingsError }}</p>
            <button v-if="credentialsVerified" class="button primary wide" :disabled="savingSettings || !selectedModel" type="submit">{{ savingSettings ? 'Verifying model…' : 'Verify model and save' }}</button>
          </form>
        </template>
      </section>
    </DashboardDialog>

    <div v-if="logs" class="modal-backdrop" @click.self="logs = null">
      <section class="modal logs-modal">
        <button class="modal-close" @click="logs = null">×</button>
        <p class="eyebrow">RECENT OUTPUT / {{ logs.tail }} LINES</p>
        <h2>{{ logs.name }} logs</h2>
        <div class="logs-toolbar">
          <label class="logs-search">
            <span>Search logs</span>
            <span class="logs-search-field">
              <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"></circle><path d="m16 16 4 4"></path></svg>
              <input v-model="logs.search" type="search" placeholder="Filter log lines…" autocomplete="off">
            </span>
          </label>
          <label class="logs-lines">
            <span>Lines</span>
            <select v-model.number="logs.tail" :disabled="logs.loading" @change="refreshLogs()">
              <option :value="200">200</option>
              <option :value="500">500</option>
              <option :value="1000">1,000</option>
            </select>
          </label>
          <label class="logs-reverse" title="Show the latest log lines first">
            <input v-model="logs.reverse" type="checkbox">
            <span class="switch-track" aria-hidden="true"><i></i></span>
            <span>Reverse</span>
          </label>
          <button class="logs-refresh" :class="{ loading: logs.loading }" :disabled="logs.loading" type="button" @click="refreshLogs()">
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"></path><path d="M20 5v6h-6"></path></svg>
            Refresh
          </button>
        </div>
        <div class="logs-output">
          <p v-if="logs.loading && !logs.content" class="logs-state">Loading logs…</p>
          <p v-else-if="logs.error && !logs.content" class="logs-state error">{{ logs.error }}</p>
          <template v-else>
            <p v-if="logs.error" class="logs-refresh-error" role="alert">{{ logs.error }}</p>
            <pre>{{ visibleLogs }}</pre>
          </template>
        </div>
      </section>
    </div>

    <div v-if="environmentDialog.container" class="modal-backdrop" @click.self="closeEnvironmentDialog">
      <section class="modal environment-modal">
        <button class="modal-close" @click="closeEnvironmentDialog">×</button>
        <p class="eyebrow">SERVICE CONFIGURATION</p>
        <h2>{{ environmentDialog.container.name }} environment</h2>
        <div class="protection-explanation"><strong>Protected from AI</strong><span>HalfCloud removes protected values from context just before it is sent to AI. The AI can still see variable names and whether they are configured.</span></div>

        <p v-if="environmentDialog.loading" class="environment-empty">Loading environment…</p>
        <form v-else class="environment-editor" @submit.prevent="saveEnvironmentChanges">
          <div class="environment-list">
            <div class="environment-list-heading"><span>Name</span><span>Value</span><span>Protect from AI</span><span></span></div>
            <div v-for="variable in environmentDialog.variables" :key="variable.id" class="environment-row">
              <input v-model.trim="variable.name" :disabled="environmentDialog.saving" aria-label="Variable name" autocomplete="off" placeholder="VARIABLE_NAME" pattern="[A-Za-z_][A-Za-z0-9_]*" required>
              <div class="environment-value-field">
                <input v-model="variable.value" :disabled="environmentDialog.saving" :type="revealedEnvironmentValues.has(variable.id) ? 'text' : 'password'" :aria-label="`${variable.name || 'New variable'} value`" autocomplete="new-password">
                <button type="button" :disabled="environmentDialog.saving" @click="toggleEnvironmentValue(variable.id)">{{ revealedEnvironmentValues.has(variable.id) ? 'Hide' : 'Show' }}</button>
              </div>
              <label class="environment-protection" :title="variable.protectedFromAI ? 'This value is omitted from AI data' : 'This value is visible to AI'">
                <input v-model="variable.protectedFromAI" :disabled="environmentDialog.saving" type="checkbox">
                <span v-if="variable.protectedFromAI">Protected</span>
              </label>
              <button class="environment-delete danger" type="button" :disabled="environmentDialog.saving" @click="deleteEnvironmentVariable(variable)">Delete</button>
            </div>
            <p v-if="!environmentDialog.variables.length" class="environment-empty">No environment variables configured.</p>
          </div>
          <p v-if="environmentDialog.error" class="form-error">{{ environmentDialog.error }}</p>
          <div class="environment-controls">
            <button class="environment-add-button" type="button" :disabled="environmentDialog.saving" @click="addEnvironmentVariable">+ Add new</button>
            <div v-if="environmentDialog.variables.length || environmentChanges" class="environment-save-bar">
              <span>{{ environmentChanges ? 'Unsaved environment changes' : 'Environment is up to date' }}</span>
              <button class="button primary" :class="{ loading: environmentDialog.saving }" type="submit" :disabled="!environmentChanges || environmentDialog.saving">{{ environmentDialog.saving ? 'Applying…' : 'Save changes' }}</button>
            </div>
          </div>
        </form>
      </section>
    </div>
  </main>
</template>
