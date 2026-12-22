import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AppStore, type AppRecord } from './apps.js';
import { CaddyService } from './caddy.js';
import { DockerService, type ContainerRecoveryIssue, type ContainerRecoveryPlan, type ContainerReplacement, type CreateContainerInput, type DeploymentProgress, type ManagedVolumeFilter, type SearchContainerImagesInput, type ServiceCommandNetworkMode } from './docker.js';
import { DomainStore, normalizeHostname, type ServiceDomain } from './domains.js';
import { EnvironmentStore, assertEnvironmentVariableName, environmentRequestTargets, serializeEnvironmentForAgent, type EnvironmentTarget, type EnvironmentVariable } from './environment.js';
import { RouteAccessRequestStore, assertBasicAuthPassword, assertBasicAuthUsername, hashBasicAuthPassword } from './route-access.js';
import { RedirectStore } from './redirects.js';
import { deploymentCommandSchema, GitRepositoryError, RepositoryService, normalizeRepositoryUrl, validateBranch, type RepositoryUpdateRun, type ServiceUpdateRecipe } from './repositories.js';
import { GitHubWebhookService, GitHubWebhookError, type GitHubWebhookTarget } from './github-webhooks.js';
import { ForkError, ForkRecipeStore, checkForkServices, defaultForkTtlHours, forkEnvironments, forkExpiration, forkName, forkStorage, previewSetupStepSchema, type PreviewSetupStep, type ForkInput, type ForkRecipe, type ForkService } from './fork-recipes.js';
import { configureForkEnvironments, isPostgresImage, type ForkEnvironmentSource } from './fork-environment.js';
import { PreviewInitializationError, PreviewReadinessError, previewFailureReason, readinessConnectionFailure, type PreviewDeployment, type PreviewProgress, type PreviewReadiness } from './preview-diagnostics.js';

export class AppBusyError extends Error {
  readonly code = 'app_busy';
}

class HostnameConflictError extends Error {}

export class ApplicationService {
  private readonly repositoryOperations = new Set<string>();
  private readonly updatingApps = new Set<string>();
  private readonly environmentOperations = new Map<string, Promise<void>>();
  private webhookService?: GitHubWebhookService;
  private recipeStore?: ForkRecipeStore;
  private readonly deployingForks = new Set<string>();
  private readonly previewHostnames = new Set<string>();
  private readonly deploymentRoutes = new Map<string, Map<string, string>>();
  private routeOperation: Promise<void> = Promise.resolve();

  constructor(
    private readonly docker: DockerService,
    private readonly caddy = new CaddyService(),
    private readonly domains = new DomainStore(),
    private readonly environment = new EnvironmentStore(),
    private readonly accessRequests = new RouteAccessRequestStore(),
    private readonly hashPassword: (password: string) => Promise<string> = hashBasicAuthPassword,
    private readonly apps = new AppStore(),
    private readonly repositories = new RepositoryService(apps),
    private readonly redirects = new RedirectStore(),
  ) {}

  get forkRecipes() { return this.recipeStore ??= new ForkRecipeStore(this.apps.dataDir); }

  get githubWebhooks() {
    return this.webhookService ??= new GitHubWebhookService({
      target: (appId) => this.githubWebhookTarget(appId),
      update: (appId) => this.updateGitApp(appId),
      busy: (appId) => this.repositoryOperations.has(appId) || this.updatingApps.has(appId),
    }, this.apps.dataDir);
  }

