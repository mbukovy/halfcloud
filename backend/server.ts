import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { AuthService } from './auth.js';
import { SettingsStore } from './config.js';
import { DockerService } from './docker.js';
import { AppBusyError, ApplicationService } from './applications.js';
import { createChatStream } from './agent.js';
import { ChatConflictError, ChatRuns } from './chat-runs.js';
import { GitRepositoryError } from './repositories.js';
import { GitHubWebhookError } from './github-webhooks.js';
import { githubWebhookReceiver } from './github-webhook-routes.js';
import { deployBranch, forkManagement } from './fork-routes.js';
import { ForkError } from './fork-recipes.js';
import { getServerStats } from './metrics.js';
import { maintenance, updateMode } from './maintenance.js';
import { credentialsSchema, llmProviderSchema } from './llm/types.js';
import { listModels, providerMetadata, testModel } from './llm/index.js';
import type { LlmCredentials } from './llm/types.js';
import { ConversationStore, conversationMessagesSchema } from './conversations.js';

const app = express();
const port = Number(process.env.PORT ?? 9000);
const auth = await AuthService.create();
const settings = new SettingsStore();
const conversations = new ConversationStore();
const chatRuns = new ChatRuns(conversations);
const docker = new ApplicationService(new DockerService());
await docker.assertRootless();
const expirePreviews = () => docker.expireForks().catch((error) => console.error('Could not check preview expiration:', error));
await expirePreviews();
await docker.recoverUpdates();
await docker.syncRoutes();
function schedulePreviewExpiration() {
  setTimeout(async () => {
    await expirePreviews();
    schedulePreviewExpiration();
  }, 60_000).unref();
}
schedulePreviewExpiration();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

async function resolveLlmCredentials(value: unknown): Promise<LlmCredentials> {
  const input = z.object({ provider: llmProviderSchema, apiKey: z.string().optional(), endpoint: z.string().optional() }).parse(value);
  const active = await settings.get();
  const apiKey = input.apiKey || (active?.provider === input.provider ? active.apiKey : undefined);
  const endpoint = input.endpoint || (active?.provider === input.provider ? active.endpoint : undefined);
  return credentialsSchema.parse({ provider: input.provider, apiKey, endpoint });
}

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use('/api/webhooks/github', githubWebhookReceiver(() => docker.githubWebhooks));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api', (request, response, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return next();
  const origin = request.get('origin');
  const expectedOrigin = `${request.protocol}://${request.get('host')}`;
  if (request.get('sec-fetch-site') === 'cross-site' || (origin && origin !== expectedOrigin)) {
    response.status(403).json({ error: 'Cross-origin request blocked' });
    return;
  }
  if (!request.is('application/json')) {
    response.status(415).json({ error: 'JSON request required' });
    return;
  }
  next();
});

app.get('/api/health', async (_request, response) => {
  try {
    await docker.ping();
    response.json({ status: 'healthy' });
  } catch {
    response.status(503).json({ status: 'unhealthy' });
  }
});

app.get('/api/auth/session', (request, response) => response.json({ authenticated: auth.isAuthenticated(request) }));
app.post('/api/auth/login', (request, response) => {
  const key = request.ip ?? 'unknown';
  const now = Date.now();
  const attempt = loginAttempts.get(key);
  if (attempt && attempt.resetAt > now && attempt.count >= 8) {
    response.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    return;
  }
  if (!auth.verifyAccessCode(request.body?.accessCode)) {
    loginAttempts.set(key, attempt && attempt.resetAt > now ? { ...attempt, count: attempt.count + 1 } : { count: 1, resetAt: now + 15 * 60_000 });
    response.status(401).json({ error: 'Invalid access code' });
    return;
  }
  loginAttempts.delete(key);
  auth.setSession(response);
  response.json({ authenticated: true });
});
app.post('/api/auth/logout', auth.middleware, (_request, response) => {
  auth.clearSession(response);
  response.status(204).end();
});

app.post('/api/deploy', deployBranch(docker));
app.use('/api', (request, response, next) => {
  if (request.path === '/health' || request.path.startsWith('/auth/')) return next();
  auth.middleware(request, response, next);
});

app.use('/api/fork-recipes', forkManagement(docker));
app.get('/api/settings', async (_request, response) => response.json(await settings.publicValue()));
app.get('/api/settings/instance', async (_request, response) => response.json(await settings.getInstance()));
app.put('/api/settings/instance', async (request, response) => response.json(await settings.saveInstance(request.body)));
app.get('/api/settings/llm', async (_request, response) => response.json({ ...(await settings.publicValue()), providers: providerMetadata }));
app.get('/api/settings/llm/models', async (_request, response) => {
  const active = await settings.get();
  if (!active) return response.status(409).json({ error: 'Configure an AI provider first' });
  response.json({ models: await listModels(active) });
});
app.post('/api/settings/llm/test', async (request, response) => {
  const credentials = await resolveLlmCredentials(request.body);
  const models = await listModels(credentials);
  if (!request.body?.model) {
    response.json({ success: true, models });
    return;
  }
  const model = z.string().min(1).parse(request.body.model);
  const capabilities = await testModel(credentials, model);
  response.json({ success: true, models, capabilities });
});
app.put('/api/settings/llm', async (request, response) => {
  const credentials = await resolveLlmCredentials(request.body);
  const model = z.string().min(1).parse(request.body.model);
  const capabilities = await testModel(credentials, model);
  response.json(await settings.save({ ...credentials, model, capabilities, verifiedAt: new Date().toISOString() }));
});
app.get('/api/server/stats', async (_request, response) => response.json({ ...(await getServerStats()), docker: await docker.getRuntimeInfo() }));
app.get('/api/server/maintenance', async (_request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json(await maintenance.getStatus());
});
app.put('/api/server/maintenance', async (request, response) => {
  const policy = z.union([
    z.object({ mode: updateMode }).strict(),
    z.object({ enabled: z.boolean() }).strict(),
  ]).parse(request.body);
  response.json('mode' in policy ? await maintenance.setUpdateMode(policy.mode) : await maintenance.setPolicy(policy.enabled));
});
app.get('/api/apps', async (_request, response) => response.json(await docker.listApps()));
app.get('/api/apps/:appId', async (request, response) => response.json(await docker.getApp(request.params.appId)));
app.patch('/api/apps/:appId', async (request, response) => response.json(await docker.renameApp(request.params.appId, z.string().min(1).max(128).parse(request.body?.name))));
app.get('/api/apps/:appId/logs', async (request, response) => response.json(await docker.getAppLogs(request.params.appId, Number(request.query.tail ?? 200))));
app.post('/api/apps/:appId/:action', async (request, response) => {
  const action = z.enum(['start', 'stop', 'restart', 'recreate', 'update', 'delete']).parse(request.params.action);
  if (action === 'delete') {
    if (request.body?.confirmed !== true) return response.status(400).json({ error: 'Deletion requires confirmation' });
    response.json(await docker.deleteApp(request.params.appId, request.body?.deleteData === true));
    return;
  }
  const methods = { start: docker.startApp.bind(docker), stop: docker.stopApp.bind(docker), restart: docker.restartApp.bind(docker), recreate: docker.recreateApp.bind(docker), update: docker.updateGitApp.bind(docker) };
  response.json(await methods[action](request.params.appId));
});
app.post('/api/apps/:appId/repository/verify', async (request, response) => {
  response.json(await docker.verifyRepositoryDeployKey(request.params.appId));
});
app.post('/api/apps/:appId/github-webhook/setup', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json(await docker.requestGitHubWebhookSetup(request.params.appId));
});
app.get('/api/apps/:appId/github-webhook', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json(await docker.getGitHubWebhookSetup(request.params.appId));
});
const webhookIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
app.post('/api/apps/:appId/github-webhook/secret', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  const { hookId } = z.object({ hookId: webhookIdSchema }).strict().parse(request.body);
  response.json(await docker.githubWebhooks.getSecret(request.params.appId, hookId));
});
app.put('/api/apps/:appId/github-webhook', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  const { hookId, enabled } = z.object({ hookId: webhookIdSchema, enabled: z.boolean() }).strict().parse(request.body);
  response.json(await docker.githubWebhooks.setEnabled(request.params.appId, hookId, enabled));
});
app.post('/api/apps/:appId/github-webhook/rotate', async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  const { hookId } = z.object({ hookId: webhookIdSchema }).strict().parse(request.body);
  response.json(await docker.githubWebhooks.rotateSecret(request.params.appId, hookId));
});
app.get('/api/containers', async (_request, response) => response.json(await docker.listContainers()));
app.get('/api/containers/:id/environment', async (request, response) => {
  response.json({ variables: await docker.listEnvironment(request.params.id) });
});
app.get('/api/containers/:id/logs', async (request, response) => {
  response.json(await docker.getContainerLogs(request.params.id, Number(request.query.tail ?? 200)));
});
app.post('/api/containers/:id/:action', async (request, response) => {
  const action = z.enum(['start', 'stop', 'restart', 'delete']).parse(request.params.action);
  const id = request.params.id;
  if (action === 'delete') {
    if (request.body?.confirmed !== true) {
      response.status(400).json({ error: 'Deletion requires confirmation' });
      return;
    }
    response.json(await docker.deleteContainer(id));
    return;
  }
  const methods = { start: docker.startContainer.bind(docker), stop: docker.stopContainer.bind(docker), restart: docker.restartContainer.bind(docker) };
  response.json(await methods[action](id));
});
app.put('/api/containers/:id/environment/:key', async (request, response) => {
  response.json(await docker.saveEnvironmentVariable(request.params.id, {
    variableId: request.params.key === 'new' ? undefined : request.params.key,
    name: z.string().parse(request.body?.name),
    value: z.string().parse(request.body?.value),
    protectedFromAI: z.boolean().optional().parse(request.body?.protectedFromAI),
  }));
});
app.put('/api/containers/:id/environment', async (request, response) => {
  const variables = z.array(z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    value: z.string(),
    protectedFromAI: z.boolean(),
  })).max(500).parse(request.body?.variables);
  response.json(await docker.saveEnvironmentVariables(request.params.id, variables));
});
app.delete('/api/containers/:id/environment/:variableId', async (request, response) => {
  response.json(await docker.deleteEnvironmentVariable(request.params.id, request.params.variableId));
});
app.put('/api/containers/:id/environment-requests/:requestId', async (request, response) => {
  response.json(await docker.completeEnvironmentRequest(
    request.params.id,
    request.params.requestId,
    z.string().min(1).max(65536).parse(request.body?.value),
    z.boolean().optional().parse(request.body?.protectedFromAI) ?? true,
  ));
});
app.get('/api/containers/:id/domains', async (request, response) => {
  response.json(await docker.listDomains(request.params.id));
});
app.post('/api/containers/:id/domains', async (request, response) => {
  response.json(await docker.addDomain(request.params.id, z.string().parse(request.body?.hostname)));
});
app.put('/api/containers/:id/domains/:hostname/primary', async (request, response) => {
  response.json(await docker.setPrimaryDomain(request.params.id, request.params.hostname));
});
app.delete('/api/containers/:id/domains/:hostname', async (request, response) => {
  response.json(await docker.removeDomain(request.params.id, request.params.hostname, request.body?.allowManaged === true));
});
app.get('/api/redirects', async (_request, response) => {
  response.json(await docker.listRedirects());
});
app.post('/api/redirects', async (request, response) => {
  response.json(await docker.addRedirect(
    z.string().parse(request.body?.hostname),
    z.string().parse(request.body?.targetHostname),
  ));
});
app.delete('/api/redirects/:hostname', async (request, response) => {
  response.json(await docker.removeRedirect(request.params.hostname));
});
app.put('/api/routes/:routeId/basic-auth-requests/:requestId', async (request, response) => {
  response.json(await docker.completeBasicAuthRequest(
    request.params.routeId,
    request.params.requestId,
    z.string().min(1).max(128).parse(request.body?.username),
    z.string().min(8).max(1024).parse(request.body?.password),
  ));
});