  private async githubWebhookTarget(appIdOrName: string): Promise<GitHubWebhookTarget> {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      if (!app.source?.branch) throw new GitHubWebhookError(409, 'A GitHub App with a configured branch is required');
      const location = normalizeRepositoryUrl(app.source.url);
      if (location.provider !== 'github') throw new GitHubWebhookError(409, 'This App is not backed by GitHub');
      const recipes = await this.repositories.getServiceUpdates(app.id);
      const services = (await this.docker.listContainers(false)).filter((service) => service.appId === app.id);
      const prefix = `halfcloud/app-${app.id.slice(4).replaceAll('-', '')}:`;
      const ready = Boolean(app.source.currentCommit) && recipes.length > 0
        && recipes.every((recipe) => recipe.commit === app.source!.currentCommit && services.some((service) => service.serviceId === recipe.serviceId && service.image === recipe.image))
        && services.every((service) => !service.image.startsWith(prefix) || recipes.some((recipe) => recipe.serviceId === service.serviceId));
      return { appId: app.id, appName: app.name, repository: `${location.owner}/${location.repository}`.toLowerCase(), branch: app.source.branch, ready };
    });
  }

  requestGitHubWebhookSetup(appIdOrName: string) { return this.githubWebhooks.requestSetup(appIdOrName); }

  async getGitHubWebhookSetup(appIdOrName: string) {
    const app = await this.apps.get(appIdOrName);
    const setup = await this.githubWebhooks.getSetup(app.id);
    if (!setup) throw new GitHubWebhookError(404, 'GitHub webhook setup not found');
    return setup;
  }

  ping() { return this.docker.ping(); }
  searchContainerImages(input: SearchContainerImagesInput) { return this.docker.searchContainerImages(input); }
  getRuntimeInfo() { return this.docker.getRuntimeInfo(); }
  assertRootless() { return this.docker.assertRootless(); }
  ensureAppNetwork(appId: string) { return this.docker.ensureAppNetwork(appId); }
  async listContainers(includeStats = true) {
    const containers = await this.docker.listContainers(includeStats);
    return Promise.all(containers.map(async (container) => {
      const stored = await this.domains.get(container.serviceId ?? container.name, container.hostname);
      const domainStates = await this.domains.withReadiness(stored);
      const primary = domainStates.find((domain) => domain.primary);
      return { ...container, domains: domainStates, hostname: primary?.hostname };
    }));
  }

  async listApps(includeStats = true) {
    const [apps, services] = await Promise.all([this.apps.list(), this.listContainers(includeStats)]);
    return apps.map((app) => {
      const appServices = services.filter((service) => service.appId === app.id);
      const running = appServices.filter((service) => service.state === 'running').length;
      const failed = appServices.some((service) => ['dead', 'restarting'].includes(service.state));
      const status = !appServices.length
        ? app.deployment?.status === 'in_progress' ? 'deploying' : 'failed'
        : running === appServices.length ? 'running' : running === 0 ? 'stopped' : failed ? 'degraded' : 'partially_running';
      return {
        ...app,
        status,
        services: appServices,
        cpuPercent: Number(appServices.reduce((total, service) => total + service.cpuPercent, 0).toFixed(2)),
        memoryUsed: appServices.reduce((total, service) => total + service.memoryUsed, 0),
        runningServices: running,
      };
    });
  }

  async getApp(idOrName: string, includeStats = true) {
    const app = await this.apps.get(idOrName);
    return (await this.listApps(includeStats)).find((candidate) => candidate.id === app.id)!;
  }

  async createApp(input: { name: string; services: Array<Omit<CreateContainerInput, 'appId' | 'serviceId' | 'serviceName' | 'publicName' | 'name' | 'start'> & { name: string }> }, onProgress?: (progress: DeploymentProgress) => void) {
    if (!input.services.length) throw new Error('An App requires at least one Service');
    const names = input.services.map((service) => this.serviceName(service.name));
    if (new Set(names).size !== names.length) throw new Error('Service names must be unique within an App');
    const app = await this.apps.create(input.name);
    const created: string[] = [];
    try {
      for (const [index, service] of input.services.entries()) {
        const result = await this.createServiceRecord(app.id, { ...service, name: names[index]! }, onProgress);
        created.push(result.id);
      }
      onProgress?.({ phase: 'activity', label: `Verifying ${app.name}` });
      return this.getApp(app.id);
    } catch (error) {
      for (const id of created.reverse()) await this.docker.deleteContainer(id).catch(() => undefined);
      await this.docker.deleteAppNetwork(app.id).catch(() => undefined);
      await this.apps.deleteApp(app.id).catch(() => undefined);
      await this.syncRoutes().catch(() => undefined);
      throw error;
    }
  }

  async createGitApp(input: { name: string; repositoryUrl: string; branch?: string }, onProgress?: (progress: DeploymentProgress) => void) {
    const location = normalizeRepositoryUrl(input.repositoryUrl);
    const branch = validateBranch(input.branch);
    const now = new Date().toISOString();
    const app = await this.apps.create(input.name, {
      source: { type: 'git', url: location.originalUrl, ...(branch ? { branch } : {}) },
      deployment: { status: 'in_progress', stage: 'cloning', message: 'Cloning repository', buildAttempts: 0, updatedAt: now },
    });
    return this.withRepositoryOperation(app.id, (record) => this.cloneInitialRepository(record, location, onProgress));
  }

  async retryGitAppClone(appIdOrName: string, requestedBranch?: string, onProgress?: (progress: DeploymentProgress) => void) {
    const branch = validateBranch(requestedBranch);
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      const source = app.source!;
      if (app.fork || source.resolvedCommit || source.currentCommit
        || (app.deployment?.status !== 'failed' && app.deployment?.stage !== 'awaiting_deploy_key')
        || await this.repositories.hasCheckout(app.id)
        || (await this.docker.listContainers(false)).some((service) => service.appId === app.id)) {
        throw new Error('Only an App that has not cloned its repository or created any Services can retry its initial clone');
      }
      const updated = await this.apps.update(app.id, { source: { ...source, branch } });
      if (source.authentication === 'ssh-deploy-key') {
        const repositorySetup = await this.repositories.getPrivateAccessSetup(app.id);
        if (repositorySetup.status === 'pending') {
          await this.repositories.setStage(app.id, 'awaiting_deploy_key', 'Waiting for the GitHub deploy key');
          return { appId: app.id, appName: app.name, source: updated.source, repositorySetup };
        }
        return this.cloneAndInspectPrivateRepository(app.id, onProgress);
      }
      return this.cloneInitialRepository(updated, normalizeRepositoryUrl(source.url), onProgress);
    });
  }

  private async cloneInitialRepository(app: AppRecord, location: ReturnType<typeof normalizeRepositoryUrl>, onProgress?: (progress: DeploymentProgress) => void) {
    const preparePrivateAccess = async () => {
      const repositorySetup = await this.repositories.preparePrivateAccess(app.id, location.originalUrl);
      return { appId: app.id, appName: app.name, source: (await this.apps.get(app.id)).source, repositorySetup };
    };
    let result;
    try {
      if (location.requiresSsh) return await preparePrivateAccess();
      onProgress?.({ phase: 'activity', label: 'Cloning repository' });
      try {
        result = await this.repositories.clone(app.id, location.originalUrl, app.source?.branch);
      } catch (error) {
        if (location.provider === 'github' && error instanceof GitRepositoryError && (error.code === 'not_found' || error.code === 'not_public')) {
          return await preparePrivateAccess();
        }
        throw error;
      }
    } catch (error) {
      await this.repositories.fail(app.id, 'cloning', error).catch(() => undefined);
      throw error;
    }
    return { ...result, inspection: await this.inspectClonedRepository(app.id, onProgress) };
  }

  getRepositoryDeployKey(appIdOrName: string) { return this.repositories.getPrivateAccessSetup(appIdOrName); }
  verifyRepositoryDeployKey(appIdOrName: string) { return this.repositories.verifyPrivateAccess(appIdOrName); }

  async resumePrivateGitApp(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      if (app.source?.authentication !== 'ssh-deploy-key') throw new Error('This App is not waiting for private repository access');
      return this.cloneAndInspectPrivateRepository(app.id, onProgress);
    });
  }

  private async cloneAndInspectPrivateRepository(appId: string, onProgress?: (progress: DeploymentProgress) => void) {
    onProgress?.({ phase: 'activity', label: 'Cloning private repository' });
    const result = await this.repositories.clonePrivate(appId);
    return { ...result, inspection: await this.inspectClonedRepository(appId, onProgress) };
  }

  private async inspectClonedRepository(appId: string, onProgress?: (progress: DeploymentProgress) => void) {
    onProgress?.({ phase: 'activity', label: 'Inspecting repository' });
    try {
      return await this.repositories.inspect(appId);
    } catch (error) {
      await this.repositories.fail(appId, 'inspecting', error).catch(() => undefined);
      throw error;
    }
  }

  async inspectRepository(appIdOrName: string) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      try {
        return await this.repositories.inspect(app.id);
      } catch (error) {
        await this.repositories.fail(app.id, 'inspecting', error).catch(() => undefined);
        throw error;
      }
    });
  }
  async refreshGitRepository(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      onProgress?.({ phase: 'activity', label: 'Fetching latest Git changes' });
      return this.repositories.refresh(app.id);
    });
  }

  async resetGitRepository(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      onProgress?.({ phase: 'activity', label: 'Resetting local repository changes' });
      return this.repositories.reset(app.id);
    });
  }

  async clearStaleGitLocks(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      onProgress?.({ phase: 'activity', label: 'Checking for stale Git locks' });
      return this.repositories.clearStaleLocks(app.id);
    });
  }

  async deployRepositoryImage(appIdOrName: string, serviceIdOrName: string, image: string, healthPath?: string) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      if (healthPath !== undefined && (!/^\/[^\x00-\x1f\x7f]*$/.test(healthPath) || healthPath.length > 500)) throw new Error('Invalid readiness path');
      const build = await this.repositories.getBuild(app.id, image);
      if (!build || build.commit !== app.source?.resolvedCommit) throw new Error('Use a successfully built image for this App and commit');
      const service = await this.service(app.id, serviceIdOrName);
      const saved = (await this.repositories.getServiceUpdates(app.id)).find((recipe) => recipe.serviceId === service.serviceId);
      let replacement: ContainerReplacement | undefined;
      try {
        await this.repositories.setStage(app.id, 'deploying', `Updating ${service.name}`);
        replacement = await this.docker.beginContainerImageReplacement(service.id, image);
        await this.syncRoutes();
        if (replacement.state === 'running') await this.waitForService(app.id, service.serviceId!, build.imageId, service.ports.some((port) => port.protocol === 'tcp') ? healthPath ?? saved?.healthPath ?? '/' : null);
      } catch (error) {
        if (replacement) await replacement.rollback();
        await this.repositories.fail(app.id, 'deploying', error);
        await this.syncRoutes().catch(() => undefined);
        throw error;
      }
      await replacement.commit();
      if (app.source.currentCommit === build.commit && replacement.state === 'running') {
        const updates = await this.repositories.getServiceUpdates(app.id);
        await this.repositories.saveServiceUpdates(app.id, [
          ...updates.filter((recipe) => recipe.serviceId !== service.serviceId),
          { ...build, serviceId: service.serviceId!, healthPath: service.ports.some((port) => port.protocol === 'tcp') ? healthPath ?? saved?.healthPath ?? '/' : null, ...(saved?.preDeployCommand ? { preDeployCommand: saved.preDeployCommand } : {}), ...(saved?.deploymentStrategy ? { deploymentStrategy: saved.deploymentStrategy } : {}) },
        ]);
      }
      return { appId: app.id, serviceId: service.serviceId, image, containerId: replacement.containerId, state: replacement.state };
    });
  }

  async branchRecipePlan(appId: string) {
    const app = await this.getApp(appId, false);
    if (!app.source?.currentCommit || app.fork) throw new ForkError('Choose a verified source Git App');
    const updates = await this.repositories.getServiceUpdates(app.id);
    const initial = this.forkRecipes.initialSteps(app.id);
    return {
      appId: app.id, name: app.name,
      existingRecipes: this.forkRecipes.list().filter((recipe) => recipe.sourceAppId === app.id).map(({ id, name, hasToken }) => ({ id, name, hasToken })),
      services: app.services.map((service) => {
        const update = updates.find((entry) => entry.serviceId === service.serviceId);
        return {
          id: service.serviceId, name: service.name, state: service.state, gitBuild: Boolean(update),
          savedPreDeploy: Boolean(update?.preDeployCommand), recordedFirstDeploySteps: initial.filter((step) => step.serviceId === service.serviceId).length,
        };
      }),
    };
  }

  async saveBranchRecipe(appId: string, options: { recipeId?: string; extraSetup: PreviewSetupStep[] }) {
    const plan = await this.branchRecipePlan(appId);
    if (options.recipeId && !plan.existingRecipes.some(({ id }) => id === options.recipeId)) {
      return { saved: false as const, reason: 'replacement_not_available' as const, existingRecipes: plan.existingRecipes };
    }
    const previous = options.recipeId ? this.forkRecipes.get(options.recipeId) : undefined;
    if (previous && previous.sourceAppId !== plan.appId) throw new ForkError('Choose a recipe belonging to this source App');
    const recipe = await this.saveForkRecipe({
      sourceAppId: plan.appId, name: previous?.name ?? `${plan.name.slice(0, 52)} previews`,
      ttlHours: previous?.ttlHours, inheritEnvironment: true,
      services: plan.services.map(({ id }) => ({ serviceId: id, environment: {} })),
    }, options);
    return { ...recipe, saved: true as const };
  }

  async saveForkRecipe(input: ForkInput, fromDeployment?: { recipeId?: string; extraSetup: PreviewSetupStep[] }) {
    return this.withRepositoryOperation(input.sourceAppId, async (app) => {
      if (app.id !== input.sourceAppId || app.fork || !app.source?.currentCommit) throw new ForkError('Choose a verified source Git App');
      const updates = await this.repositories.getServiceUpdates(app.id);
      const containers = await this.docker.listContainers(false);
      const services: ForkService[] = [];
      for (const selected of input.services) {
        const source = containers.find((item) => item.appId === app.id && item.serviceId === selected.serviceId);
        if (!source || source.state !== 'running') throw new ForkError('Choose running Services from the source App');
        const config = await this.docker.getContainerCopyConfiguration(source.id, true);
        const { imageId } = await this.docker.inspectContainer(source.id);
        const update = updates.find((entry) => entry.serviceId === source.serviceId);
        if ((update || config.image.startsWith('halfcloud/app-')) && (!update || update.commit !== app.source.currentCommit || update.image !== config.image || update.imageId !== imageId)) {
          throw new ForkError(`Verify the deployment of ${source.name} before saving this recipe`);
        }
        services.push({ ...selected, name: source.name, imageId, update, volumes: config.volumes, sharedVolumes: config.sharedVolumes,
          targets: source.ports.map((port) => `${port.container}/${port.protocol}`) });
      }
      if (!services.some((s) => s.update)) throw new ForkError('Select at least one verified Git Service');
      if (input.seed && !services.some((s) => s.serviceId === input.seed!.serviceId)) throw new ForkError('Run the seed command from a selected Service');
      const publicServices = services.filter((s) => s.targets.some((port) => port.endsWith('/tcp')));
      forkEnvironments(services, new Map(publicServices.map((s) => [s.name, 'https://preview'])));
      // Preserve the verified order for migrations, independently of checkbox order.
      const order = updates.map((entry) => entry.serviceId);
      services.sort((a, b) => order.indexOf(a.serviceId) - order.indexOf(b.serviceId));
      const recordedSetup = fromDeployment && this.forkRecipes.initialSteps(app.id)
        .filter((step) => services.some((service) => service.serviceId === step.serviceId));
      const setup = fromDeployment?.extraSetup.map((step) => previewSetupStepSchema.parse(step));
      if ([...recordedSetup ?? [], ...setup ?? []].some((step) => {
        const runner = services.find((service) => service.serviceId === step.serviceId);
        return !runner || (runner.update && step.network === 'service' && step.phase === 'before-start');
      })) throw new ForkError('Choose an available Service; localhost setup for a Git Service must run after it starts');
      return this.forkRecipes.save({ ...input, repository: app.source.url, services, recordedSetup, setup }, fromDeployment?.recipeId);
    });
  }

  async deployFork(recipe: ForkRecipe, branch: string, deploymentId = randomUUID()) {
    const key = `${recipe.id}:${branch}`;
    if (this.deployingForks.has(key)) throw new AppBusyError('This branch is already deploying');
    this.deployingForks.add(key);
    const startedAt = new Date().toISOString();
    let attempt: PreviewDeployment = {
      id: deploymentId, recipeId: recipe.id, sourceAppId: recipe.sourceAppId, branch, startedAt, updatedAt: startedAt,
      status: 'running', stage: 'preparing', step: 'Finding the source App and preview',
      inheritsSourceEnvironment: recipe.inheritEnvironment === true,
    };
    const report: PreviewProgress = (changes) => {
      attempt = { ...attempt, ...changes, updatedAt: new Date().toISOString() };
      try {
        this.forkRecipes.recordDeployment(attempt);
      } catch {
        console.error(`[preview:${deploymentId}] Could not save deployment diagnostics`);
      }
      console.log(`[preview:${deploymentId}] ${JSON.stringify(attempt)}`);
    };
    try {
      report({});
      const apps = await this.apps.list();
      const source = apps.find((app) => app.id === recipe.sourceAppId);
      if (!source?.source || source.source.url !== recipe.repository || source.fork) throw new ForkError('Source App is no longer available');
      let existing = apps.find((app) => app.fork?.recipeId === recipe.id && app.source?.branch === branch);
      if (existing && this.forkExpired(existing) && await this.expireFork(existing.id)) existing = undefined;
      if (existing && !existing.source?.currentCommit) throw new ForkError('An incomplete preview exists. Delete it before retrying.');
      if (existing) report({ previewAppId: existing.id, step: 'Checking the existing preview' });
      const result = existing ? await this.updateGitApp(existing.id, undefined, { recipe, branch, report }) : await this.createFork(source, recipe, branch, report);
      report({ stage: 'finalizing', step: 'Collecting preview URLs', service: undefined });
      const app = await this.getApp(result.appId, false);
      const urls = app.services.flatMap((s) => s.domains.filter((d) => d.managed).map((d) => `https://${d.hostname}`));
      report({ status: 'succeeded', commit: result.commit });
      return { appId: app.id, branch, commit: result.commit, created: !existing, updated: result.updated, expiresAt: app.fork!.expiresAt!, urls };
    } catch (error) {
      report({ status: 'failed', reason: attempt.reason ?? previewFailureReason(error, attempt.stage) });
      throw error;
    } finally {
      this.deployingForks.delete(key);
    }
  }

  private async reportPreviewFailure(report: PreviewProgress, stage: PreviewDeployment['stage'], error: unknown) {
    if (error instanceof PreviewInitializationError) {
      report({ reason: error.reason, exitCode: error.exitCode });
      return;
    }
    if (!(error instanceof PreviewReadinessError)) {
      report({ reason: previewFailureReason(error, stage) });
      return;
    }
    const output = await Promise.race([
      Promise.resolve().then(() => this.docker.getContainerLogs(error.containerId, 50)).catch(() => undefined),
      delay(2_000, undefined, { ref: false }),
    ]);
    report({ reason: previewFailureReason(error, stage, output?.logs.slice(-16_384)), service: error.service, readiness: error.readiness });
  }

  private forkExpired(app: AppRecord) {
    return !!app.fork?.expiresAt && Date.parse(app.fork.expiresAt) <= Date.now();
  }

  async expireForks() {
    for (const app of await this.apps.list()) {
      if (!app.fork || (app.fork.expiresAt && !this.forkExpired(app))) continue;
      try {
        await this.expireFork(app.id);
      } catch (error) {
        if (!(error instanceof AppBusyError)) console.error(`Could not expire preview ${app.id}:`, error);
      }
    }
  }

  private expireFork(appId: string) {
    return this.withRepositoryOperation(appId, async (app) => {
      if (app.id !== appId || !app.fork) return false;
      // Existing previews get a full lifetime when expiration is first enabled.
      if (!app.fork.expiresAt) {
        await this.apps.update(app.id, { fork: { ...app.fork, expiresAt: forkExpiration(app.fork.ttlHours) } });
        return false;
      }
      if (!this.forkExpired(app)) return false;
      await this.removeFork(app);
      return true;
    }, { allowPendingRecovery: true });
  }

  private async removeFork(app: AppRecord) {
    this.updatingApps.add(app.id);
    try {
      const volumes = (await this.docker.listManagedVolumes({ appId: app.id })).filter((volume) => volume.appId === app.id);
      const containers = (await this.docker.listContainers(false)).filter((container) => container.appId === app.id);
      const serviceIds = [...new Set([
        ...(app.fork!.serviceIds ?? []), ...containers.map((container) => container.serviceId), ...volumes.map((volume) => volume.application),
      ].filter((id): id is string => !!id && /^service_[a-f0-9-]{36}$/.test(id)))];
      // Persist ownership before removing containers, so a later sweep can retry file cleanup.
      const expiresAt = this.forkExpired(app) ? app.fork!.expiresAt : new Date().toISOString();
      await this.apps.update(app.id, { fork: { ...app.fork!, serviceIds, expiresAt } });
      if (process.env.HALFCLOUD_HOSTNAME) await this.githubWebhooks.remove(app.id);
      await this.docker.removeForkContainers(app.id);
      await this.setDeploymentRoutes(app.id, undefined);
      await this.docker.deleteAppNetwork(app.id);
      for (const volume of volumes) await this.docker.deleteManagedVolume(volume.name);
      await this.docker.removeForkFiles(app.id, serviceIds);
      await this.repositories.delete(app.id);
      await this.apps.deleteApp(app.id);
    } finally {
      this.updatingApps.delete(app.id);
    }
  }

  private async createFork(source: AppRecord, recipe: ForkRecipe, branch: string, report: PreviewProgress) {
    const plan = recipe.services.map((service) => ({
      service, serviceId: `service_${randomUUID()}`, containerId: '', hostname: '', update: undefined as ServiceUpdateRecipe | undefined,
    }));
    const ttlHours = recipe.ttlHours ?? defaultForkTtlHours;
    const app = await this.apps.create(forkName(recipe, branch), {
      fork: { recipeId: recipe.id, sourceAppId: source.id, ttlHours, expiresAt: forkExpiration(ttlHours), serviceIds: plan.map((item) => item.serviceId) },
      source: { ...source.source!, branch, resolvedCommit: undefined, currentCommit: undefined },
      deployment: { status: 'in_progress', stage: 'cloning', updatedAt: new Date().toISOString() },
    });
    this.repositoryOperations.add(app.id);
    this.updatingApps.add(app.id);
    let stage: PreviewDeployment['stage'] = 'cloning';
    let step = 'cloning the branch';
    const progress = (nextStage: PreviewDeployment['stage'], nextStep: string, service?: string) => {
      stage = nextStage;
      step = nextStep;
      report({ stage, step, service });
    };
    try {
      report({ stage, step, previewAppId: app.id });
      const checkout = await this.repositories.cloneFork(app.id);
      const commit = checkout.source?.resolvedCommit;
      if (checkout.source?.branch !== branch || !commit) throw new Error('Checkout does not match the requested branch');
      report({ commit });
      progress('preparing', 'configuring preview URLs and environment');
      const urls = new Map<string, string>();
      const publicServices = plan.filter(({ service }) => service.targets.some((target) => target.endsWith('/tcp')));
      const primary = publicServices.find(({ service }) => service.update && service.name === 'web')
        ?? publicServices.find(({ service }) => service.update) ?? publicServices[0];
      const repository = normalizeRepositoryUrl(recipe.repository).repository
        ?? new URL(recipe.repository).pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/i, '');
      const branchLabel = this.previewHostnameLabel(branch, 63, 'branch');
      const repoLabel = this.previewHostnameLabel(repository ?? '', 62, 'repo');
      const nipDomain = /\.nip\.io\.?$/i.test(process.env.HALFCLOUD_BASE_DOMAIN ?? '');
      for (const [index, item] of publicServices.entries()) {
        const { service } = item;
        const prefix = item === primary ? '' : `${this.previewHostnameLabel(service.name, 63, 'service')}.`;
        const preferred = this.defaultHostname(`${prefix}${branchLabel}.${repoLabel}x`);
        const uniqueBranch = `${this.previewHostnameLabel(branch, 53, 'branch')}-p${app.id.slice(4, 12)}`;
        const fallback = this.defaultHostname(`${prefix}${uniqueBranch}.${repoLabel}x`);
        const candidates = nipDomain ? [preferred, fallback] : [
          this.defaultHostname(`${service.name.slice(0, 32)}-${app.id.slice(4, 12)}-${index}`),
        ];
        for (const hostname of candidates) {
          if (this.previewHostnames.has(hostname)) continue;
          this.previewHostnames.add(hostname);
          try {
            await this.assertHostnameAvailable(hostname);
            item.hostname = hostname;
            break;
          } catch (error) {
            this.previewHostnames.delete(hostname);
            if (!(error instanceof HostnameConflictError)) throw error;
          }
        }
        if (!item.hostname) throw new HostnameConflictError('Could not reserve an available preview hostname');
        urls.set(service.name, `https://${item.hostname}`);
      }
      const sources = new Map<string, ForkEnvironmentSource>();
      if (recipe.inheritEnvironment) {
        const sourceServices = (await this.getApp(source.id, false)).services;
        await Promise.all(recipe.services.map(async (service) => {
          const current = sourceServices.find((candidate) => candidate.serviceId === service.serviceId);
          if (!current) throw new ForkError('A selected source Service is missing. Create a recipe with the current Services.');
          const { environment, privateAddresses } = await this.docker.getContainerEnvironment(current.id);
          sources.set(service.serviceId, {
            name: current.name, runtimeName: current.runtimeName, privateAddresses,
            hostnames: current.domains.map((domain) => domain.hostname), environment,
          });
        }));
      }
      const dependenciesByRecipe = recipe.services.filter((service) => !service.update);
      const recognized = await Promise.all(dependenciesByRecipe.map(async (service) =>
        isPostgresImage(await this.docker.getImageStartupConfiguration(service.imageId)) ? service.serviceId : undefined));
      const postgresServices = new Set(recognized.filter((id) => id !== undefined));
      const environments = configureForkEnvironments(recipe.services, forkEnvironments(recipe.services, urls), urls, sources, postgresServices);
      for (const item of plan) {
        const { service, serviceId } = item;
        if (!service.update) continue;
        progress('building', 'building the preview image', service.name);
        item.update = { ...await this.buildSavedService(app.id, service.update), serviceId };
      }
      await this.repositories.setStage(app.id, 'deploying', 'Preparing preview Services');
      const volumeNames = new Map<string, string>();
      for (const [i, item] of plan.entries()) {
        const { service, serviceId, hostname, update } = item;
        progress('deploying', 'creating the preview container', service.name);
        const environment = environments[i]!;
        const image = update?.image ?? service.imageId;
        await this.docker.assertImageIdentity(image, update?.imageId ?? service.imageId);
        const created = await this.docker.withAvailablePorts(service.targets, (ports) => this.docker.createContainer({
          appId: app.id, serviceId, serviceName: service.name, publicName: service.name, hostname,
          name: `hc_${app.id.slice(4, 12)}_${serviceId.slice(8, 16)}`, image,
          ports, environment, ...forkStorage(service, serviceId, volumeNames), start: false,
        }));
        item.containerId = created.id;
        await this.environment.initialize(serviceId, environment, true);
        if (hostname) await this.domains.initialize(serviceId, hostname);
      }
      const dependencies = plan.filter((item) => !item.update);
      for (const item of dependencies) {
        progress('deploying', 'starting a supporting Service', item.service.name);
        await this.docker.startContainer(item.containerId);
      }
      progress('verifying', 'checking supporting Services');
      for (const item of dependencies) {
        const checkReady = postgresServices.has(item.service.serviceId) ? async (containerId: string) => {
          // Postgres can be running its Unix-socket-only setup server while the
          // container is already running. Wait for the final TCP listener.
          const result = await this.docker.runServiceCommand(containerId, ['pg_isready', '-h', '127.0.0.1', '-t', '2'], 3);
          if (!result.completed || result.exitCode !== 0) throw new Error('PostgreSQL is not accepting TCP connections');
        } : undefined;
        await this.waitForService(app.id, item.serviceId, item.service.imageId, null, false, false, checkReady);
      }
      await this.repositories.setStage(app.id, 'initializing', 'Initializing preview');
      const executed = new Set<string>();
      const runSetup = async (steps: PreviewSetupStep[] | undefined, phase: PreviewSetupStep['phase']) => {
        for (const step of steps ?? []) {
          if (step.phase !== phase) continue;
          const key = JSON.stringify([step.serviceId, step.network, step.command]);
          if (executed.has(key)) continue;
          const runner = plan.find((item) => item.service.serviceId === step.serviceId)!;
          progress('initializing', 'running first-deploy setup', runner.service.name);
          await this.docker.runServiceInitializationCommand(runner.containerId, step.command, step.network, undefined, true);
          executed.add(key);
        }
      };
      await runSetup(recipe.recordedSetup, 'before-start');
      for (const { service, update, containerId } of plan) {
        if (!update?.preDeployCommand) continue;
        const key = JSON.stringify([service.serviceId, 'app', update.preDeployCommand]);
        if (executed.has(key)) continue;
        progress('initializing', 'running the pre-deploy command', service.name);
        await this.docker.runServiceInitializationCommand(containerId, update.preDeployCommand, 'app', undefined, true);
        executed.add(key);
      }
      await runSetup(recipe.setup, 'before-start');
      if (recipe.seed) {
        const runner = plan.find((item) => item.service.serviceId === recipe.seed!.serviceId)!;
        const network = runner.update ? 'app' : 'service';
        for (const command of recipe.seed.before ?? []) {
          progress('initializing', 'preparing the preview for seeding', runner.service.name);
          await this.docker.runServiceInitializationCommand(runner.containerId, command, network, undefined, true);
        }
        progress('initializing', 'seeding the database', runner.service.name);
        await this.docker.runServiceInitializationCommand(runner.containerId, recipe.seed.command, network, undefined, true);
      }
      for (const item of plan) {
        if (!item.update) continue;
        progress('deploying', 'starting the preview container', item.service.name);
        await this.docker.startContainer(item.containerId);
      }
      progress('deploying', 'configuring preview routes');
      await this.syncRoutes();
      await runSetup(recipe.recordedSetup, 'after-start');
      await runSetup(recipe.setup, 'after-start');
      progress('verifying', 'checking preview health');
      await this.repositories.setStage(app.id, 'verifying', 'Checking preview health');
      const updates = plan.flatMap((item) => item.update ?? []);
      await Promise.all(updates.map((u) => this.waitForService(app.id, u.serviceId, u.imageId, u.healthPath, false, false, undefined, true)));
      await Promise.all(plan.map(({ service, serviceId, update }) =>
        this.waitForService(app.id, serviceId, update?.imageId ?? service.imageId, update?.healthPath ?? null, true)));
      progress('finalizing', 'saving the verified preview');
      await this.repositories.saveServiceUpdates(app.id, updates);
      await this.repositories.markDeployed(app.id, forkExpiration(ttlHours));
      return { appId: app.id, commit, updated: true };
    } catch (error) {
      await this.reportPreviewFailure(report, stage, error);
      try {
        await this.removeFork(app);
        report({ cleanup: 'completed' });
      } catch {
        report({ cleanup: 'incomplete' });
        await this.repositories.fail(app.id, 'deploying', new Error(`Preview failed while ${step}; cleanup incomplete`));
      }
      throw new ForkError(`Preview failed while ${step}`, 502, { cause: error });
    } finally {
      for (const { hostname } of plan) if (hostname) this.previewHostnames.delete(hostname);
      this.updatingApps.delete(app.id);
      this.repositoryOperations.delete(app.id);
    }
  }

  private async buildSavedService(appId: string, recipe: ServiceUpdateRecipe): Promise<ServiceUpdateRecipe> {
    const build = await this.repositories.prepareSavedBuild(appId, recipe.recipe);
    try {
      const result = await this.docker.buildImage(build);
      await this.repositories.recordBuild(appId, build, result.imageId);
      return { ...recipe, image: result.image, imageId: result.imageId, commit: build.commit };
    } finally {
      await build.cleanup?.();
    }
  }

  async updateGitApp(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void, preview?: { recipe: ForkRecipe; branch: string; report: PreviewProgress }) {
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      if (this.forkExpired(app)) throw new ForkError('Preview expired. Deploy the branch again from its fork recipe.');
      if (preview && (app.id !== appIdOrName || app.fork?.recipeId !== preview.recipe.id || app.fork.sourceAppId !== preview.recipe.sourceAppId
        || app.source?.url !== preview.recipe.repository || app.source.branch !== preview.branch)) throw new ForkError('Preview no longer matches the requested branch');
      if (await this.repositories.getUpdateRun(app.id)) throw new Error('An interrupted update needs recovery before another update can start');
      const previousUpdates = await this.repositories.getServiceUpdates(app.id);
      if (!previousUpdates.length) throw new Error('This App has no verified update recipes. Prepare and verify its per-Service deployment recipes once before using automatic updates. No Services were changed.');
      const runtime = await this.getApp(app.id, false);
      if (preview) checkForkServices(preview.recipe, runtime.services, previousUpdates);
      const repositoryPrefix = `halfcloud/app-${app.id.slice(4).replaceAll('-', '')}:`;
      if (runtime.services.some((service) => service.image.startsWith(repositoryPrefix) && !previousUpdates.some((recipe) => recipe.serviceId === service.serviceId))) {
        const missing = runtime.services.filter((service) => service.image.startsWith(repositoryPrefix) && !previousUpdates.some((recipe) => recipe.serviceId === service.serviceId));
        throw new Error(`Every repository-built Service needs a verified update recipe before updating the App. Missing recipes: ${missing.map((service) => service.name).join(', ')}. Refresh, build and deploy all repository Services at the same commit, then verifyGitDeployment. No Services were changed.`);
      }
      if (runtime.services.some((service) => service.state !== 'running')) throw new Error('All Services must be running before a deterministic update; repair or start the App first');
      for (const recipe of previousUpdates) {
        const service = await this.service(app.id, recipe.serviceId);
        if ((await this.docker.inspectContainer(service.id)).imageId !== recipe.imageId) throw new Error(`The running image for ${service.name} differs from its verified update recipe`);
        if (recipe.deploymentStrategy === 'blue-green' && (recipe.healthPath === null || !service.domains.length || service.ports.some((port) => port.protocol !== 'tcp'))) throw new Error('Blue/green deployments require an HTTP Service with a readiness path and TCP ports');
      }
      this.updatingApps.add(app.id);
      let run: RepositoryUpdateRun | undefined;
      let failedStage: 'cloning' | 'building' | 'initializing' | 'deploying' | 'verifying' = 'cloning';
      let recovered = true;
      let commitDecisionUncertain = false;
      const replacements: ContainerReplacement[] = [];
      try {
        preview?.report({ stage: 'cloning', step: 'fetching the latest Git changes' });
        onProgress?.({ phase: 'activity', label: 'Fetching latest Git changes' });
        const refreshed = await this.repositories.refresh(app.id);
        const commit = refreshed.source!.resolvedCommit!;
        preview?.report({ commit });
        if (app.source?.currentCommit === commit && previousUpdates.every((recipe) => recipe.commit === commit)) {
          if (app.fork) await this.apps.update(app.id, { fork: this.renewPreviewLifetime(app.fork) });
          return { appId: app.id, commit, updated: false, message: 'Already up to date' };
        }
        const updates: ServiceUpdateRecipe[] = [];
        failedStage = 'building';
        // Build every Service first. Build failures never interrupt the running App.
        for (const recipe of previousUpdates) {
          const service = await this.service(app.id, recipe.serviceId);
          const label = `Building update for ${service.name}`;
          preview?.report({ stage: 'building', step: 'building the updated image', service: service.name });
          onProgress?.({ phase: 'activity', label });
          await this.repositories.setStage(app.id, 'building', label);
          updates.push(await this.buildSavedService(app.id, recipe));
        }
        const stagedContainers = updates.filter((update) => update.deploymentStrategy === 'blue-green').map((update) => ({
          serviceId: update.serviceId, previousContainerId: runtime.services.find((service) => service.serviceId === update.serviceId)!.id,
        }));
        run = { phase: 'applying', commit, previousUpdates, updates, ...(stagedContainers.length ? { stagedContainers } : {}) };
        await this.repositories.saveUpdateRun(app.id, run);
        if (run.stagedContainers) {
          await this.setDeploymentRoutes(app.id, this.previousDeploymentRoutes(run));
          failedStage = 'deploying';
          preview?.report({ stage: 'deploying', step: 'staging the updated containers', service: undefined });
          onProgress?.({ phase: 'activity', label: 'Staging new application containers' });
          for (const staged of run.stagedContainers) {
            const update = updates.find((entry) => entry.serviceId === staged.serviceId)!;
            replacements.push(await this.docker.beginContainerImageReplacement(staged.previousContainerId, update.image, true));
          }
        }
        // Run every saved migration before starting any candidate Service. Old
        // application containers and supporting dependencies remain available.
        for (const update of updates) {
          if (!update.preDeployCommand) continue;
          failedStage = 'initializing';
          const service = await this.service(app.id, update.serviceId);
          const label = `Running pre-deploy command for ${service.name}`;
          preview?.report({ stage: 'initializing', step: 'running the pre-deploy command', service: service.name });
          onProgress?.({ phase: 'activity', label });
          await this.repositories.setStage(app.id, 'initializing', label);
          await this.docker.assertImageIdentity(update.image, update.imageId);
          run = { ...run, preDeployCommandsStarted: true };
          await this.repositories.saveUpdateRun(app.id, run);
          if (preview) await this.docker.runServiceInitializationCommand(service.id, update.preDeployCommand, 'app', update.imageId, true);
          else await this.docker.runServiceInitializationCommand(service.id, update.preDeployCommand, 'app', update.imageId);
        }
        failedStage = 'deploying';
        preview?.report({ stage: 'deploying', step: 'starting the updated containers', service: undefined });
        await this.repositories.setStage(app.id, 'deploying', 'Starting updated application Services');
        onProgress?.({ phase: 'activity', label: 'Updating application Services' });
        for (const update of updates) {
          const service = await this.service(app.id, update.serviceId);
          if (update.deploymentStrategy === 'blue-green') await this.docker.startContainer(service.id);
          else replacements.push(await this.docker.beginContainerImageReplacement(service.id, update.image));
        }
        await this.syncRoutes();
        failedStage = 'verifying';
        preview?.report({ stage: 'verifying', step: 'checking the updated Services', service: undefined });
        await this.repositories.setStage(app.id, 'verifying', 'Checking updated Services');
        onProgress?.({ phase: 'activity', label: 'Checking the updated App' });
        await Promise.all(updates.map((update) => update.deploymentStrategy === 'blue-green'
          ? this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath, false, true)
          : this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath)));
        if (run.stagedContainers) {
          for (const staged of run.stagedContainers) await this.docker.activateStagedContainer((await this.service(app.id, staged.serviceId)).id);
        }
        // Recheck the whole group: an early-ready Service may have failed while another warmed up.
        await Promise.all(updates.map((update) => update.deploymentStrategy === 'blue-green'
          ? this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath, true, true)
          : this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath, true)));
        const ready = await this.getApp(app.id, false);
        if (ready.services.some((service) => service.state !== 'running')) throw new Error('A Service stopped during update verification');
        if (run.stagedContainers) {
          onProgress?.({ phase: 'activity', label: 'Switching traffic to healthy application containers' });
          run = { ...run, trafficSwitchStarted: true };
          await this.repositories.saveUpdateRun(app.id, run);
          await this.setDeploymentRoutes(app.id, undefined);
          await Promise.all(updates.map((update) => this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath, true)));
        }
        // This durable App-wide decision precedes deleting ANY previous container.
        const committed = { ...run, phase: 'committed' as const };
        commitDecisionUncertain = true;
        await this.repositories.saveUpdateRun(app.id, committed);
        run = committed;
        commitDecisionUncertain = false;
        preview?.report({ stage: 'finalizing', step: 'saving the verified update' });
        await this.finishUpdate(app.id, committed);
        return { appId: app.id, commit, updated: true, services: updates.map(({ serviceId, image }) => ({ serviceId, image })) };
      } catch (error) {
        if (preview) await this.reportPreviewFailure(preview.report, run?.phase === 'committed' ? 'finalizing' : failedStage, error);
        if (run?.preDeployCommandsStarted) error = new Error(`${error instanceof Error ? error.message : String(error)}. Pre-deploy commands may have changed persistent data; container recovery does not undo those changes.`);
        if (commitDecisionUncertain) {
          try {
            const persisted = await this.repositories.getUpdateRun(app.id);
            if (!persisted || persisted.commit !== run?.commit) throw new Error('Could not reconcile the update decision');
            run = persisted;
          } catch {
            recovered = false;
            throw new Error('The update commit decision could not be read. Containers were retained; recover this App update before trying again.');
          }
        }
        if (run?.phase === 'committed') {
          recovered = false;
          throw new Error('The update passed verification and was committed, but finalization is pending. Recover this App update to finish safely; do not rebuild or replace the App.');
        }
        try {
          // Caddy may have accepted a load even if the response was lost. Restore
          // old routes successfully BEFORE removing a possibly live candidate.
          if (run?.stagedContainers) await this.setDeploymentRoutes(app.id, this.previousDeploymentRoutes(run));
          if (run?.trafficSwitchStarted) await this.drainDeployment();
          for (const replacement of replacements.reverse()) await replacement.rollback();
          if (run) {
            this.assertContainerRecoveryComplete(await this.docker.recoverContainerReplacements(this.updateRecoveryPlan(app.id, run), app.id));
            await this.repositories.saveServiceUpdates(app.id, previousUpdates);
          }
          await this.syncRoutes();
          await this.repositories.fail(app.id, failedStage, error);
          if (run) await this.repositories.clearUpdateRun(app.id);
          this.deploymentRoutes.delete(app.id);
        } catch (rollbackError) {
          recovered = false;
          throw new AggregateError([error, rollbackError], 'Update failed and recovery is incomplete. Previous containers were retained; recover this App update before trying again.');
        }
        throw error;
      } finally {
        if (recovered) this.updatingApps.delete(app.id);
        else await this.releaseUpdateGuardIfSettled(app.id);
      }
    });
  }

  private renewPreviewLifetime(fork: NonNullable<AppRecord['fork']>) {
    const ttlHours = this.forkRecipes.lifetime(fork.recipeId) ?? fork.ttlHours ?? defaultForkTtlHours;
    return { ...fork, ttlHours, expiresAt: forkExpiration(ttlHours) };
  }

  private async finishUpdate(appId: string, run: RepositoryUpdateRun) {
    if (await this.updateRuntimeGeneration(appId, run) !== 'committed') throw new Error('The running Services do not match the committed update');
    if (run.stagedContainers) {
      await this.setDeploymentRoutes(appId, undefined);
      await this.drainDeployment();
      try {
        await Promise.all(run.updates.map((update) => this.waitForService(appId, update.serviceId, update.imageId, update.healthPath, true, true)));
      } catch (error) {
        await this.restoreAvailableDeploymentRoutes(appId, run);
        throw error;
      }
    }
    await this.repositories.saveServiceUpdates(appId, run.updates);
    const app = await this.apps.get(appId);
    await this.apps.update(appId, {
      ...(app.fork ? { fork: this.renewPreviewLifetime(app.fork) } : {}),
      source: { ...app.source!, currentCommit: run.commit },
      deployment: { ...app.deployment, image: undefined, status: 'running', stage: 'running', message: 'Update complete', errorCode: undefined, updatedAt: new Date().toISOString() },
    });
    this.assertContainerRecoveryComplete(await this.docker.recoverContainerReplacements(this.updateRecoveryPlan(appId, run), appId));
    await this.syncRoutes();
    await this.repositories.clearUpdateRun(appId);
  }

  async recoverGitAppUpdate(appIdOrName: string, onProgress?: (progress: DeploymentProgress) => void) {
    const app = await this.apps.get(appIdOrName);
    if (this.repositoryOperations.has(app.id)) throw new AppBusyError('Another repository operation is in progress for this App; wait for it to finish');
    this.repositoryOperations.add(app.id);
    this.updatingApps.add(app.id);
    try {
      const run = app.source?.type === 'git' ? await this.repositories.getUpdateRun(app.id) : undefined;
      if (run?.stagedContainers) return await this.recoverStagedUpdate(app.id, run);
      const plan = run ? this.updateRecoveryPlan(app.id, run) : new Map();
      let issues = await this.docker.recoverContainerReplacements(plan, app.id);
      const claimedServiceIds = new Set(plan.get(app.id)?.keys() ?? []);
      const standaloneIssues = issues.filter(({ serviceId }) => !claimedServiceIds.has(serviceId));
      if (standaloneIssues.length) {
        await this.docker.restoreMissingStandaloneReplacements(standaloneIssues);
        issues = issues.filter(({ serviceId }) => claimedServiceIds.has(serviceId));
      }
      if (issues.length) {
        if (run?.phase === 'committed') {
          await this.repairCommittedUpdate(app.id, run, issues, onProgress);
          return { appId: app.id, recovered: true, result: 'completed' as const };
        }
        await this.markUpdateRecoveryRequired(app.id, issues);
        throw new Error('This update cannot be recovered automatically because its retained Service does not match the committed update. The Service and recovery record were preserved.');
      }
      if (!run) return standaloneIssues.length
        ? { appId: app.id, recovered: true, result: 'rolled_back' as const }
        : { appId: app.id, recovered: false, message: 'No interrupted update needed recovery' };
      if (run.phase === 'committed') {
        const generation = await this.updateRuntimeGeneration(app.id, run);
        if (generation === 'committed') {
          await this.finishUpdate(app.id, run);
          return { appId: app.id, recovered: true, result: 'completed' as const };
        }
        if (generation === 'previous') {
          await this.restorePreviousUpdateBaseline(app.id, run);
          return { appId: app.id, recovered: true, result: 'rolled_back' as const, ...(run.preDeployCommandsStarted ? { preDeployCommandsStarted: true } : {}) };
        }
        await this.repositories.fail(app.id, 'deploying', new Error('Running Services match neither the previous nor committed update generation'));
        throw new Error('The running Services cannot be reconciled with either saved update generation. No recovery state was removed.');
      }
      if (await this.updateRuntimeGeneration(app.id, run) !== 'previous') throw new Error('The rolled-back Services do not match the previous update generation');
      await this.restorePreviousUpdateBaseline(app.id, run);
      return { appId: app.id, recovered: true, result: 'rolled_back' as const, ...(run.preDeployCommandsStarted ? { preDeployCommandsStarted: true } : {}) };
    } finally {
      await this.releaseUpdateGuardIfSettled(app.id);
      this.repositoryOperations.delete(app.id);
    }
  }

  private async releaseUpdateGuardIfSettled(appId: string) {
    try {
      const app = await this.apps.get(appId);
      const run = app.source?.type === 'git' ? await this.repositories.getUpdateRun(appId) : undefined;
      if (!run && !await this.docker.hasContainerReplacements(appId)) this.updatingApps.delete(appId);
    } catch {
      // Keep the guard when durable recovery state cannot be read safely.
    }
  }

  private assertContainerRecoveryComplete(issues: ContainerRecoveryIssue[]) {
    if (issues.length) throw new Error('A committed update is missing a replacement Service; the previous Service and recovery record were retained');
  }

  private async markUpdateRecoveryRequired(appId: string, issues: ContainerRecoveryIssue[]) {
    this.updatingApps.add(appId);
    await this.repositories.fail(appId, 'deploying', new Error(
      `${issues.length === 1 ? 'A replacement Service is' : 'Replacement Services are'} missing from a committed update. Previous Services were retained for safe recovery.`,
    ));
  }

  private updateRecoveryPlan(appId: string, run: RepositoryUpdateRun): ContainerRecoveryPlan {
    const previous = new Map(run.previousUpdates.map((update) => [update.serviceId, update]));
    return new Map([[appId, new Map(run.updates.map((update) => {
      const prior = previous.get(update.serviceId);
      if (!prior) throw new Error(`Update recovery is missing the previous image for Service ${update.serviceId}`);
      return [update.serviceId, {
        action: run.repairingServiceIds?.includes(update.serviceId) ? 'retain' as const : run.phase === 'committed' ? 'commit' as const : 'rollback' as const,
        previousImageId: prior.imageId,
        updateImageId: update.imageId,
      }];
    }))]]);
  }

  private async updateRuntimeGeneration(appId: string, run: RepositoryUpdateRun): Promise<'committed' | 'previous' | 'mixed'> {
    const services = (await this.getApp(appId, false)).services;
    const tracked = new Set([...run.previousUpdates, ...run.updates].map(({ serviceId }) => serviceId));
    const imageIds = new Map<string, string>();
    for (const serviceId of tracked) {
      const service = services.find((candidate) => candidate.serviceId === serviceId);
      if (!service) continue;
      imageIds.set(serviceId, (await this.docker.inspectContainer(service.id)).imageId);
    }
    const matches = (updates: ServiceUpdateRecipe[]) => updates.every((update) => imageIds.get(update.serviceId) === update.imageId);
    if (matches(run.updates)) return run.phase === 'applying' && matches(run.previousUpdates) ? 'previous' : 'committed';
    if (matches(run.previousUpdates)) return 'previous';
    return 'mixed';
  }

  private async restorePreviousUpdateBaseline(appId: string, run: RepositoryUpdateRun) {
    await this.repositories.saveServiceUpdates(appId, run.previousUpdates);
    const previousCommits = new Set(run.previousUpdates.map(({ commit }) => commit));
    const app = await this.apps.get(appId);
    await this.apps.update(appId, {
      source: { ...app.source!, ...(previousCommits.size === 1 ? { currentCommit: [...previousCommits][0] } : {}) },
    });
    await this.repositories.fail(appId, 'deploying', new Error(`Interrupted update was restored to the previous verified Services${run.preDeployCommandsStarted ? '; pre-deploy commands may have changed persistent data, which was not rolled back' : ''}`));
    await this.syncRoutes();
    await this.repositories.clearUpdateRun(appId);
    this.deploymentRoutes.delete(appId);
  }

  private previousDeploymentRoutes(run: RepositoryUpdateRun) {
    return new Map(run.stagedContainers!.map(({ serviceId, previousContainerId }) => [serviceId, previousContainerId]));
  }

  private async drainDeployment() {
    const configured = Number(process.env.HALFCLOUD_DEPLOY_DRAIN_MS ?? 30_000);
    await delay(Number.isFinite(configured) ? Math.min(300_000, Math.max(0, configured)) : 30_000);
  }

  private async restoreAvailableDeploymentRoutes(appId: string, run: RepositoryUpdateRun) {
    const fallback = new Map<string, string>();
    for (const staged of run.stagedContainers ?? []) {
      const previous = await this.docker.inspectContainer(staged.previousContainerId).catch(() => undefined);
      if (previous?.state === 'running') fallback.set(staged.serviceId, staged.previousContainerId);
    }
    if (fallback.size) await this.setDeploymentRoutes(appId, fallback);
  }

  private async recoverStagedUpdate(appId: string, run: RepositoryUpdateRun) {
    if (run.phase === 'applying') {
      await this.setDeploymentRoutes(appId, this.previousDeploymentRoutes(run));
      if (run.trafficSwitchStarted) await this.drainDeployment();
      this.assertContainerRecoveryComplete(await this.docker.recoverContainerReplacements(this.updateRecoveryPlan(appId, run), appId));
      if (await this.updateRuntimeGeneration(appId, run) !== 'previous') throw new Error('Recovered Services do not match the previous update generation');
      await this.restorePreviousUpdateBaseline(appId, run);
      return { appId, recovered: true, result: 'rolled_back' as const, ...(run.preDeployCommandsStarted ? { preDeployCommandsStarted: true } : {}) };
    }
    // Inspect without finalizing: retained containers may still be handling
    // traffic. Repairs use the committed image and never replay migrations.
    try {
      const plan = new Map([[appId, new Map([...this.updateRecoveryPlan(appId, run).get(appId)!].map(([serviceId, expectation]) => [serviceId, { ...expectation, action: 'check' as const }]))]]);
      const issues = await this.docker.recoverContainerReplacements(plan, appId);
      for (const issue of issues) {
        const update = run.updates.find((entry) => entry.serviceId === issue.serviceId);
        if (!update) throw new Error('Unrelated replacement requires separate recovery');
        await this.docker.assertImageIdentity(update.image, update.imageId);
        await this.docker.recreateMissingContainerReplacement(issue, update.image, update.imageId, update.deploymentStrategy === 'blue-green');
      }
      await Promise.all(run.updates.map((update) => this.waitForService(appId, update.serviceId, update.imageId, update.healthPath, false, true)));
      for (const staged of run.stagedContainers!) {
        const service = await this.service(appId, staged.serviceId);
        await this.docker.activateStagedContainer(service.id);
      }
      await Promise.all(run.updates.map((update) => this.waitForService(appId, update.serviceId, update.imageId, update.healthPath, true, true)));
      await this.finishUpdate(appId, run);
      return { appId, recovered: true, result: 'completed' as const };
    } catch (error) {
      await this.restoreAvailableDeploymentRoutes(appId, run);
      throw error;
    }
  }

  private async repairCommittedUpdate(appId: string, run: RepositoryUpdateRun, issues: ContainerRecoveryIssue[], onProgress?: (progress: DeploymentProgress) => void) {
    const repairIds = [...new Set(issues.map(({ serviceId }) => serviceId))];
    const repairing = { ...run, repairingServiceIds: repairIds };
    await this.repositories.saveUpdateRun(appId, repairing);
    let repairCommitted = false;
    try {
      for (const issue of issues) {
        const update = run.updates.find(({ serviceId }) => serviceId === issue.serviceId)!;
        onProgress?.({ phase: 'activity', label: `Recreating retained Service ${issue.name}` });
        try {
          await this.docker.assertImageIdentity(update.image, update.imageId);
        } catch {
          const build = await this.repositories.prepareSavedBuild(appId, update.recipe);
          try {
            if (build.commit !== run.commit) throw new Error('The committed source revision is no longer checked out');
            const rebuilt = await this.docker.buildImage(build);
            if (rebuilt.imageId !== update.imageId) throw new Error('The committed image could not be reproduced exactly');
            await this.repositories.recordBuild(appId, build, rebuilt.imageId);
          } finally {
            await build.cleanup?.();
          }
        }
        await this.docker.recreateMissingContainerReplacement(issue, update.image, update.imageId);
      }
      await this.syncRoutes();
      onProgress?.({ phase: 'activity', label: 'Checking the repaired App' });
      await Promise.all(run.updates.map((update) => this.waitForService(appId, update.serviceId, update.imageId, update.healthPath)));
      await Promise.all(run.updates.map((update) => this.waitForService(appId, update.serviceId, update.imageId, update.healthPath, true)));
      const ready = await this.getApp(appId, false);
      if (ready.services.some((service) => service.state !== 'running')) throw new Error('A Service stopped during repair verification');
      const { repairingServiceIds: _repairingServiceIds, ...committed } = repairing;
      await this.repositories.saveUpdateRun(appId, committed);
      repairCommitted = true;
      await this.finishUpdate(appId, committed);
    } catch (error) {
      if (repairCommitted) throw new Error('The repaired update passed verification, but finalization is pending. Recover this App update again to finish safely.');
      await this.docker.recoverContainerReplacements(this.updateRecoveryPlan(appId, repairing), appId).catch(() => undefined);
      await this.markUpdateRecoveryRequired(appId, issues);
      throw new Error(`The missing Service could not be recreated safely: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async recoverUpdates() {
    const runs = [];
    for (const app of await this.apps.list()) {
      if (app.source?.type !== 'git') continue;
      const run = await this.repositories.getUpdateRun(app.id);
      // A previous process may have seen a rename succeed but its directory fsync fail.
      if (run?.phase === 'committed') await this.repositories.saveUpdateRun(app.id, run);
      if (run) {
        this.updatingApps.add(app.id);
        runs.push({ appId: app.id, run });
      }
    }
    const recoveryPlan = new Map(runs.map(({ appId, run }) => [appId, this.updateRecoveryPlan(appId, run).get(appId)!]));
    const stagedApps = new Set<string>();
    for (const { appId, run } of runs) {
      if (!run.stagedContainers) continue;
      if (run.phase === 'applying') this.deploymentRoutes.set(appId, this.previousDeploymentRoutes(run));
      else {
        const retained = new Map<string, string>();
        for (const staged of run.stagedContainers) {
          const previous = await this.docker.inspectContainer(staged.previousContainerId).catch(() => undefined);
          if (previous?.state === 'running') retained.set(staged.serviceId, staged.previousContainerId);
        }
        if (retained.size) this.deploymentRoutes.set(appId, retained);
      }
    }
    // Reconcile proxy traffic before legacy container recovery can delete either
    // generation. Defer unresolved staged Apps in the global backup sweep.
    for (const { appId, run } of runs) {
      if (!run.stagedContainers) continue;
      stagedApps.add(appId);
      recoveryPlan.set(appId, new Map([...recoveryPlan.get(appId)!].map(([serviceId, expectation]) => [serviceId, { ...expectation, action: 'defer' as const }])));
      try {
        await this.recoverStagedUpdate(appId, run);
        this.updatingApps.delete(appId);
      } catch (error) {
        await this.repositories.fail(appId, 'deploying', error);
      }
    }
    const issues = await this.docker.recoverContainerReplacements(recoveryPlan);
    const unresolvedApps = new Set(issues.map(({ appId }) => appId));
    for (const appId of unresolvedApps) await this.markUpdateRecoveryRequired(appId, issues.filter((issue) => issue.appId === appId));
    for (const { appId, run } of runs) {
      if (stagedApps.has(appId)) continue;
      if (unresolvedApps.has(appId)) continue;
      if (run.phase === 'committed') {
        const generation = await this.updateRuntimeGeneration(appId, run);
        if (generation === 'committed') await this.finishUpdate(appId, run);
        else if (generation === 'previous') await this.restorePreviousUpdateBaseline(appId, run);
        else {
          await this.repositories.fail(appId, 'deploying', new Error('Running Services match neither saved update generation'));
          continue;
        }
      }
      else {
        if (await this.updateRuntimeGeneration(appId, run) !== 'previous') {
          await this.repositories.fail(appId, 'deploying', new Error('Recovered Services do not match the previous update generation'));
          continue;
        }
        await this.restorePreviousUpdateBaseline(appId, run);
      }
      this.updatingApps.delete(appId);
    }
  }

  private async withRepositoryOperation<T>(appIdOrName: string, operation: (app: AppRecord) => Promise<T>, options?: { allowPendingRecovery: boolean }): Promise<T> {
    const app = await this.apps.get(appIdOrName);
    if (app.source?.type !== 'git') throw new Error('This App is not backed by a Git repository');
    if (!options?.allowPendingRecovery) this.assertAppNotUpdating(app.id);
    if (this.repositoryOperations.has(app.id)) throw new AppBusyError('Another repository operation is in progress for this App; wait for it to finish');
    this.repositoryOperations.add(app.id);
    try {
      return await operation(await this.apps.get(app.id));
    } finally {
      this.repositoryOperations.delete(app.id);
    }
  }
  listRepositoryDirectory(appIdOrName: string, repositoryPath?: string) { return this.repositories.listDirectory(appIdOrName, repositoryPath); }
  readRepositoryFile(appIdOrName: string, repositoryPath: string) { return this.repositories.readFile(appIdOrName, repositoryPath); }
  writeRepositoryDeploymentFile(appIdOrName: string, repositoryPath: string, content: string) {
    return this.withRepositoryOperation(appIdOrName, (app) => this.repositories.writeDeploymentFile(app.id, repositoryPath, content));
  }
  retryRepositoryBuild(appIdOrName: string) {
    return this.withRepositoryOperation(appIdOrName, (app) => this.repositories.retryBuild(app.id));
  }

  async buildRepositoryImage(
    appIdOrName: string,
    contextPath = '.',
    dockerfilePath = 'Dockerfile',
    onProgress?: (progress: DeploymentProgress) => void,
    generatedFiles?: { dockerfileContent: string; dockerignoreContent: string },
  ) {
    return this.withRepositoryOperation(appIdOrName, async () => {
      let build;
      try {
        build = generatedFiles && (generatedFiles.dockerfileContent !== '' || generatedFiles.dockerignoreContent !== '')
          ? await this.repositories.prepareGeneratedBuildContext(appIdOrName, contextPath, generatedFiles.dockerfileContent, generatedFiles.dockerignoreContent)
          : await this.repositories.buildContext(appIdOrName, contextPath, dockerfilePath);
        onProgress?.({ phase: 'activity', label: 'Building application' });
        const result = await this.docker.buildImage(build);
        await this.repositories.recordBuild(appIdOrName, build, result.imageId);
        await this.repositories.buildSucceeded(appIdOrName, result.image);
        return { appId: (await this.apps.get(appIdOrName)).id, commit: build.commit, ...result };
      } catch (error) {
        await this.repositories.fail(appIdOrName, 'building', error);
        throw error;
      } finally {
        await build?.cleanup?.();
      }
    });
  }

  async addService(appIdOrName: string, input: Omit<CreateContainerInput, 'appId' | 'serviceId' | 'serviceName' | 'publicName' | 'name' | 'start'> & { name: string }, onProgress?: (progress: DeploymentProgress) => void) {
    const app = await this.apps.get(appIdOrName);
    const add = async () => {
      const sourceDeployment = app.source?.type === 'git' && app.source.resolvedCommit !== app.source.currentCommit;
      if (sourceDeployment) await this.repositories.setStage(app.id, 'deploying', `Preparing ${input.name}`);
      try {
        const name = this.serviceName(input.name);
        const existing = (await this.getApp(app.id, false)).services;
        if (existing.some((service) => service.name === name)) throw new Error(`Service ${name} already exists in ${app.name}`);
        await this.createServiceRecord(app.id, { ...input, name }, onProgress);
        onProgress?.({ phase: 'activity', label: `Verifying ${name}` });
        return this.getApp(app.id);
      } catch (error) {
        if (sourceDeployment) await this.repositories.fail(app.id, 'deploying', error);
        throw error;
      }
    };
    return app.source ? this.withRepositoryOperation(app.id, add) : add();
  }

  async renameApp(appIdOrName: string, name: string) {
    return this.apps.renameApp(appIdOrName, name);
  }

  async copyService(appIdOrName: string, serviceIdOrName: string, name: string, ports: CreateContainerInput['ports'] = {}, hostname?: string, onProgress?: (progress: DeploymentProgress) => void) {
    const app = await this.apps.get(appIdOrName);
    const copy = async () => {
      this.assertAppNotUpdating(app.id);
      const source = await this.service(app.id, serviceIdOrName);
      const normalized = this.serviceName(name);
      if ((await this.getApp(app.id, false)).services.some((service) => service.name === normalized)) throw new Error(`Service ${normalized} already exists in ${app.name}`);
      const config = await this.docker.getContainerCopyConfiguration(source.id);
      const runtime = await this.docker.getContainerEnvironment(source.id);
      const variables = await this.environment.list(source.serviceId!, runtime.environment);
      const prefix = `halfcloud/app-${app.id.slice(4).replaceAll('-', '')}:`;
      const updates = app.source ? await this.repositories.getServiceUpdates(app.id) : [];
      const recipe = config.image.startsWith(prefix) ? updates.find((entry) => entry.serviceId === source.serviceId) : undefined;
      if (config.image.startsWith(prefix) && (!recipe || recipe.image !== config.image || (await this.docker.inspectContainer(source.id)).imageId !== recipe.imageId)) {
        throw new Error('Verify the source Service update recipe before copying it');
      }
      const created = await this.createServiceRecord(app.id, { name: normalized, image: config.image, ports, hostname, environment: runtime.environment, volumes: config.volumes, sharedVolumes: config.sharedVolumes }, onProgress);
      try {
        const copied = (await this.service(app.id, normalized)).serviceId!;
        await this.environment.replaceVariables(copied, variables.map((variable) => ({ ...variable, id: `env_${randomUUID()}`, serviceId: copied })));
        if (recipe) await this.repositories.saveServiceUpdates(app.id, [...updates, {
          ...recipe, preDeployCommand: undefined, serviceId: copied,
          ...(recipe.deploymentStrategy && !Object.keys(ports).length ? { deploymentStrategy: 'recreate' as const } : {}),
          healthPath: Object.values(ports).some((target) => !target.includes('/') || target.endsWith('/tcp')) ? recipe.healthPath : null,
        }]);
        return { appId: app.id, serviceId: copied, name: normalized, state: 'stopped', updateRecipeCopied: Boolean(recipe) };
      } catch (error) {
        await this.docker.deleteContainer(created.id).catch(() => undefined);
        await this.syncRoutes().catch(() => undefined);
        throw error;
      }
    };
    return app.source ? this.withRepositoryOperation(app.id, copy) : copy();
  }

  async startApp(idOrName: string) {
    const app = await this.apps.get(idOrName);
    this.assertAppNotUpdating(app.id);
    const sourceDeployment = app.source?.type === 'git' && app.source.resolvedCommit !== app.source.currentCommit;
    if (sourceDeployment) await this.repositories.setStage(app.id, 'deploying', 'Starting application');
    try {
      return await this.appAction(app.id, (id) => this.startContainer(id), (state) => state !== 'running');
    } catch (error) {
      if (sourceDeployment) await this.repositories.fail(app.id, 'deploying', error);
      throw error;
    }
  }
  async stopApp(idOrName: string) { return this.appAction(idOrName, (id) => this.stopContainer(id), (state) => state === 'running'); }
  async restartApp(idOrName: string) { return this.appAction(idOrName, (id) => this.restartContainer(id)); }
  async recreateApp(idOrName: string) {
    const result = await this.appAction(idOrName, (id) => this.docker.recreateContainer(id));
    await this.syncRoutes();
    return result;
  }

  async deleteApp(idOrName: string, deleteData = false) {
    const app = await this.getApp(idOrName, false);
    this.assertAppNotUpdating(app.id);
    if (app.fork && deleteData) {
      await this.withRepositoryOperation(app.id, (record) => this.removeFork(record));
      return { appId: app.id, appName: app.name, deleted: true, persistentDataDeleted: true };
    }
    await this.webhookService?.remove(app.id);
    const deployKeyRemovalUrl = !app.fork && app.source?.authentication === 'ssh-deploy-key' ? app.source.settingsUrl : undefined;
    for (const service of app.services) await this.docker.deleteContainer(service.id);
    await this.docker.deleteAppNetwork(app.id);
    if (deleteData) {
      for (const volume of await this.docker.listManagedVolumes()) {
        if (app.services.some((service) => service.serviceId === volume.application)) await this.docker.deleteManagedVolume(volume.name);
      }
    }
    await this.repositories.delete(app.id);
    await this.apps.deleteApp(app.id);
    this.recipeStore?.deleteSource(app.id);
    await this.syncRoutes();
    return { appId: app.id, appName: app.name, deleted: true, persistentDataDeleted: deleteData, ...(deployKeyRemovalUrl ? { deployKeyRemovalUrl } : {}) };
  }

  async getAppLogs(idOrName: string, tail = 200) {
    const app = await this.getApp(idOrName, false);
    const entries = await Promise.all(app.services.map(async (service) => ({ name: service.name, ...(await this.docker.getContainerLogs(service.id, tail)) })));
    const logs = entries
      .flatMap((entry) => entry.logs.split('\n').filter(Boolean).map((line) => ({ line, output: `[${entry.name}] ${line}` })))
      .sort((left, right) => left.line.localeCompare(right.line))
      .map((entry) => entry.output)
      .join('\n');
    return { appId: app.id, logs };
  }

  async service(appIdOrName: string, serviceIdOrName: string) {
    const app = await this.getApp(appIdOrName, false);
    const matches = app.services.filter((service) => service.serviceId === serviceIdOrName || service.id === serviceIdOrName || service.id.startsWith(serviceIdOrName) || service.name === serviceIdOrName);
    if (!matches.length) throw new Error(`Service ${serviceIdOrName} was not found in ${app.name}`);
    if (matches.length > 1) throw new Error(`Service ${serviceIdOrName} is ambiguous`);
    return matches[0]!;
  }

  async startService(appIdOrName: string, serviceIdOrName: string) {
    const app = await this.apps.get(appIdOrName);
    this.assertAppNotUpdating(app.id);
    const sourceDeployment = app.source?.type === 'git' && app.source.resolvedCommit !== app.source.currentCommit;
    if (sourceDeployment) await this.repositories.setStage(app.id, 'deploying', `Starting ${serviceIdOrName}`);
    try {
      return await this.startContainer((await this.service(app.id, serviceIdOrName)).id);
    } catch (error) {
      if (sourceDeployment) await this.repositories.fail(app.id, 'deploying', error);
      throw error;
    }
  }
  async stopService(appIdOrName: string, serviceIdOrName: string) { return this.stopContainer((await this.service(appIdOrName, serviceIdOrName)).id); }
  async restartService(appIdOrName: string, serviceIdOrName: string) { return this.restartContainer((await this.service(appIdOrName, serviceIdOrName)).id); }
  async recreateService(appIdOrName: string, serviceIdOrName: string) {
    const service = await this.service(appIdOrName, serviceIdOrName);
    this.assertAppNotUpdating(service.appId!);
    const result = await this.docker.recreateContainer(service.id);
    await this.syncRoutes();
    return result;
  }
  async addServiceStorage(appIdOrName: string, serviceIdOrName: string, localName: string, target: string) {
    const app = await this.apps.get(appIdOrName);
    const add = async () => {
      const service = await this.service(app.id, serviceIdOrName);
      return this.withEnvironmentOperation(service.serviceId!, async () => {
        this.assertAppNotUpdating(app.id);
        const current = await this.service(app.id, service.serviceId!);
        const result = await this.docker.addContainerStorage(current.id, localName, target);
        await this.syncRoutes();
        return { appId: app.id, ...result };
      });
    };
    return app.source ? this.withRepositoryOperation(app.id, add) : add();
  }
  async removeService(appIdOrName: string, serviceIdOrName: string) {
    const app = await this.getApp(appIdOrName, false);
    if (app.services.length === 1) throw new Error('Delete the App instead of removing its only Service');
    const service = await this.service(app.id, serviceIdOrName);
    await this.deleteContainer(service.id);
    return { appId: app.id, serviceId: service.serviceId, deleted: true };
  }
  async addServiceConfigurationFile(appIdOrName: string, serviceIdOrName: string, target: string, content: string) {
    const app = await this.apps.get(appIdOrName);
    const add = async () => {
      const service = await this.service(app.id, serviceIdOrName);
      return this.withEnvironmentOperation(service.serviceId!, async () => {
        this.assertAppNotUpdating(app.id);
        const current = await this.service(app.id, service.serviceId!);
        const result = await this.docker.addContainerConfigurationFile(current.id, target, content);
        await this.syncRoutes();
        return { appId: app.id, ...result };
      });
    };
    return app.source ? this.withRepositoryOperation(app.id, add) : add();
  }
  getContainerLogs(id: string, tail?: number) { return this.docker.getContainerLogs(id, tail); }
  getContainerStats(id: string) { return this.docker.getContainerStats(id); }
  async runServiceCommand(appIdOrName: string, serviceIdOrName: string, command: string[], timeoutSeconds = 60, abortSignal?: AbortSignal) {
    const app = await this.apps.get(appIdOrName);
    const run = async () => {
      const service = await this.service(app.id, serviceIdOrName);
      return this.withEnvironmentOperation(service.serviceId!, async () => {
        this.assertAppNotUpdating(app.id);
        const current = await this.service(app.id, service.serviceId!);
        return { appId: app.id, serviceId: current.serviceId, ...await this.docker.runServiceCommand(current.id, command, timeoutSeconds, abortSignal) };
      });
    };
    return app.source ? this.withRepositoryOperation(app.id, run) : run();
  }
  async runServiceInitializationCommand(appIdOrName: string, serviceIdOrName: string, command: string[], networkMode: ServiceCommandNetworkMode = 'app') {
    const app = await this.apps.get(appIdOrName);
    const run = async () => {
      this.assertAppNotUpdating(app.id);
      const service = await this.service(app.id, serviceIdOrName);
      const result = await this.docker.runServiceInitializationCommand(service.id, command, networkMode);
      if (app.source && !app.source.currentCommit && !app.fork && service.serviceId) {
        this.forkRecipes.recordInitialStep(app.id, previewSetupStepSchema.parse({
          serviceId: service.serviceId, command, network: networkMode,
          phase: service.state === 'running' ? 'after-start' : 'before-start',
        }));
      }
      return result;
    };
    if (app.source && !app.source.currentCommit && !app.fork) return this.withRepositoryOperation(app.id, run);
    return run();
  }

  async configureServiceUpdateCommand(appIdOrName: string, serviceIdOrName: string, command: string[] | null) {
    const validated = command === null ? undefined : deploymentCommandSchema.parse(command);
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      const service = await this.service(app.id, serviceIdOrName);
      const updates = await this.repositories.getServiceUpdates(app.id);
      const saved = updates.find((recipe) => recipe.serviceId === service.serviceId);
      if (!saved) throw new Error('Verify the Service deployment before configuring its update command');
      if (saved.commit !== app.source?.currentCommit || (await this.docker.inspectContainer(service.id)).imageId !== saved.imageId) throw new Error('The Service must match its verified deployment before configuring an update command');
      await this.repositories.saveServiceUpdates(app.id, updates.map((recipe) => recipe.serviceId === saved.serviceId ? { ...recipe, preDeployCommand: validated } : recipe));
      return { appId: app.id, serviceId: service.serviceId, preDeployCommand: validated ?? null, configured: Boolean(validated) };
    });
  }

  async configureServiceDeploymentStrategy(appIdOrName: string, serviceIdOrName: string, strategy: 'blue-green' | 'recreate') {
    if (!['blue-green', 'recreate'].includes(strategy)) throw new Error('Invalid deployment strategy');
    return this.withRepositoryOperation(appIdOrName, async (app) => {
      const service = await this.service(app.id, serviceIdOrName);
      const updates = await this.repositories.getServiceUpdates(app.id);
      const saved = updates.find((recipe) => recipe.serviceId === service.serviceId);
      if (!saved || saved.commit !== app.source?.currentCommit || (await this.docker.inspectContainer(service.id)).imageId !== saved.imageId) throw new Error('Verify the Service deployment before configuring its deployment strategy');
      if (strategy === 'blue-green' && (saved.healthPath === null || !service.domains.length || service.ports.some((port) => port.protocol !== 'tcp'))) throw new Error('Blue/green deployments require an HTTP Service with a readiness path and TCP ports');
      await this.repositories.saveServiceUpdates(app.id, updates.map((recipe) => recipe.serviceId === saved.serviceId ? { ...recipe, deploymentStrategy: strategy } : recipe));
      return { appId: app.id, serviceId: service.serviceId, deploymentStrategy: strategy };
    });
  }

  async verifyGitDeployment(appIdOrName: string, serviceIdOrName?: string, healthPath = '/', serviceHealthPaths: Record<string, string> = {}) {
    return this.withRepositoryOperation(appIdOrName, async (appRecord) => {
      if (!/^\/[^\x00-\x1f\x7f]*$/.test(healthPath) || healthPath.length > 500) throw new Error('Health path must be a bounded absolute URL path');
      const paths = new Map(Object.entries(serviceHealthPaths));
      for (const value of paths.values()) if (!/^\/[^\x00-\x1f\x7f]*$/.test(value) || value.length > 500) throw new Error('Invalid Service readiness path');
      await this.repositories.setStage(appRecord.id, 'verifying', 'Verifying application');
      try {
        const app = await this.getApp(appRecord.id, false);
        if (!app.services.length) throw new Error('Deployment has no Services');
        if (app.services.some((service) => service.state !== 'running')) throw new Error('Every Service must be running before deployment can complete');
        const repositoryImagePrefix = `halfcloud/app-${app.id.slice(4).replaceAll('-', '')}:`;
        const services = app.services.filter((service) => service.image.startsWith(repositoryImagePrefix));
        if (!services.length) throw new Error('No Service uses a built repository image');
        for (const key of paths.keys()) {
          if (!services.some((service) => (service.serviceId === key || service.name === key) && service.ports.some((port) => port.protocol === 'tcp'))) throw new Error(`Readiness path does not identify a repository-built web Service: ${key}`);
        }
        const selected = serviceIdOrName ? await this.service(app.id, serviceIdOrName) : services.find((service) => service.ports.some((port) => port.protocol === 'tcp'));
        if (selected && !services.some((service) => service.serviceId === selected.serviceId)) throw new Error('The selected Service is not built from this repository');
        const previous = await this.repositories.getServiceUpdates(app.id);
        const updates: ServiceUpdateRecipe[] = [];
        const mismatches: string[] = [];
        for (const service of services) {
          const build = await this.repositories.getBuild(app.id, service.image);
          if (!build || build.commit !== appRecord.source?.resolvedCommit) {
            mismatches.push(`${service.name}: ${build ? `built at ${build.commit}` : 'no recorded successful build'}`);
            continue;
          }
          const saved = previous.find((recipe) => recipe.serviceId === service.serviceId);
          const path = service.ports.some((port) => port.protocol === 'tcp')
            ? paths.get(service.serviceId!) ?? paths.get(service.name) ?? (selected?.serviceId === service.serviceId ? healthPath : saved?.healthPath ?? '/')
            : null;
          updates.push({ ...build, serviceId: service.serviceId!, healthPath: path, ...(saved?.preDeployCommand ? { preDeployCommand: saved.preDeployCommand } : {}), ...(saved?.deploymentStrategy ? { deploymentStrategy: saved.deploymentStrategy } : {}) });
        }
        if (mismatches.length) throw new Error(`Build and deploy every repository Service at this commit before verification; existing Apps need a one-time verified recipe. Expected checkout commit: ${appRecord.source?.resolvedCommit}. Services needing deployment: ${mismatches.join('; ')}. Selecting one Service does not exclude the others. Refresh the repository if this is not the intended commit; stopping Services or running updateGitApp will not repair missing recipes.`);
        await Promise.all(updates.map((update) => this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath)));
        await Promise.all(updates.map((update) => this.waitForService(app.id, update.serviceId, update.imageId, update.healthPath, true)));
        await this.repositories.saveServiceUpdates(app.id, updates);
        const updated = await this.repositories.markDeployed(app.id);
        return { appId: app.id, commit: updated.source?.currentCommit, verified: true, updateRecipesSaved: updates.length,
          firstDeployment: !appRecord.source?.currentCommit,
          provider: appRecord.source?.provider ?? (/^https:\/\/github\.com\//i.test(appRecord.source?.url ?? '') ? 'github' : undefined) };
      } catch (error) {
        await this.repositories.fail(appRecord.id, 'verifying', error);
        throw error;
      }
    });
  }

  private async waitForService(
    appId: string, serviceId: string, imageId: string, healthPath: string | null,
    singleProbe = false, candidateOnly = false, checkReady?: (containerId: string) => Promise<void>, newPreview = false,
  ) {
    const service = await this.service(appId, serviceId);
    const domain = service.domains.find((candidate) => candidate.managed) ?? service.domains.find((candidate) => candidate.primary) ?? service.domains[0];
    const started = Date.now();
    let deadline = started + 30_000;
    let successes = 0;
    let lastError = 'Service did not become ready';
    let readiness: PreviewReadiness = {};
    let publicDeadline: number | undefined;
    let retryUntil: number;
    do {
      readiness = { hostname: domain?.hostname };
      try {
        const inspection = await this.docker.inspectContainer(service.id);
        readiness.containerState = inspection.state;
        readiness.containerHealth = inspection.health;
        if (inspection.healthcheck) {
          const check = inspection.healthcheck;
          deadline = started + Math.min(300_000, Math.max(30_000, check.startPeriodMs + check.intervalMs + check.timeoutMs + 5_000));
        }
        if (inspection.imageId !== imageId) throw new Error('Service is not using the expected built image');
        if (inspection.state !== 'running' || (inspection.health !== null && inspection.health !== 'healthy')) throw new Error('Service is not healthy and running');
        await checkReady?.(service.id);
        if (healthPath !== null) {
          const port = inspection.ports.find((candidate) => candidate.target.endsWith('/tcp'));
          if (!port || !domain) throw new Error('Web Service has no published port or domain');
          const response = await fetch(`http://127.0.0.1:${port.hostPort}${healthPath}`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) })
            .catch((cause: unknown) => {
              readiness.failure = readinessConnectionFailure('local', cause);
              throw new Error('Application health check could not connect', { cause });
            });
          readiness.localStatus = response.status;
          await response.body?.cancel();
          if (response.status < 200 || response.status >= 400) throw new Error(`Application health check returned HTTP ${response.status}`);
          if (!candidateOnly) {
            if (newPreview) publicDeadline ??= Date.now() + 120_000;
            const publicResponse = await fetch(`https://${domain.hostname}${healthPath}`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) })
              .catch((cause: unknown) => {
                readiness.failure = readinessConnectionFailure('public', cause);
                throw new Error('Public health check could not connect', { cause });
              });
            readiness.publicStatus = publicResponse.status;
            await publicResponse.body?.cancel();
            const protectedRoute = domain.access.type === 'basic_auth' && publicResponse.status === 401;
            if (!protectedRoute && (publicResponse.status < 200 || publicResponse.status >= 400)) throw new Error(`Public health check returned HTTP ${publicResponse.status}`);
          }
        }
        if (++successes >= (singleProbe ? 1 : 3)) return;
      } catch (error) {
        successes = 0;
        lastError = error instanceof Error ? error.message : 'Service health check failed';
        if (singleProbe) {
          if (!readiness.failure && readiness.localStatus === undefined && readiness.publicStatus === undefined) throw error;
          throw new PreviewReadinessError(service.name, service.id, lastError, readiness);
        }
      }
      retryUntil = readiness.failure?.endpoint === 'public' || readiness.publicStatus !== undefined
        ? Math.max(deadline, publicDeadline ?? 0) : deadline;
      if (Date.now() >= retryUntil) break;
      await delay(1_000);
    } while (Date.now() < retryUntil);
    throw new PreviewReadinessError(service.name, service.id, lastError, readiness);
  }
  listManagedVolumes(filter?: ManagedVolumeFilter) { return this.docker.listManagedVolumes(filter); }
  listDockerVolumes(unusedOnly?: boolean) { return this.docker.listDockerVolumes(unusedOnly); }
  inspectManagedVolume(volumeName: string) { return this.docker.inspectManagedVolume(volumeName); }
  deleteManagedVolume(volumeName: string) { return this.docker.deleteManagedVolume(volumeName); }
  deleteUnusedVolume(volumeName: string) { return this.docker.deleteUnusedVolume(volumeName); }
  diskUsage() { return this.docker.diskUsage(); }
  pruneBuildCache() { return this.docker.pruneBuildCache(); }
  async listUnusedImages() {
    const protectedIds = await this.pendingUpdateImageIds();
    const result = await this.docker.listUnusedImages();
    const images = result.images.filter(({ id }) => !protectedIds.has(id));
    return { images, totalSize: images.reduce((total, image) => total + image.size, 0) };
  }
  async pruneUnusedImages() {
    if ((await this.pendingUpdateImageIds()).size) throw new Error('Unused images cannot be pruned while an App update needs recovery');
    return this.docker.pruneUnusedImages();
  }

  private async pendingUpdateImageIds() {
    const ids = new Set<string>();
    for (const app of await this.apps.list()) {
      if (app.source?.type !== 'git') continue;
      const run = await this.repositories.getUpdateRun(app.id);
      for (const update of run?.updates ?? []) ids.add(update.imageId);
    }
    return ids;
  }
  reconcileManagedVolume(application: string, localName: string) { return this.docker.reconcileManagedVolume(application, localName); }
  repairStorageOwnership(id: string, mountTarget: string) { return this.docker.repairStorageOwnership(id, mountTarget); }
  readStorageFile(id: string, mountTarget: string, relativePath: string, maxBytes?: number) { return this.docker.readStorageFile(id, mountTarget, relativePath, maxBytes); }

  async listEnvironment(id: string) {
    const runtime = await this.docker.getContainerEnvironment(id);
    return this.environment.list(runtime.name, runtime.environment);
  }

  async listEnvironmentForAgent(id: string) {
    return { variables: serializeEnvironmentForAgent(await this.listEnvironment(id)) };
  }

  async saveEnvironmentVariable(
    id: string,
    input: { variableId?: string; name: string; value: string; protectedFromAI?: boolean },
  ) {
    return this.withEnvironmentOperation(id, () => this.saveEnvironmentVariableUnlocked(id, input));
  }

  private async saveEnvironmentVariableUnlocked(
    id: string,
    input: { variableId?: string; name: string; value: string; protectedFromAI?: boolean },
  ) {
    assertEnvironmentVariableName(input.name);
    const runtime = await this.docker.getContainerEnvironment(id);
    const previous = await this.environment.list(runtime.name, runtime.environment);
    const existing = input.variableId ? previous.find((variable) => variable.id === input.variableId) : undefined;
    if (input.variableId && !existing) throw new Error(`Environment variable ${input.variableId} was not found`);
    if (previous.some((variable) => variable.name === input.name && variable.id !== existing?.id)) {
      throw new Error(`Environment variable ${input.name} already exists`);
    }
    const now = new Date().toISOString();
    const variable: EnvironmentVariable = existing
      ? { ...existing, name: input.name, value: input.value, protectedFromAI: input.protectedFromAI ?? true, updatedAt: now }
      : { id: `env_${randomUUID()}`, serviceId: runtime.name, name: input.name, value: input.value, protectedFromAI: input.protectedFromAI ?? true, createdAt: now, updatedAt: now };
    const updated = existing ? previous.map((candidate) => candidate.id === existing.id ? variable : candidate) : [...previous, variable];
    await this.applyEnvironment(id, runtime.name, previous, updated);
    return variable;
  }

  async saveEnvironmentVariables(
    id: string,
    inputs: Array<{ id?: string; name: string; value: string; protectedFromAI: boolean }>,
  ) {
    return this.withEnvironmentOperation(id, async () => {
      const runtime = await this.docker.getContainerEnvironment(id);
      const previous = await this.environment.list(runtime.name, runtime.environment);
      const previousById = new Map(previous.map((variable) => [variable.id, variable]));
      const suppliedIds = inputs.flatMap((input) => input.id ? [input.id] : []);
      if (new Set(suppliedIds).size !== suppliedIds.length || suppliedIds.some((variableId) => !previousById.has(variableId))) {
        throw new Error('Environment changed since it was loaded; refresh and try again');
      }
      const now = new Date().toISOString();
      const updated = inputs.map((input) => {
        assertEnvironmentVariableName(input.name);
        const existing = input.id ? previousById.get(input.id) : undefined;
        return existing
          ? { ...existing, name: input.name, value: input.value, protectedFromAI: input.protectedFromAI, updatedAt: now }
          : { id: `env_${randomUUID()}`, serviceId: runtime.name, name: input.name, value: input.value, protectedFromAI: input.protectedFromAI, createdAt: now, updatedAt: now };
      });
      if (new Set(updated.map((variable) => variable.name)).size !== updated.length) throw new Error('Environment variable names must be unique');
      await this.applyEnvironment(id, runtime.name, previous, updated);
      return { variables: updated };
    });
  }

  async deleteEnvironmentVariable(id: string, variableId: string) {
    return this.withEnvironmentOperation(id, async () => {
      const runtime = await this.docker.getContainerEnvironment(id);
      const previous = await this.environment.list(runtime.name, runtime.environment);
      const variable = previous.find((candidate) => candidate.id === variableId);
      if (!variable) throw new Error(`Environment variable ${variableId} was not found`);
      const updated = previous.filter((candidate) => candidate.id !== variableId);
      const result = await this.applyEnvironment(id, runtime.name, previous, updated);
      return { ...result, variableId, deleted: true };
    });
  }

  async setEnvironmentVariableForAgent(id: string, name: string, value: string) {
    return this.withEnvironmentOperation(id, async () => {
      const variables = await this.listEnvironment(id);
      const existing = variables.find((variable) => variable.name === name);
      if (existing?.protectedFromAI) throw new Error(`${name} is protected from AI and can only be changed in the Environment interface`);
      const variable = await this.saveEnvironmentVariableUnlocked(id, { variableId: existing?.id, name, value, protectedFromAI: false });
      return { serviceId: variable.serviceId, name: variable.name, configured: true, protectedFromAI: false };
    });
  }

  async copyEnvironmentVariables(sourceId: string, targetId: string, names: string[], replaceExisting = false) {
    if (!names.length || names.length > 100 || new Set(names).size !== names.length) throw new Error('Select 1 to 100 unique environment variable names');
    names.forEach(assertEnvironmentVariableName);
    const source = await this.application(sourceId);
    const target = await this.application(targetId);
    if (!source.appId || source.appId !== target.appId) throw new Error('Environment values can only be copied between Services in the same App');
    const sourceKey = source.serviceId ?? source.name;
    const targetKey = target.serviceId ?? target.name;
    if (sourceKey === targetKey) throw new Error('Select a different target Service');
    const sourceVariables = await this.listEnvironment(sourceKey);
    const selected = names.map((name) => {
      const variable = sourceVariables.find((entry) => entry.name === name);
      if (!variable) throw new Error(`Source environment variable ${name} is not configured`);
      return variable;
    });
    return this.withEnvironmentOperation(targetKey, async () => {
      const previous = await this.listEnvironment(targetKey);
      const updated = [...previous];
      const now = new Date().toISOString();
      for (const variable of selected) {
        const existing = previous.find((entry) => entry.name === variable.name);
        if (existing && !replaceExisting) throw new Error(`${variable.name} is already configured on the target Service; use replaceExisting only when the user requests replacement`);
        const copied = { ...variable, id: existing?.id ?? `env_${randomUUID()}`, serviceId: targetKey,
          protectedFromAI: variable.protectedFromAI || Boolean(existing?.protectedFromAI), createdAt: existing?.createdAt ?? now, updatedAt: now };
        if (existing) updated[updated.findIndex((entry) => entry.id === existing.id)] = copied;
        else updated.push(copied);
      }
      await this.applyEnvironment(targetKey, targetKey, previous, updated);
      return { sourceServiceId: sourceKey, serviceId: targetKey, variables: selected.map(({ name }) => ({ name, configured: true })) };
    });
  }

  private async withEnvironmentOperation<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const serviceId = (await this.docker.getContainerEnvironment(id)).name;
    const previous = this.environmentOperations.get(serviceId);
    let resolve!: () => void;
    const settled = new Promise<void>((done) => { resolve = done; });
    this.environmentOperations.set(serviceId, settled);
    try {
      await previous;
      return await operation();
    } finally {
      if (this.environmentOperations.get(serviceId) === settled) this.environmentOperations.delete(serviceId);
      resolve();
    }
  }

  async requestEnvironmentVariable(id: string, name: string, description?: string, additionalTargets: EnvironmentTarget[] = []) {
    if (additionalTargets.length > 19) throw new Error('An environment request supports at most 20 targets');
    const application = await this.application(id);
    const serviceId = application.serviceId ?? application.name;
    const targets: EnvironmentTarget[] = [];
    for (const target of additionalTargets) {
      const targetApplication = await this.application(target.serviceId);
      if (targetApplication.appId !== application.appId) throw new Error('Shared environment values can only target Services in the same App');
      targets.push({ serviceId: targetApplication.serviceId ?? targetApplication.name, name: target.name });
    }
    const request = await this.environment.createRequest(serviceId, name, description, targets, application.appId);
    return {
      requestId: request.id,
      appId: request.appId,
      serviceId: request.serviceId,
      name: request.name,
      targets: environmentRequestTargets(request),
      description: request.description,
      status: request.status,
    };
  }

  async generateEnvironmentSecret(id: string, name: string, additionalTargets: EnvironmentTarget[] = [], bytes = 32, replaceExisting = false, encoding: 'base64url' | 'hex' = 'base64url') {
    if (!Number.isInteger(bytes) || bytes < 16 || bytes > 128) throw new Error('Generated secret size must be between 16 and 128 bytes');
    if (encoding !== 'base64url' && encoding !== 'hex') throw new Error('Generated secret encoding must be base64url or hex');
    if (!replaceExisting) {
      for (const target of [{ serviceId: id, name }, ...additionalTargets]) {
        const existing = (await this.listEnvironment(target.serviceId)).find((variable) => variable.name === target.name);
        if (existing) {
          throw new Error(`${target.name} is already configured. The user can retrieve it from the Service's Environment table by selecting Show. Set replaceExisting only if the user explicitly requests a new value.`);
        }
      }
    }
    const request = await this.requestEnvironmentVariable(id, name, 'Generated securely by HalfCloud', additionalTargets);
    const result = await this.completeEnvironmentRequest(id, request.requestId, randomBytes(bytes).toString(encoding), true);
    return {
      ...result,
      valueLocation: `Open the Service's Environment table, find ${name}, and select Show.`,
    };
  }

  async completeEnvironmentRequest(id: string, requestId: string, value: string, protectedFromAI = true) {
    const application = await this.application(id);
    const serviceKey = application.serviceId ?? application.name;
    const request = await this.environment.getRequest(serviceKey, requestId);
    if (request.status !== 'pending') throw new Error(`Environment request ${requestId} is ${request.status}`);
    if (request.appId && request.appId !== application.appId) throw new Error('Environment request does not belong to this App');

    const grouped = new Map<string, { names: string[] }>();
    for (const target of environmentRequestTargets(request)) {
      assertEnvironmentVariableName(target.name);
      const targetApplication = await this.application(target.serviceId);
      if (targetApplication.appId !== application.appId) throw new Error('Shared environment values can only target Services in the same App');
      const targetServiceId = targetApplication.serviceId ?? targetApplication.name;
      const group = grouped.get(targetServiceId) ?? { names: [] };
      if (!group.names.includes(target.name)) group.names.push(target.name);
      grouped.set(targetServiceId, group);
    }

    const changes: Array<{ serviceId: string; previous: EnvironmentVariable[]; updated: EnvironmentVariable[] }> = [];
    const now = new Date().toISOString();
    for (const [targetServiceId, group] of grouped) {
      const runtime = await this.docker.getContainerEnvironment(targetServiceId);
      const previous = await this.environment.list(runtime.name, runtime.environment);
      const byName = new Map(previous.map((variable) => [variable.name, variable]));
      const updated = [...previous];
      for (const name of group.names) {
        const existing = byName.get(name);
        const variable: EnvironmentVariable = existing
          ? { ...existing, value, protectedFromAI, updatedAt: now }
          : { id: `env_${randomUUID()}`, serviceId: runtime.name, name, value, protectedFromAI, createdAt: now, updatedAt: now };
        if (existing) updated[updated.findIndex((candidate) => candidate.id === existing.id)] = variable;
        else updated.push(variable);
      }
      changes.push({ serviceId: targetServiceId, previous, updated });
    }

    const applied: typeof changes = [];
    try {
      for (const change of changes) {
        await this.applyEnvironment(change.serviceId, change.serviceId, change.previous, change.updated);
        applied.push(change);
      }
    } catch (error) {
      for (const change of applied.reverse()) {
        await this.applyEnvironment(change.serviceId, change.serviceId, change.updated, change.previous).catch(() => undefined);
      }
      throw error;
    }

    const completed = await this.environment.setRequestStatus(serviceKey, requestId, 'completed');
    return {
      requestId: completed.id,
      serviceId: completed.serviceId,
      name: completed.name,
      targets: environmentRequestTargets(completed).map((target) => ({ ...target, configured: true })),
      status: completed.status,
      protectedFromAI,
    };
  }

  async inspectContainerForAgent(id: string) {
    return { ...(await this.docker.inspectContainer(id)), environment: (await this.listEnvironmentForAgent(id)).variables };
  }

  async createContainer(input: CreateContainerInput, onProgress?: (progress: DeploymentProgress) => void) {
    this.assertAppNotUpdating(input.appId);
    const hasPublicTcpPort = Object.values(input.ports).some((target) => !target.includes('/') || target.endsWith('/tcp'));
    if (input.hostname && !hasPublicTcpPort) throw new Error('A hostname requires a published TCP port');
    const managedHostname = hasPublicTcpPort ? this.defaultHostname(input.publicName) : undefined;
    const customHostname = input.hostname ? normalizeHostname(input.hostname) : undefined;
    if (customHostname) await this.assertHostnameAvailable(customHostname);
    const result = await this.docker.createContainer({ ...input, hostname: managedHostname }, onProgress);
    try {
      onProgress?.({ phase: 'activity', label: 'Configuring application access' });
      await this.environment.initialize(input.serviceId, input.environment ?? {}, false);
      const serviceDomains = managedHostname ? await this.domains.initialize(input.serviceId, managedHostname, customHostname) : [];
      await this.syncRoutes();
      const primary = serviceDomains.find((domain) => domain.primary);
      return { ...result, domains: serviceDomains, ...(primary ? { hostname: primary.hostname, url: `https://${primary.hostname}` } : {}) };
    } catch (error) {
      await this.docker.deleteContainer(result.id).catch(() => undefined);
      throw error;
    }
  }

  async startContainer(id: string) {
    await this.assertServiceNotUpdating(id);
    const result = await this.docker.startContainer(id);
    await this.syncRoutes();
    return result;
  }

  async stopContainer(id: string) {
    await this.assertServiceNotUpdating(id);
    const result = await this.docker.stopContainer(id);
    await this.syncRoutes();
    return result;
  }

  async restartContainer(id: string) {
    await this.assertServiceNotUpdating(id);
    const result = await this.docker.restartContainer(id);
    await this.syncRoutes();
    return result;
  }

  async deleteContainer(id: string) {
    const service = await this.application(id);
    const remove = async () => {
      await this.assertServiceNotUpdating(service.id);
      const updates = service.appId && service.serviceId && (await this.apps.get(service.appId)).source
        ? await this.repositories.getServiceUpdates(service.appId) : [];
      const remaining = updates.filter((recipe) => recipe.serviceId !== service.serviceId);
      if (remaining.length !== updates.length) await this.repositories.saveServiceUpdates(service.appId!, remaining);
      try {
        const result = await this.docker.deleteContainer(service.id);
        await this.syncRoutes();
        return result;
      } catch (error) {
        if (remaining.length !== updates.length && (await this.docker.listContainers(false)).some((container) => container.id === service.id)) {
          await this.repositories.saveServiceUpdates(service.appId!, updates);
        }
        throw error;
      }
    };
    const app = service.appId ? await this.apps.get(service.appId) : undefined;
    return app?.source ? this.withRepositoryOperation(app.id, remove) : remove();
  }

  private queueRouteOperation(operation: () => Promise<void>) {
    const pending = this.routeOperation.then(operation);
    this.routeOperation = pending.catch(() => undefined);
    return pending;
  }

  private setDeploymentRoutes(appId: string, routes: Map<string, string> | undefined) {
    return this.queueRouteOperation(async () => {
      if (routes) this.deploymentRoutes.set(appId, routes);
      else this.deploymentRoutes.delete(appId);
      await this.loadRoutes();
    });
  }

  syncRoutes() { return this.queueRouteOperation(() => this.loadRoutes()); }

  private async loadRoutes() {
    const containers: Array<{ id: string; appId?: string; serviceId?: string; name: string; hostname?: string; state: string; ports: Array<{ host: number; protocol: string }> }> = await this.docker.listContainers(false);
    for (const [appId, routes] of this.deploymentRoutes) {
      for (const [serviceId, containerId] of routes) {
        const inspection = await this.docker.inspectContainer(containerId);
        if (inspection.appId !== appId || inspection.serviceId !== serviceId) throw new Error('Deployment route container identity does not match');
        const previous = { id: containerId, appId, serviceId, name: inspection.name, state: inspection.state,
          ports: inspection.ports.map((port) => ({ host: Number(port.hostPort), protocol: port.target.split('/')[1]! })) };
        const index = containers.findIndex((container) => container.appId === appId && container.serviceId === serviceId);
        if (index === -1) containers.push(previous);
        else containers[index] = previous;
      }
    }
    const [applications, redirects] = await Promise.all([
      Promise.all(containers.map(async (container) => ({
        ...container,
        domains: await this.domains.get(container.serviceId ?? container.name, container.hostname),
      }))),
      this.redirects.list(),
    ]);
    await this.caddy.sync(applications, redirects);
  }

  listRedirects() {
    return this.redirects.list();
  }

  async addRedirect(hostname: string, targetHostname: string) {
    const source = normalizeHostname(hostname);
    await this.assertHostnameAvailable(source);
    const redirect = await this.redirects.add(source, targetHostname);
    try {
      await this.syncRoutes();
      return redirect;
    } catch (error) {
      await this.redirects.remove(source);
      throw error;
    }
  }

  async removeRedirect(hostname: string) {
    const previous = await this.redirects.list();
    const redirect = await this.redirects.remove(hostname);
    try {
      await this.syncRoutes();
      return redirect;
    } catch (error) {
      await this.redirects.replace(previous);
      throw error;
    }
  }

  async listDomains(id: string) {
    const application = await this.application(id);
    return this.domains.withReadiness(await this.domains.get(application.serviceId ?? application.name, application.hostname));
  }

  async addDomain(id: string, hostname: string) {
    const application = await this.application(id, true);
    const normalized = normalizeHostname(hostname);
    await this.assertHostnameAvailable(normalized, application.serviceId ?? application.name);
    return this.mutateDomains(application, (name, legacy) => this.domains.add(name, legacy, normalized));
  }

  async removeDomain(id: string, hostname: string, allowManaged = false) {
    const application = await this.application(id, true);
    return this.mutateDomains(application, (name, legacy) => this.domains.remove(name, legacy, hostname, allowManaged));
  }

  async setPrimaryDomain(id: string, hostname: string) {
    const application = await this.application(id, true);
    return this.mutateDomains(application, (name, legacy) => this.domains.setPrimary(name, legacy, hostname));
  }

  async inspectRouteAccess(routeId: string) {
    const { domain } = await this.route(routeId);
    return domain.access.type === 'basic_auth'
      ? { type: 'basic_auth' as const, username: domain.access.username }
      : { type: 'public' as const };
  }

  async requestBasicAuthSetup(routeId: string) {
    return this.requestBasicAuth(routeId, 'setup');
  }

  async requestBasicAuthPasswordChange(routeId: string) {
    return this.requestBasicAuth(routeId, 'change');
  }

  async completeBasicAuthRequest(routeId: string, requestId: string, username: string, password: string) {
    assertBasicAuthUsername(username);
    assertBasicAuthPassword(password);
    const located = await this.route(routeId);
    const serviceKey = located.application.serviceId ?? located.application.name;
    const request = await this.accessRequests.get(serviceKey, requestId);
    if (request.routeId !== routeId || request.status !== 'pending') throw new Error('Basic Auth request is no longer pending');
    if (request.operation === 'setup' && located.domain.access.type !== 'public') throw new Error('Route is already password protected');
    if (request.operation === 'change' && located.domain.access.type !== 'basic_auth') throw new Error('Route is not password protected');

    const passwordHash = await this.hashPassword(password);
    const updated = located.domains.map((domain) => domain.id === routeId
      ? { ...domain, access: { type: 'basic_auth' as const, username, passwordHash } }
      : domain);
    await this.replaceRouteAccess(serviceKey, located.domains, updated);
    await this.accessRequests.complete(serviceKey, requestId);
    return { success: true, requestId, routeId, access: 'basic_auth' as const, username, status: 'completed' as const };
  }

  async removeRouteProtection(routeId: string) {
    const located = await this.route(routeId);
    if (located.domain.access.type === 'public') return { success: true, routeId, access: 'public' as const };
    const updated = located.domains.map((domain) => domain.id === routeId
      ? { ...domain, access: { type: 'public' as const } }
      : domain);
    await this.replaceRouteAccess(located.application.serviceId ?? located.application.name, located.domains, updated);
    return { success: true, routeId, access: 'public' as const };
  }

  private async mutateDomains(
    application: { name: string; serviceId?: string; hostname?: string },
    mutate: (name: string, legacyHostname?: string) => Promise<ServiceDomain[]>,
  ) {
    const serviceKey = application.serviceId ?? application.name;
    await this.assertServiceNotUpdating(serviceKey);
    const previous = await this.domains.get(serviceKey, application.hostname);
    const updated = await mutate(serviceKey, application.hostname);
    try {
      await this.syncRoutes();
      return this.domains.withReadiness(updated);
    } catch (error) {
      await this.domains.replace(serviceKey, previous);
      throw error;
    }
  }

  private async requestBasicAuth(routeId: string, operation: 'setup' | 'change') {
    const located = await this.route(routeId);
    if (operation === 'setup' && located.domain.access.type !== 'public') throw new Error('Route is already password protected');
    if (operation === 'change' && located.domain.access.type !== 'basic_auth') throw new Error('Route is not password protected');
    const readiness = (await this.domains.withReadiness([located.domain]))[0]!;
    if (!readiness.httpsReady) throw new Error('Password protection requires working HTTPS for this route');
    const request = await this.accessRequests.create(located.application.serviceId ?? located.application.name, routeId, operation);
    return {
      requestId: request.id,
      routeId,
      hostname: located.domain.hostname,
      operation,
      status: request.status,
    };
  }

  private async route(routeId: string) {
    const matches: Array<{ application: { name: string; serviceId?: string; hostname?: string }; domain: ServiceDomain; domains: ServiceDomain[] }> = [];
    for (const application of await this.docker.listContainers(false)) {
      const domains = await this.domains.get(application.serviceId ?? application.name, application.hostname);
      const domain = domains.find((candidate) => candidate.id === routeId);
      if (domain) matches.push({ application, domain, domains });
    }
    if (!matches.length) throw new Error(`HTTP route ${routeId} was not found`);
    if (matches.length > 1) throw new Error(`HTTP route ${routeId} is not unique`);
    return matches[0]!;
  }

  private async replaceRouteAccess(application: string, previous: ServiceDomain[], updated: ServiceDomain[]) {
    await this.assertServiceNotUpdating(application);
    await this.domains.replace(application, updated);
    try {
      await this.syncRoutes();
    } catch (error) {
      await this.domains.replace(application, previous);
      await this.syncRoutes().catch(() => undefined);
      throw error;
    }
  }

  private async application(id: string, requirePublic = false) {
    const containers = await this.docker.listContainers(false);
    const matches = containers.filter((container) => container.id === id || container.id.startsWith(id) || container.serviceId === id || container.runtimeName === id || container.name === id);
    if (!matches.length) throw new Error(`Managed application ${id} was not found`);
    if (matches.length > 1) throw new Error(`Application id ${id} is ambiguous; use the exact name or full id`);
    const application = matches[0]!;
    if (requirePublic && !application.ports.some((port) => port.protocol === 'tcp')) throw new Error(`${application.name} does not have a published TCP port`);
    return application;
  }

  private async applyEnvironment(id: string, serviceId: string, previous: EnvironmentVariable[], updated: EnvironmentVariable[]) {
    await this.assertServiceNotUpdating(serviceId);
    await this.environment.replaceVariables(serviceId, updated);
    try {
      const result = await this.docker.replaceContainerEnvironment(id, Object.fromEntries(updated.map((variable) => [variable.name, variable.value])));
      await this.syncRoutes();
      return result;
    } catch (error) {
      await this.environment.replaceVariables(serviceId, previous);
      throw error;
    }
  }

  private async assertHostnameAvailable(hostname: string, exceptApplication?: string) {
    for (const application of await this.docker.listContainers(false)) {
      const serviceKey = application.serviceId ?? application.name;
      if (serviceKey === exceptApplication) continue;
      const domains = await this.domains.get(serviceKey, application.hostname);
      if (domains.some((domain) => domain.hostname === hostname)) throw new HostnameConflictError(`${hostname} is already attached to ${application.name}`);
    }
    if ((await this.redirects.list()).some((redirect) => redirect.hostname === hostname)) throw new HostnameConflictError(`${hostname} already has a redirect`);
    if (hostname === process.env.HALFCLOUD_HOSTNAME?.toLowerCase()) throw new HostnameConflictError(`${hostname} is reserved for HalfCloud`);
  }

  private previewHostnameLabel(value: string, limit: number, fallback: string) {
    const label = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '')
      .slice(0, limit).replace(/-+$/, '');
    // nip.io also recognizes hyphenated IPv4 addresses earlier in the hostname.
    return (/(?:^|-)\d{1,3}(?:-\d{1,3}){3}(?:-|$)/.test(label)
      ? label.replace(/(?<=\d)-(?=\d)/g, 'x') : label) || fallback;
  }

  private defaultHostname(name: string) {
    const domain = process.env.HALFCLOUD_BASE_DOMAIN;
    if (!domain) throw new Error('HALFCLOUD_BASE_DOMAIN is required to expose applications');
    const label = name.toLowerCase();
    // nip.io can read a trailing numeric suffix as the first IPv4 octet.
    const safeLabel = /\.nip\.io\.?$/i.test(domain) && /\d$/.test(label)
      ? `${label.slice(0, 59).replace(/-+$/, '')}-app` : label;
    return `${safeLabel}.${domain}`;
  }

  private async createServiceRecord(appId: string, input: Omit<CreateContainerInput, 'appId' | 'serviceId' | 'serviceName' | 'publicName' | 'name' | 'start'> & { name: string }, onProgress?: (progress: DeploymentProgress) => void) {
    const serviceId = `service_${randomUUID()}`;
    const runtimeName = `hc_${appId.slice(4, 12)}_${serviceId.slice(8, 16)}`;
    const app = await this.apps.get(appId);
    const existingServices = (await this.listContainers(false)).filter((service) => service.appId === appId);
    const appSlug = app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || app.id.slice(4, 12);
    const publicName = existingServices.length ? `${appSlug}-${input.name}`.slice(0, 63).replace(/-$/, '') : appSlug.slice(0, 63);
    return this.createContainer({ ...input, appId, serviceId, serviceName: input.name, publicName, name: runtimeName, start: false }, onProgress);
  }

  private serviceName(value: string) {
    const name = value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new Error('Service names must use lowercase letters, numbers, and hyphens');
    return name;
  }

  private async appAction(idOrName: string, action: (serviceId: string) => Promise<unknown>, applies = (_state: string) => true) {
    const app = await this.getApp(idOrName, false);
    this.assertAppNotUpdating(app.id);
    const results = [];
    for (const service of app.services) if (applies(service.state)) results.push(await action(service.id));
    return { appId: app.id, services: results };
  }

  private assertAppNotUpdating(appId: string) {
    if (this.updatingApps.has(appId)) {
      const message = 'An App update or its recovery is in progress; wait before changing its Services or configuration';
      throw new AppBusyError(message);
    }
  }

  private async assertServiceNotUpdating(id: string) {
    if (!this.updatingApps.size) return;
    const service = await this.application(id);
    this.assertAppNotUpdating(service.appId!);
  }
}