app.get('/api/conversations', (request, response) => {
  const limit = z.coerce.number().int().min(1).max(50).default(10).parse(request.query.limit);
  response.json(conversations.list(limit));
});
app.get('/api/conversations/:conversationId', (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  const conversation = chatRuns.get(z.string().min(1).max(128).parse(request.params.conversationId));
  if (!conversation) {
    response.status(404).json({ error: 'Conversation not found' });
    return;
  }
  response.json(conversation);
});
app.put('/api/conversations/:conversationId', (request, response) => {
  const id = z.string().regex(/^conversation_[a-f0-9-]{36}$/).parse(request.params.conversationId);
  response.json(chatRuns.save(id, conversationMessagesSchema.parse(request.body?.messages), z.number().int().min(-1).parse(request.body?.revision)));
});

app.post('/api/chat', async (request, response) => {
  const requestId = z.uuid().parse(request.body?.requestId);
  const conversationId = z.string().regex(/^conversation_[a-f0-9-]{36}$/).parse(request.body?.conversationId);
  const revision = z.number().int().min(-1).parse(request.body?.revision);
  response.setHeader('x-request-id', requestId);
  const aiSettings = await settings.get();
  if (!aiSettings) {
    response.status(409).json({ error: 'Configure an AI provider before using chat' });
    return;
  }
  const messages = conversationMessagesSchema.parse(request.body?.messages);
  console.log(`[chat:${requestId}] Starting LLM request (provider=${aiSettings.provider}, model=${aiSettings.model}, messages=${messages.length})`);
  response.status(202).json(chatRuns.start(conversationId, requestId, messages, revision,
    (history, signal, id) => createChatStream(aiSettings, docker, history, signal, id)));
});
app.post('/api/conversations/:conversationId/stop', (request, response) => {
  const id = z.string().min(1).max(128).parse(request.params.conversationId);
  const conversation = chatRuns.stop(id, z.uuid().parse(request.body?.requestId));
  if (!conversation) {
    response.status(404).json({ error: 'Conversation not found' });
    return;
  }
  response.json(conversation);
});

const publicPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
app.use(express.static(publicPath, { index: false, maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0 }));
app.get('*splat', (_request, response) => response.sendFile(path.join(publicPath, 'index.html')));

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  const message = error instanceof ZodError ? error.issues[0]?.message ?? 'Invalid request' : error instanceof Error ? error.message : 'Unexpected error';
  console.error(error instanceof Error ? error.message : error);
  const status = error instanceof ZodError ? 400
    : error instanceof AppBusyError || error instanceof ChatConflictError ? 409
    : error instanceof GitHubWebhookError || error instanceof ForkError ? error.status
    : error instanceof GitRepositoryError
      ? error.code === 'invalid_url' ? 400 : error.code === 'not_found' ? 404 : error.code === 'authentication_required' ? 409 : 502
      : 500;
  if (!response.headersSent) response.status(status).json({ error: message });
});

if (process.env.HALFCLOUD_HOSTNAME) await docker.githubWebhooks.start();
app.listen(port, '127.0.0.1', () => console.log(`HalfCloud listening on 127.0.0.1:${port}`));
