import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { AppStore } from '../dist/backend/apps.js';
import { ApplicationService } from '../dist/backend/applications.js';
import { DomainStore } from '../dist/backend/domains.js';
import { EnvironmentStore } from '../dist/backend/environment.js';
import { RepositoryService } from '../dist/backend/repositories.js';
import { RouteAccessRequestStore } from '../dist/backend/route-access.js';

const currentCommit = 'a'.repeat(40);
const nextCommit = 'b'.repeat(40);
const secret = 'runtime-only-secret';
const recipes = [
  { contextPath: 'web', dockerfilePath: 'Dockerfile', dockerfileContent: 'FROM node:22\nCMD ["node", "web.mjs"]\n', dockerignoreContent: 'node_modules\n' },
  { contextPath: 'worker', dockerfilePath: 'Dockerfile.worker', dockerfileContent: 'FROM node:22\nCMD ["node", "worker.mjs"]\n', dockerignoreContent: 'cache\n' },
];

function assertSafeResult(result) {
  assert.doesNotMatch(JSON.stringify(result), /dockerfile|dockerignore|FROM node|runtime-only-secret/i);
}

async function fixture(t, { verify = true } = {}) {
  const previousBaseDomain = process.env.HALFCLOUD_BASE_DOMAIN;
  process.env.HALFCLOUD_BASE_DOMAIN = 'example.com';
  t.after(() => {
    if (previousBaseDomain === undefined) delete process.env.HALFCLOUD_BASE_DOMAIN;
    else process.env.HALFCLOUD_BASE_DOMAIN = previousBaseDomain;
  });
  const directory = await mkdtemp(path.join(tmpdir(), 'halfcloud-application-updates-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const events = [];
  const apps = new AppStore(directory);
  const app = await apps.create('Two Services', {
    source: { type: 'git', url: 'https://github.com/example/project', branch: 'main', resolvedCommit: currentCommit },
  });
  const repositoriesDir = path.join(directory, 'repositories');
  const checkout = path.join(repositoriesDir, app.id, 'repository');
  for (const recipe of recipes) {
    const context = path.join(checkout, recipe.contextPath);
    await mkdir(context, { recursive: true });
    await writeFile(path.join(context, recipe.dockerfilePath), recipe.dockerfileContent);
    await writeFile(path.join(context, '.dockerignore'), recipe.dockerignoreContent);
    await writeFile(path.join(context, `${recipe.contextPath}.mjs`), 'console.log("ready");\n');
    await writeFile(path.join(context, '.env'), `API_KEY=${secret}\n`);
  }
  const git = t.mock.fn(async (args) => {
    if (!args.includes('ls-tree') && !args.includes('ls-files')) {
      events.push(args.includes('rev-parse') ? 'git:commit' : args.includes('fetch') ? 'git:fetch' : 'git:checkout');
    }
    return { stdout: args.includes('rev-parse') ? `${nextCommit}\n` : '', stderr: '' };
  });
  const resolveHost = async () => [{ address: '8.8.8.8' }];
  const repositories = new RepositoryService(apps, repositoriesDir, resolveHost, git);
  const domains = new DomainStore(directory);
  t.mock.method(domains, 'withReadiness', async (stored) => stored);
  const environment = new EnvironmentStore(directory);
  const runtime = {
    services: [],
    builds: new Map(),
    backups: new Map(),
    buildInputs: [],
    async buildImage(input) {
      events.push(`build:${input.recipe.contextPath}`);
      assert.equal(await readFile(path.join(input.context, input.dockerfile), 'utf8'), input.recipe.dockerfileContent);
      assert.equal(await readFile(path.join(input.context, '.dockerignore'), 'utf8'), input.recipe.dockerignoreContent);
      assert.ok(!input.entries.includes('.env'));
      this.buildInputs.push(input);
      const imageId = `sha256:${createHash('sha256').update(input.image).digest('hex')}`;
      this.builds.set(input.image, imageId);
      return { image: input.image, imageId, logs: '' };
    },
    async createContainer(input) {
      const service = {
        id: `container-${this.services.length + 1}`, appId: input.appId, serviceId: input.serviceId,
        name: input.serviceName, runtimeName: input.name, image: input.image, hostname: input.hostname,
        mounts: { volumes: input.volumes ?? {}, sharedVolumes: input.sharedVolumes ?? {} },
        state: input.start === false ? 'exited' : 'running', status: 'Created',
        ports: Object.entries(input.ports).map(([host, target]) => ({ host: Number(host), container: Number(target), protocol: 'tcp' })),
        internalPorts: [], cpuPercent: 0, memoryUsed: 0, memoryLimit: 0,
      };
      this.services.push(service);
      return { id: service.id, name: service.name, running: service.state === 'running', steps: [] };
    },
    async listContainers() { return structuredClone(this.services); },
    async getContainerEnvironment(id) {
      const service = this.services.find((candidate) => candidate.id === id || candidate.serviceId === id);
      return { name: service.serviceId, environment: { API_KEY: secret } };
    },
    async getContainerCopyConfiguration(id) {
      const service = this.services.find((candidate) => candidate.id === id);
      return { image: service.image, ...service.mounts };
    },
    async startContainer(id) {
      this.services.find((service) => service.id === id).state = 'running';
      return { containerId: id, state: 'running' };
    },
    async deleteContainer(id) {
      this.services = this.services.filter((service) => service.id !== id);
      return { containerId: id, deleted: true };
    },
    async inspectContainer(id) {
      const service = this.services.find((candidate) => candidate.id === id) ?? [...this.backups.values()].find((backup) => backup.previous?.id === id)?.previous;
      assert.ok(service, `Unknown container ${id}`);
      return { ...service, imageId: this.builds.get(service.image), health: null, ports: service.ports.map((port) => ({ hostPort: port.host, target: `${port.container}/tcp` })) };
    },
    async listUnusedImages() { return { images: [], totalSize: 0 }; },
    async pruneUnusedImages() { return { deleted: 0, spaceReclaimed: 0 }; },
    async assertImageIdentity() {},
    async getImageStartupConfiguration(imageId) {
      return { references: [...this.builds].filter(([, id]) => id === imageId).map(([image]) => image), entrypoint: [], command: [], environment: [] };
    },
    async hasContainerReplacements(appId) { return [...this.backups.values()].some((backup) => backup.appId === appId); },
    async activateStagedContainer(id) { events.push(`activate:${this.services.find((service) => service.id === id).name}`); },
    async beginContainerImageReplacement(id, image, staged = false) {
      const index = this.services.findIndex((service) => service.id === id);
      assert.notEqual(index, -1);
      const previous = structuredClone(this.services[index]);
      assert.ok(!this.backups.has(previous.serviceId));
      assert.ok(this.builds.has(image));
      events.push(`${staged ? 'stage' : 'swap'}:${previous.name}`);
      const replacement = { ...previous, id: `${id}-replacement`, image,
        ...(staged ? { state: 'exited', ports: previous.ports.map((port) => ({ ...port, host: port.host + 100 })) } : {}) };
      this.services[index] = replacement;
      const transaction = {
        containerId: replacement.id, name: replacement.runtimeName, state: replacement.state,
        commit: async () => {
          events.push(`cleanup:${previous.name}`);
          this.backups.delete(previous.serviceId);
        },
        rollback: async () => {
          events.push(`rollback:${previous.name}`);
          this.services[index] = previous;
          this.backups.delete(previous.serviceId);
        },
      };
      this.backups.set(previous.serviceId, { appId: previous.appId, previous, transaction });
      return transaction;
    },
    async recoverContainerReplacements(plan = new Map(), appId) {
      events.push([...plan.get(app.id)?.values() ?? []].some(({ action }) => action === 'commit') ? 'recover:forward' : 'recover:rollback');
      for (const [serviceId, backup] of [...this.backups]) {
        if (appId && backup.appId !== appId) continue;
        const action = plan.get(backup.appId)?.get(serviceId)?.action ?? 'rollback';
        if (action === 'defer' || action === 'check') continue;
        await backup.transaction[action === 'commit' ? 'commit' : 'rollback']();
      }
      return [];
    },
    async restoreMissingStandaloneReplacements() {},
    async recreateMissingContainerReplacement() {},
  };
  const caddy = { sync: t.mock.fn(async () => { events.push('routes'); }) };
  const makeApplications = (store = apps, repositoryService = repositories) => new ApplicationService(
    runtime, caddy, domains, environment, new RouteAccessRequestStore(directory), async () => 'hash', store, repositoryService,
  );
  const applications = makeApplications();
  t.mock.method(applications, 'drainDeployment', async () => { events.push('drain'); });
  const wait = t.mock.method(applications, 'waitForService', async (appId, serviceId, imageId, healthPath, singleProbe = false) => {
    const service = await applications.service(appId, serviceId);
    assert.equal((await runtime.inspectContainer(service.id)).imageId, imageId);
    assert.equal(healthPath, service.name === 'web' ? '/ready' : null);
    events.push(`${singleProbe ? 'probe' : 'health'}:${service.name}`);
  });
  const built = [];
  for (const recipe of recipes) {
    const result = await applications.buildRepositoryImage(app.id, recipe.contextPath, recipe.dockerfilePath);
    const input = runtime.buildInputs.at(-1);
    assert.notEqual(input.context, path.join(checkout, recipe.contextPath));
    await assert.rejects(stat(input.context), { code: 'ENOENT' });
    assertSafeResult(result);
    built.push(result);
    await applications.addService(app.id, {
      name: recipe.contextPath, image: result.image,
      ports: recipe.contextPath === 'web' ? { 10001: '3000' } : {}, environment: { API_KEY: secret },
    });
  }
  await applications.addService(app.id, { name: 'redis', image: 'redis:7', ports: {} });
  await applications.startApp(app.id);
  if (verify) await applications.verifyGitDeployment(app.id, 'web', '/ready');
  const previousUpdates = await repositories.getServiceUpdates(app.id);
  const previousServices = structuredClone(runtime.services);
  for (const method of ['recordBuild', 'saveServiceUpdates', 'saveUpdateRun', 'clearUpdateRun']) {
    const original = repositories[method].bind(repositories);
    t.mock.method(repositories, method, async (...args) => {
      const result = await original(...args);
      events.push(method === 'saveUpdateRun' ? `journal:${args[1].phase}` : method === 'recordBuild' ? `record:${args[1].recipe.contextPath}` : method);
      return result;
    });
  }
  events.length = 0;
  runtime.buildInputs.length = 0;
  wait.mock.resetCalls();
  caddy.sync.mock.resetCalls();
  return { directory, repositoriesDir, checkout, apps, app, repositories, runtime, domains, environment, applications, makeApplications, git, resolveHost, events, built, previousUpdates, previousServices, caddy, wait };
}

async function previewFixture(t) {
  const f = await fixture(t);
  const { runtime, applications, repositories, repositoriesDir, apps, app, events } = f;
  const [web, worker, db] = runtime.services;
  const dbImage = `sha256:${'d'.repeat(64)}`;
  runtime.builds.set(db.image, dbImage);
  runtime.builds.set(dbImage, dbImage);
  db.mounts.sharedVolumes.production = '/data';
  worker.mounts.sharedVolumes.production = '/queue';
  await applications.configureServiceUpdateCommand(app.id, 'web', ['migrate']);
  const input = { name: 'PR', sourceAppId: app.id, services: [
    { serviceId: web.serviceId, environment: { BASE_URL: '{{url:web}}', DB: 'redis://:{{secret:db}}@redis' } },
    { serviceId: db.serviceId, environment: { PASSWORD: '{{secret:db}}' } },
  ], seed: { serviceId: web.serviceId, command: ['seed'] } };
  const summary = await applications.saveForkRecipe(input);
  assertSafeResult(summary);
  assert.deepEqual(summary.services, ['redis', 'web']);
  t.after(() => applications.forkRecipes.close());
  const recipe = applications.forkRecipes.get(summary.id);
  t.mock.method(repositories, 'cloneFork', async (id) => {
    const { source } = await apps.get(id);
    for (const name of ['web', 'worker']) {
      const context = path.join(repositoriesDir, id, 'repository', name);
      await mkdir(context, { recursive: true });
      await writeFile(path.join(context, 'index.js'), source.branch);
    }
    return apps.update(id, { source: { ...source, resolvedCommit: currentCommit } });
  });
  const created = [];
  const create = runtime.createContainer.bind(runtime);
  runtime.createContainer = async (options) => {
    created.push(options);
    return create(options);
  };
  runtime.withAvailablePorts = (targets, create) => create(Object.fromEntries(targets.map((target, i) => [11000 + i, target.split('/')[0]])));
  runtime.runServiceInitializationCommand = async (id, [command], network) => {
    const service = runtime.services.find((s) => s.id === id);
    assert.notEqual(service.appId, app.id);
    assert.equal(service.name, 'web');
    assert.equal(network, 'app');
    assert.equal(runtime.services.find((s) => s.appId === service.appId && s.name === 'redis').state, 'running');
    if (command === 'seed') assert.equal(service.state, 'exited');
    events.push(command);
  };
  runtime.deleteAppNetwork = t.mock.fn(async () => {});
  runtime.removeForkContainers = t.mock.fn(async (id) => { runtime.services = runtime.services.filter((s) => s.appId !== id); });
  runtime.removeForkFiles = t.mock.fn(async () => {});
  runtime.listManagedVolumes = async () => [{ name: 'production', appId: app.id, application: db.serviceId }];
  runtime.deleteManagedVolume = t.mock.fn(async () => {});
  return { ...f, input, recipe, created, worker };
}

test('branch previews reuse saved builds, isolate storage and environment, and only seed once across pushes', async (t) => {
  const { applications, recipe: originalRecipe, app, events, runtime, created, apps, environment, repositories } = await previewFixture(t);
  process.env.HALFCLOUD_BASE_DOMAIN = '31.97.32.14.nip.io';
  const { token } = applications.forkRecipes.issueToken(originalRecipe.id);
  const setup = applications.forkRecipes.setSeedPreparation(originalRecipe.id, [['prepare-schema']]);
  assert.equal(setup.seedService, 'web');
  assert.equal(setup.preparationSteps, 1);
  const recipe = applications.forkRecipes.authenticate(`Bearer ${token}`);
  assert.deepEqual(recipe.seed.command, originalRecipe.seed.command);
  const initial = structuredClone(runtime.services);
  const branch = 'feature/checkout';
  const first = applications.deployFork(recipe, branch);
  await assert.rejects(applications.deployFork(recipe, branch), /already deploying/);
  const preview = await first;
  assertSafeResult(preview);
  assert.equal(preview.created, true);
  assert.equal(Date.parse(preview.expiresAt) - Date.parse((await apps.get(preview.appId)).deployment.updatedAt) >= 86_399_000, true);
  assert.equal(preview.commit, currentCommit);
  assert.equal((await apps.get(preview.appId)).source.branch, branch);
  assert.deepEqual(created.map((s) => s.serviceName), ['redis', 'web']);
  const [db, web] = created;
  assert.deepEqual(db.namedVolumes, { 'data-0': '/data' });
  assert.deepEqual(db.sharedVolumes, {});
  assert.equal(web.environment.BASE_URL, preview.urls[0]);
  assert.deepEqual(preview.urls, ['https://feature-checkout.projectx.31.97.32.14.nip.io']);
  assert.equal(web.environment.DB, `redis://:${db.environment.PASSWORD}@redis`);
  assert.ok(!web.environment.API_KEY);
  assert.ok((await environment.list(web.serviceId)).every((variable) => variable.protectedFromAI));
  assert.equal(web.ports[11000], '3000');
  assert.notEqual(web.serviceId, initial[0].serviceId);
  assert.deepEqual(events.filter((event) => ['migrate', 'prepare-schema', 'seed'].includes(event)), ['migrate', 'prepare-schema', 'seed']);
  assert.equal((await repositories.getServiceUpdates(preview.appId))[0].healthPath, '/ready');
  await apps.renameApp(preview.appId, 'Renamed preview');
  const updated = await applications.deployFork(recipe, branch);
  assert.equal(updated.appId, preview.appId);
  assert.equal(updated.commit, nextCommit);
  assert.equal(updated.created, false);
  assert.equal(applications.forkRecipes.setLifetime(recipe.id, 48).ttlHours, 48);
  const renewed = await applications.deployFork(recipe, branch);
  assert.equal(renewed.updated, false);
  assert.ok(renewed.expiresAt > updated.expiresAt);
  assert.equal((await apps.get(preview.appId)).fork.ttlHours, 48);
  assert.ok(Date.parse(renewed.expiresAt) - Date.now() >= 172_799_000);
  assert.deepEqual(events.filter((event) => ['migrate', 'prepare-schema', 'seed'].includes(event)), ['migrate', 'prepare-schema', 'seed', 'migrate']);
  assert.deepEqual(runtime.services.filter((s) => s.appId === app.id), initial);
  assert.equal((await apps.get(app.id)).source.currentCommit, currentCommit);
  const another = await applications.deployFork(recipe, 'feature-checkout');
  assert.notEqual(another.appId, preview.appId);
  assert.match(another.urls[0], /^https:\/\/feature-checkout-p[a-f0-9]{8}\.projectx\.31\.97\.32\.14\.nip\.io$/);
  assert.notEqual(created[2].environment.PASSWORD, db.environment.PASSWORD);
  await applications.configureServiceUpdateCommand(preview.appId, 'web', ['changed']);
  await assert.rejects(applications.deployFork(recipe, branch), /settings have changed/);
});

test('inheriting a fork recipe copies the source environment and scopes PostgreSQL and URLs to each new preview', async (t) => {
  const { applications, apps, app, runtime, input, created, environment } = await previewFixture(t);
  const [web, , db] = runtime.services;
  db.image = 'postgres:17';
  runtime.builds.set(db.image, `sha256:${'d'.repeat(64)}`);
  const sourceApp = await applications.getApp(app.id, false);
  const sourceUrl = `https://${sourceApp.services.find((s) => s.id === web.id).domains[0].hostname}`;
  const dbPassword = 'original-private-db-password';
  const sourceEnvironments = {
    [web.id]: {
      API_KEY: secret, MULTILINE: 'line one\nline two', APP_URL: sourceUrl, CALLBACK: `${sourceUrl}/auth/callback?login=1`,
      DB_HOST: '172.23.0.5', DB_USER: 'cashopti', DB_PASSWORD: dbPassword, CACHE_URL: `redis://${db.runtimeName}:6379/0`,
      DATABASE_URL: `postgresql://cashopti:${dbPassword}@${db.runtimeName}:5432/cashopti?sslmode=disable`,
      EXTERNAL_URL: `postgresql://another:${dbPassword}@external.example.org/other`, LOG_LEVEL: 'info',
    },
    [db.id]: { POSTGRES_USER: 'cashopti', POSTGRES_DB: 'cashopti' },
  };
  t.mock.method(runtime, 'getContainerEnvironment', async (id) => {
    const service = runtime.services.find((entry) => entry.id === id);
    assert.equal(service.appId, app.id);
    return { name: service.serviceId, environment: sourceEnvironments[id], privateAddresses: id === db.id ? ['172.23.0.5'] : [] };
  });
  const summary = await applications.saveForkRecipe({
    ...input, inheritEnvironment: true, seed: undefined, services: [
      { serviceId: web.serviceId, environment: { LOG_LEVEL: 'debug' } },
      { serviceId: db.serviceId, environment: {} },
    ],
  });
  assert.equal(summary.inheritEnvironment, true);
  assert.doesNotMatch(JSON.stringify(applications.forkRecipes.get(summary.id)), new RegExp(dbPassword));
  const recipe = applications.forkRecipes.get(summary.id);
  const preview = await applications.deployFork(recipe, 'feature/inherited');
  const [previewDb, previewWeb] = created;
  const password = previewDb.environment.POSTGRES_PASSWORD;
  assert.match(password, /^[a-f0-9]{64}$/);
  assert.equal(previewDb.environment.POSTGRES_DB, 'cashopti');
  assert.equal(previewWeb.environment.API_KEY, secret);
  assert.equal(previewWeb.environment.MULTILINE, 'line one\nline two');
  assert.equal(previewWeb.environment.APP_URL, preview.urls[0]);
  assert.equal(previewWeb.environment.CALLBACK, `${preview.urls[0]}/auth/callback?login=1`);
  assert.equal(previewWeb.environment.DB_HOST, db.name);
  assert.equal(previewWeb.environment.CACHE_URL, `redis://${db.name}:6379/0`);
  assert.equal(previewWeb.environment.DB_PASSWORD, password);
  assert.equal(previewWeb.environment.DATABASE_URL, `postgresql://cashopti:${password}@${db.name}:5432/cashopti?sslmode=disable`);
  assert.equal(previewWeb.environment.EXTERNAL_URL, sourceEnvironments[web.id].EXTERNAL_URL);
  assert.equal(previewWeb.environment.LOG_LEVEL, 'debug');
  assert.ok((await environment.list(previewWeb.serviceId)).every((variable) => variable.protectedFromAI));
  assert.equal(sourceEnvironments[web.id].DB_PASSWORD, dbPassword);
  await applications.deployFork(recipe, 'feature/inherited');
  assert.equal(created.length, 2);
  assert.equal((await apps.get(preview.appId)).source.currentCommit, nextCommit);
  await applications.deployFork(recipe, 'feature/another');
  assert.notEqual(created[2].environment.POSTGRES_PASSWORD, password);
});

test('chat branch recipe keeps the existing token, copies every Service and replays setup once in the new preview', async (t) => {
  const { applications, apps, app, recipe: oldRecipe, runtime, events } = await previewFixture(t);
  const [web, worker] = runtime.services;
  const { token } = applications.forkRecipes.issueToken(oldRecipe.id);
  const initialize = runtime.runServiceInitializationCommand;
  runtime.runServiceInitializationCommand = async (id, [command], network, ...rest) => {
    if (['recorded', 'workspace'].includes(command)) {
      const service = runtime.services.find((s) => s.id === id);
      if (service.appId !== app.id) {
        assert.equal(service.name, command === 'recorded' ? 'web' : 'worker');
        assert.equal(service.state, 'running');
        events.push(command);
      }
      return { completed: true };
    }
    return initialize(id, [command], network, ...rest);
  };
  const source = (await apps.get(app.id)).source;
  await apps.update(app.id, { source: { ...source, currentCommit: undefined } });
  await applications.runServiceInitializationCommand(app.id, web.serviceId, ['recorded']);
  await apps.update(app.id, { source });
  const plan = await applications.branchRecipePlan(app.id);
  assert.equal(plan.services.find((s) => s.id === web.serviceId).recordedFirstDeploySteps, 1);
  assert.ok(!JSON.stringify(plan).includes('"recorded"'));
  const result = await applications.saveBranchRecipe(app.id, { recipeId: oldRecipe.id, extraSetup: [
    { serviceId: worker.serviceId, command: ['workspace'], network: 'app', phase: 'after-start' },
  ] });
  assert.equal(result.id, oldRecipe.id);
  assert.equal(result.hasToken, true);
  assert.equal(result.services.length, 3);
  const recipe = applications.forkRecipes.authenticate(`Bearer ${token}`);
  assert.equal(recipe.inheritEnvironment, true);
  assert.equal(recipe.seed, undefined);
  assert.ok(recipe.services.every((service) => !Object.keys(service.environment).length));
  await applications.deployFork(recipe, 'feature/chat-recipe');
  await applications.deployFork(recipe, 'feature/chat-recipe');
  assert.deepEqual(events.filter((event) => ['migrate', 'recorded', 'workspace', 'seed'].includes(event)), ['migrate', 'recorded', 'workspace', 'migrate']);
});

test('chat creates a branch recipe after the previous recipe was deleted', async (t) => {
  const { applications, app, recipe } = await previewFixture(t);
  applications.forkRecipes.delete(recipe.id);
  assert.deepEqual((await applications.branchRecipePlan(app.id)).existingRecipes, []);
  assert.deepEqual(await applications.saveBranchRecipe(app.id, { recipeId: recipe.id, extraSetup: [] }), {
    saved: false, reason: 'replacement_not_available', existingRecipes: [],
  });
  const created = await applications.saveBranchRecipe(app.id, { extraSetup: [] });
  assert.equal(created.saved, true);
  assert.notEqual(created.id, recipe.id);
});

test('legacy preview recipes wait for their own PostgreSQL TCP listener before running a seed', async (t) => {
  const { applications, input, runtime, created, app } = await previewFixture(t);
  const [web, , db] = runtime.services;
  t.mock.method(runtime, 'getImageStartupConfiguration', async (imageId) => {
    assert.equal(imageId, runtime.builds.get(db.image));
    return {
      references: ['registry.example.test/mirror/postgres:17'],
      entrypoint: ['/usr/local/bin/docker-entrypoint.sh'],
      command: ['postgres'],
      environment: ['PG_MAJOR=17', 'PGDATA=/var/lib/postgresql/data'],
    };
  });
  const readSourceEnvironment = t.mock.method(runtime, 'getContainerEnvironment', async () => {
    throw new Error('Legacy recipes must not read the source environment');
  });
  const databaseChecks = [];
  runtime.runServiceCommand = async (id, command, timeout) => {
    const service = runtime.services.find((entry) => entry.id === id);
    assert.equal(service.name, db.name);
    assert.notEqual(service.appId, app.id);
    assert.equal(service.state, 'running');
    assert.deepEqual(command, ['pg_isready', '-h', '127.0.0.1', '-t', '2']);
    assert.equal(timeout, 3);
    databaseChecks.push(id);
    return { completed: true, exitCode: databaseChecks.length === 1 ? 1 : 0 };
  };
  const wait = applications.waitForService;
  applications.waitForService = async (...args) => {
    const checkReady = args[6];
    if (checkReady) {
      const service = await applications.service(args[0], args[1]);
      await assert.rejects(checkReady(service.id), /not accepting TCP connections/);
      await checkReady(service.id);
    }
    return wait(...args);
  };
  const initialize = runtime.runServiceInitializationCommand;
  runtime.runServiceInitializationCommand = async (...args) => {
    assert.equal(databaseChecks.length, 2);
    return initialize(...args);
  };
  const { id } = await applications.saveForkRecipe({
    ...input, services: [
      { serviceId: web.serviceId, environment: { DB_HOST: db.name } },
      { serviceId: db.serviceId, environment: { POSTGRES_PASSWORD: '' } },
    ],
  });
  await applications.deployFork(applications.forkRecipes.get(id), 'feature/legacy-postgres');
  const [previewDb, previewWeb] = created;
  assert.match(previewDb.environment.POSTGRES_PASSWORD, /^[a-f0-9]{64}$/);
  assert.equal(previewWeb.environment.DB_PASSWORD, previewDb.environment.POSTGRES_PASSWORD);
  assert.equal(readSourceEnvironment.mock.callCount(), 0);
  assert.equal(applications.forkRecipes.listDeployments({ recipeId: id })[0].inheritsSourceEnvironment, false);
});

test('all-Service preview shares only new volumes, and rejects an omitted seed runner or unverified selection', async (t) => {
  const { applications, created, input, worker, runtime } = await previewFixture(t);
  const services = [...input.services, { serviceId: worker.serviceId, environment: {} }];
  await assert.rejects(applications.saveForkRecipe({ ...input, services: services.slice(1) }), /seed command/);
  await assert.rejects(applications.saveForkRecipe({ ...input, services: [services[1]] }), /verified Git/);
  await assert.rejects(applications.saveForkRecipe({ ...input, services: [{ serviceId: 'service_other' }] }), /source App/);
  const { id } = await applications.saveForkRecipe({ ...input, services, seed: undefined });
  const result = await applications.deployFork(applications.forkRecipes.get(id), 'main');
  assert.notEqual(result.appId, input.sourceAppId);
  assert.equal(created.length, 3);
  assert.deepEqual(created[2].sharedVolumes, { [`halfcloud-${created[0].serviceId}-data-0`]: '/queue' });
  runtime.builds.set(worker.image, 'wrong');
  await assert.rejects(applications.saveForkRecipe({ ...input, services }), /Verify the deployment/);
});

test('failed initialization removes only the incomplete preview and permits a clean retry', async (t) => {
  const { applications, apps, recipe, runtime } = await previewFixture(t);
  const before = structuredClone(runtime.services);
  const original = runtime.runServiceInitializationCommand;
  runtime.runServiceInitializationCommand = async (_, [cmd]) => {
    if (cmd === 'seed') throw new Error(`password authentication failed: ${secret}`);
  };
  await assert.rejects(applications.deployFork(recipe, 'feature/fail'), /seeding the database/);
  assert.equal((await apps.list()).length, 1);
  assert.deepEqual(runtime.services, before);
  assert.equal(runtime.deleteManagedVolume.mock.callCount(), 0);
  assert.equal(runtime.removeForkFiles.mock.callCount(), 1);
  const [failure] = applications.forkRecipes.listDeployments({ recipeId: recipe.id, branch: 'feature/fail' });
  assert.equal(failure.status, 'failed');
  assert.equal(failure.stage, 'initializing');
  assert.equal(failure.service, 'web');
  assert.equal(failure.reason, 'database_authentication_failed');
  assert.equal(failure.cleanup, 'completed');
  assert.ok(failure.commit);
  assert.ok(!JSON.stringify(failure).includes(secret));
  runtime.runServiceInitializationCommand = original;
  assert.equal((await applications.deployFork(recipe, 'feature/fail')).created, true);
});

test('a database-side seed uses the running preview dependency network, not the source', async (t) => {
  const { applications, input, runtime } = await previewFixture(t);
  const seed = { serviceId: input.services[1].serviceId, command: ['redis-cli', 'SET', 'demo', 'yes'] };
  const { id } = await applications.saveForkRecipe({ ...input, seed });
  const command = t.mock.method(runtime, 'runServiceInitializationCommand', async () => {});
  const result = await applications.deployFork(applications.forkRecipes.get(id), 'test/db');
  const db = runtime.services.find((s) => s.appId === result.appId && s.name === 'redis');
  assert.deepEqual(command.mock.calls.at(-1).arguments, [db.id, seed.command, 'service', undefined, true]);
});

test('expired previews are cleaned up after restart and a later deploy starts fresh with the same recipe and token', async (t) => {
  const f = await previewFixture(t);
  const { applications, apps, input, runtime, events, makeApplications } = f;
  const { id, ttlHours } = await applications.saveForkRecipe({ ...input, ttlHours: 3 });
  assert.equal(ttlHours, 3);
  const recipe = applications.forkRecipes.get(id);
  const { token } = applications.forkRecipes.issueToken(id);
  const branch = 'test/expiration';
  const before = Date.now();
  const preview = await applications.deployFork(recipe, branch);
  assert.ok(Date.parse(preview.expiresAt) >= before + 3 * 3_600_000);
  const app = await apps.get(preview.appId);
  const volume = { appId: app.id, application: app.fork.serviceIds[0], name: 'preview-volume' };
  runtime.listManagedVolumes = async () => [volume, { appId: input.sourceAppId, name: 'production' }];
  await apps.update(app.id, { fork: { ...app.fork, expiresAt: new Date(Date.now() - 1).toISOString() } });
  const restarted = makeApplications();
  await restarted.expireForks();
  assert.deepEqual((await apps.list()).map((item) => item.id), [input.sourceAppId]);
  assert.deepEqual(runtime.removeForkContainers.mock.calls[0].arguments, [app.id]);
  assert.deepEqual(runtime.deleteManagedVolume.mock.calls.map((call) => call.arguments), [[volume.name]]);
  assert.deepEqual(new Set(runtime.removeForkFiles.mock.calls[0].arguments[1]), new Set(app.fork.serviceIds));
  assert.deepEqual(applications.forkRecipes.authenticate(`Bearer ${token}`), recipe);
  const again = await applications.deployFork(recipe, branch);
  assert.equal(again.created, true);
  assert.notEqual(again.appId, app.id);
  assert.equal(events.filter((event) => event === 'seed').length, 2);
});

test('an expiration sweep grants legacy previews a day and skips an in-progress update', async (t) => {
  const { applications, apps, recipe, repositories, runtime } = await previewFixture(t);
  const result = await applications.deployFork(recipe, 'test/legacy');
  const app = await apps.get(result.appId);
  const legacy = { recipeId: app.fork.recipeId, sourceAppId: app.fork.sourceAppId };
  await apps.update(app.id, { fork: legacy });
  const before = Date.now();
  await applications.expireForks();
  const migrated = await apps.get(app.id);
  assert.ok(Date.parse(migrated.fork.expiresAt) >= before + 24 * 3_600_000);
  let entered, release;
  const refreshing = new Promise((resolve) => { entered = resolve; });
  const paused = new Promise((resolve) => { release = resolve; });
  const refresh = repositories.refresh.bind(repositories);
  t.mock.method(repositories, 'refresh', async (id) => { entered(); await paused; return refresh(id); });
  const deploy = applications.deployFork(recipe, 'test/legacy');
  await refreshing;
  try {
    await apps.update(app.id, { fork: { ...migrated.fork, expiresAt: new Date(Date.now() - 1).toISOString() } });
    await applications.expireForks();
    assert.equal(runtime.removeForkContainers.mock.callCount(), 0);
  } finally { release(); }
  assert.ok(Date.parse((await deploy).expiresAt) > Date.now());
});

test('blue/green stages stopped candidates, migrates, checks private readiness and switches before draining old containers', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  let live;
  t.mock.method(f.caddy, 'sync', async (routes) => {
    live = routes.find((route) => route.name === 'web');
    assert.equal((await f.runtime.inspectContainer(live.id)).state, 'running', 'proxy never targets a stopped container');
    f.events.push(`traffic:${live.id}`);
  });
  const start = f.runtime.startContainer.bind(f.runtime);
  t.mock.method(f.runtime, 'startContainer', async (id) => { f.events.push('start:candidate'); return start(id); });
  f.runtime.runServiceInitializationCommand = async (id, command, network, imageId) => {
    const candidate = f.runtime.services.find((service) => service.id === id);
    assert.equal(candidate.state, 'exited');
    assert.equal(live.id, f.previousServices[0].id);
    assert.equal(imageId, f.runtime.builds.get(candidate.image));
    assert.deepEqual(command, ['npm', 'run', 'db:migrate']);
    assert.equal(network, 'app');
    f.events.push('migrate');
    // An unrelated route edit cannot prematurely expose a staged container.
    await f.applications.syncRoutes();
    assert.equal(live.id, f.previousServices[0].id);
  };
  t.mock.method(f.applications, 'waitForService', async (_appId, serviceId, _imageId, _path, single = false, candidateOnly = false) => {
    const service = f.runtime.services.find((entry) => entry.serviceId === serviceId);
    if (service.name !== 'web') return;
    assert.equal(service.state, 'running');
    const committed = (await f.repositories.getUpdateRun(f.app.id))?.phase === 'committed';
    assert.equal(live.id, candidateOnly && !committed ? f.previousServices[0].id : service.id);
    f.events.push(single ? 'ready:probe' : 'ready:stable');
  });
  t.mock.method(f.applications, 'drainDeployment', async () => {
    assert.equal(live.id, f.runtime.services[0].id);
    assert.equal((await f.runtime.inspectContainer(f.previousServices[0].id)).state, 'running');
    assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
    f.events.push('drain');
  });
  f.events.length = 0;
  await f.applications.updateGitApp(f.app.id);
  const index = (event) => f.events.indexOf(event);
  assert.ok(index('record:worker') < index('stage:web'));
  assert.ok(index('stage:web') < index('migrate'));
  assert.ok(index('migrate') < index('start:candidate'));
  assert.ok(index('ready:stable') < index('activate:web'));
  assert.ok(index('activate:web') < index(`traffic:${f.runtime.services[0].id}`));
  assert.ok(index(`traffic:${f.runtime.services[0].id}`) < index('drain'));
  assert.ok(index('drain') < index('cleanup:web'));
  assert.equal(live.ports[0].host, 10101);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal((await f.repositories.getServiceUpdates(f.app.id))[0].deploymentStrategy, 'blue-green');
});

for (const failure of ['migration', 'health', 'cutover']) test(`blue/green ${failure} failure keeps the old route and restores containers`, async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  let live;
  let failed = false;
  t.mock.method(f.caddy, 'sync', async (routes) => {
    live = routes.find((route) => route.name === 'web');
    if (failure === 'cutover' && live.id !== f.previousServices[0].id && !failed) {
      failed = true;
      throw new Error('cutover response lost after load');
    }
  });
  f.runtime.runServiceInitializationCommand = async () => { if (failure === 'migration') throw new Error('migration failed'); };
  if (failure === 'health') t.mock.method(f.applications, 'waitForService', async () => { throw new Error('health failed'); });
  const begin = f.runtime.beginContainerImageReplacement.bind(f.runtime);
  t.mock.method(f.runtime, 'beginContainerImageReplacement', async (...args) => {
    const transaction = await begin(...args);
    const rollback = transaction.rollback;
    transaction.rollback = async () => {
      assert.equal(live.id, f.previousServices[0].id, 'restore routing before deleting a candidate');
      return rollback();
    };
    return transaction;
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), new RegExp(failure));
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.equal(live.id, f.previousServices[0].id);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
});

test('blue/green refuses to delete either generation when restoring proxy traffic fails', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  let cutover = false;
  t.mock.method(f.caddy, 'sync', async (routes) => {
    if (routes.find((route) => route.name === 'web').id !== f.previousServices[0].id) cutover = true;
    if (cutover) throw new Error('proxy unavailable');
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /recovery is incomplete/);
  assert.equal(f.runtime.backups.size, 2);
  assert.equal((await f.runtime.inspectContainer(f.previousServices[0].id)).state, 'running');
  assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'applying');
  assert.ok(!f.events.some((event) => event.startsWith('rollback:')));
  t.mock.method(f.caddy, 'sync', async () => {});
  assert.equal((await f.applications.recoverGitAppUpdate(f.app.id)).result, 'rolled_back');
  assert.deepEqual(f.runtime.services, f.previousServices);
});

for (const phase of ['applying', 'committed']) test(`startup reconciles ${phase} blue/green traffic before container cleanup`, async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  const previousUpdates = await f.repositories.getServiceUpdates(f.app.id);
  const updates = [];
  await f.applications.refreshGitRepository(f.app.id);
  for (const recipe of previousUpdates) {
    const result = await f.applications.buildRepositoryImage(f.app.id, recipe.recipe.contextPath, recipe.recipe.dockerfilePath);
    updates.push({ ...recipe, image: result.image, imageId: result.imageId, commit: nextCommit });
  }
  const run = { phase, commit: nextCommit, previousUpdates, updates, stagedContainers: [{ serviceId: previousUpdates[0].serviceId, previousContainerId: f.previousServices[0].id }] };
  await f.repositories.saveUpdateRun(f.app.id, run);
  for (const [index, update] of updates.entries()) {
    const replacement = await f.runtime.beginContainerImageReplacement(f.previousServices[index].id, update.image, index === 0);
    if (index === 0) await f.runtime.startContainer(replacement.containerId);
  }
  const restarted = f.makeApplications();
  t.mock.method(restarted, 'waitForService', async () => {});
  t.mock.method(restarted, 'drainDeployment', async () => { f.events.push('drain'); });
  let routeId;
  t.mock.method(f.caddy, 'sync', async (routes) => { routeId = routes.find((route) => route.name === 'web').id; });
  for (const backup of f.runtime.backups.values()) {
    const action = phase === 'committed' ? 'commit' : 'rollback';
    const finish = backup.transaction[action];
    backup.transaction[action] = async () => {
      assert.equal(routeId, phase === 'committed' ? `${f.previousServices[0].id}-replacement` : f.previousServices[0].id);
      return finish();
    };
  }
  await restarted.recoverUpdates();
  assert.equal(f.runtime.backups.size, 0);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, phase === 'committed' ? nextCommit : currentCommit);
});

test('deployment strategy requires a verified HTTP Service and survives recipe verification', async (t) => {
  const f = await fixture(t, { verify: false });
  await assert.rejects(f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green'), /Verify/);
  await f.applications.verifyGitDeployment(f.app.id, 'web', '/ready');
  await assert.rejects(f.applications.configureServiceDeploymentStrategy(f.app.id, 'worker', 'blue-green'), /HTTP/);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  await f.applications.verifyGitDeployment(f.app.id, 'web', '/ready');
  assert.equal((await f.repositories.getServiceUpdates(f.app.id))[0].deploymentStrategy, 'blue-green');
  const copy = await f.applications.copyService(f.app.id, 'web', 'private-copy');
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).find((entry) => entry.serviceId === copy.serviceId).deploymentStrategy, 'recreate');
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'recreate');
  assert.equal((await f.repositories.getServiceUpdates(f.app.id))[0].deploymentStrategy, 'recreate');
});

test('multiple blue/green HTTP Services switch in one proxy load without mixed generations', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  const copied = await f.applications.copyService(f.app.id, 'web', 'api', { 10002: '3000' });
  await f.applications.startService(f.app.id, copied.serviceId);
  const previous = new Map(f.runtime.services.filter((service) => ['web', 'api'].includes(service.name)).map((service) => [service.serviceId, service.id]));
  t.mock.method(f.applications, 'waitForService', async () => {});
  t.mock.method(f.applications, 'drainDeployment', async () => {});
  const generations = [];
  t.mock.method(f.caddy, 'sync', async (routes) => {
    const targets = routes.filter((route) => previous.has(route.serviceId));
    assert.equal(targets.length, 2);
    const changed = targets.filter((route) => route.id !== previous.get(route.serviceId)).length;
    assert.ok(changed === 0 || changed === 2, 'all HTTP targets move together');
    generations.push(changed);
    for (const target of targets) assert.equal((await f.runtime.inspectContainer(target.id)).state, 'running');
  });
  await f.applications.updateGitApp(f.app.id);
  assert.equal(generations[0], 0);
  assert.equal(generations.at(-1), 2);
  assert.equal(generations.filter((generation, index) => index && generation !== generations[index - 1]).length, 1);
});

test('blue/green retains the previous generation if the new process fails while old requests drain', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  let live;
  let drained = false;
  t.mock.method(f.caddy, 'sync', async (routes) => { live = routes.find((route) => route.name === 'web').id; });
  t.mock.method(f.applications, 'drainDeployment', async () => { drained = true; });
  t.mock.method(f.applications, 'waitForService', async () => { if (drained) throw new Error('candidate crashed during draining'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  assert.equal(live, f.previousServices[0].id);
  assert.equal(f.runtime.backups.size, 2);
  assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
  assert.ok(!f.events.some((event) => event.startsWith('cleanup:')));
});

test('candidate readiness probes the new loopback target rather than a healthy old public route', async (t) => {
  const f = await fixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:10001\/ready$/);
    return new Response('ready');
  });
  const web = f.previousUpdates[0];
  await ApplicationService.prototype.waitForService.call(f.applications, f.app.id, web.serviceId, web.imageId, '/ready', true, true);
  assert.equal(calls.length, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response('starting', { status: 503 }));
  await assert.rejects(ApplicationService.prototype.waitForService.call(f.applications, f.app.id, web.serviceId, web.imageId, '/ready', true, true), /503/);
});

test('an in-flight unrelated proxy reload cannot overwrite a later blue/green cutover', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceDeploymentStrategy(f.app.id, 'web', 'blue-green');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let block = false;
  let live;
  let active = 0;
  t.mock.method(f.caddy, 'sync', async (routes) => {
    assert.equal(++active, 1, 'proxy writes are serialized');
    if (block) { block = false; entered.resolve(); await release.promise; }
    live = routes.find((route) => route.name === 'web').id;
    active--;
  });
  let unrelated;
  t.mock.method(f.applications, 'waitForService', async (_app, _service, _image, _path, single = false) => {
    if (!single && !unrelated) {
      block = true;
      unrelated = f.applications.syncRoutes();
      await entered.promise;
    }
  });
  t.mock.method(f.applications, 'drainDeployment', async () => {});
  const updating = f.applications.updateGitApp(f.app.id);
  await entered.promise;
  assert.equal(live, f.previousServices[0].id);
  release.resolve();
  await unrelated;
  await updating;
  assert.equal(live, f.runtime.services[0].id);
});

test('saved migrations run against new images after every build and before any replacement', async (t) => {
  const f = await fixture(t);
  const command = ['npm', 'run', 'db:migrate'];
  await f.applications.configureServiceUpdateCommand(f.app.name, 'web', command);
  const persisted = new RepositoryService(new AppStore(f.directory), f.repositoriesDir);
  assert.deepEqual((await persisted.getServiceUpdates(f.app.id))[0].preDeployCommand, command);
  let migrated = 0;
  f.runtime.runServiceInitializationCommand = async (id, args, network, imageId) => {
    migrated++;
    const run = await persisted.getUpdateRun(f.app.id);
    assert.equal(run.preDeployCommandsStarted, true);
    assert.equal(run.phase, 'applying');
    assert.equal(f.runtime.buildInputs.length, 2);
    assert.deepEqual(f.runtime.services, f.previousServices);
    assert.equal(id, f.previousServices[0].id);
    assert.deepEqual(args, command);
    assert.equal(network, 'app');
    assert.equal(imageId, run.updates[0].imageId);
    assert.notEqual(imageId, f.previousUpdates[0].imageId);
    await assert.rejects(f.applications.configureServiceUpdateCommand(f.app.id, 'web', null), /update or its recovery is in progress/);
    f.events.push('migrate:web');
  };
  f.events.length = 0;
  const result = await f.applications.updateGitApp(f.app.id);
  assert.equal(result.updated, true);
  assert.equal(migrated, 1);
  assert.ok(f.events.indexOf('record:worker') < f.events.indexOf('migrate:web'));
  assert.ok(f.events.indexOf('migrate:web') < f.events.indexOf('swap:web'));
  assert.deepEqual((await persisted.getServiceUpdates(f.app.id))[0].preDeployCommand, command);
  f.git.mock.mockImplementation(async () => ({ stdout: `${nextCommit}\n`, stderr: '' }));
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, false);
  assert.equal(migrated, 1, 'an up-to-date App does not rerun migrations');
});

test('migration failure leaves old containers and recipes intact and reports persistent data effects', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  const baseline = await f.repositories.getServiceUpdates(f.app.id);
  let writes = 0;
  f.runtime.runServiceInitializationCommand = async () => { writes++; throw new Error('Initialization command failed with exit code 23'); };
  await assert.rejects(f.applications.updateGitApp(f.app.id), /exit code 23.*container recovery does not undo/);
  assert.equal(writes, 1);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), baseline);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.ok(!f.events.some((event) => event.startsWith('swap:')));
  const app = await f.apps.get(f.app.id);
  assert.equal(app.source.currentCommit, currentCommit);
  assert.equal(app.deployment.errorCode, 'initialization_failed');
  assert.match(app.deployment.message, /persistent data/);
});

test('build failure never runs a configured migration', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  f.runtime.runServiceInitializationCommand = () => assert.fail('Migration must wait for all builds');
  const build = f.runtime.buildImage.bind(f.runtime);
  t.mock.method(f.runtime, 'buildImage', async (input) => {
    if (input.recipe.contextPath === 'worker') throw new Error('worker build failed');
    return build(input);
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /worker build failed/);
  assert.deepEqual(f.runtime.services, f.previousServices);
});

test('readiness rollback preserves migration effects and the saved recurring command', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  const baseline = await f.repositories.getServiceUpdates(f.app.id);
  let writes = 0;
  f.runtime.runServiceInitializationCommand = async () => { writes++; };
  t.mock.method(f.applications, 'waitForService', async () => { throw new Error('new application is unhealthy'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /unhealthy.*container recovery does not undo/);
  assert.equal(writes, 1);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), baseline);
  assert.equal(f.runtime.backups.size, 0);
});

test('interrupted migration recovery restores containers without replaying the command', async (t) => {
  const f = await fixture(t);
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', ['npm', 'run', 'db:migrate']);
  const updates = await f.repositories.getServiceUpdates(f.app.id);
  const candidates = updates.map((recipe) => ({ ...recipe, commit: nextCommit, imageId: `sha256:${'f'.repeat(64)}` }));
  await f.repositories.saveUpdateRun(f.app.id, { phase: 'applying', commit: nextCommit, previousUpdates: updates, updates: candidates, preDeployCommandsStarted: true });
  f.runtime.runServiceInitializationCommand = () => assert.fail('Recovery must not rerun migrations');
  const restarted = f.makeApplications(new AppStore(f.directory), new RepositoryService(new AppStore(f.directory), f.repositoriesDir));
  await restarted.recoverUpdates();
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.match((await f.apps.get(f.app.id)).deployment.message, /data.*not rolled back/);
});

test('update commands require verified bounded recipes, survive verification and are omitted from copies', async (t) => {
  const f = await fixture(t, { verify: false });
  const command = ['npm', 'run', 'db:migrate'];
  await assert.rejects(f.applications.configureServiceUpdateCommand(f.app.id, 'web', command), /Verify the Service deployment/);
  await f.applications.verifyGitDeployment(f.app.id, 'web', '/ready');
  await assert.rejects(f.applications.configureServiceUpdateCommand(f.app.id, 'redis', command), /Verify the Service deployment/);
  for (const invalid of [[], [''], ['npm\0'], Array(33).fill('npm')]) {
    await assert.rejects(f.applications.configureServiceUpdateCommand(f.app.id, 'web', invalid));
  }
  await f.applications.configureServiceUpdateCommand(f.app.id, 'web', command);
  await f.applications.verifyGitDeployment(f.app.id, 'web', '/ready');
  assert.deepEqual((await f.repositories.getServiceUpdates(f.app.id))[0].preDeployCommand, command);
  const copy = await f.applications.copyService(f.app.id, 'web', 'web-copy');
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).find((recipe) => recipe.serviceId === copy.serviceId).preDeployCommand, undefined);
  const removed = await f.applications.configureServiceUpdateCommand(f.app.id, 'web', null);
  assert.equal(removed.configured, false);
  assert.equal((await f.repositories.getServiceUpdates(f.app.id))[0].preDeployCommand, undefined);
});

test('first verified deployment records distinct per-Service recipes and images at the same commit', async (t) => {
  const f = await fixture(t, { verify: false });
  assert.notEqual(f.built[0].image, f.built[1].image);
  assert.notEqual(f.built[0].imageId, f.built[1].imageId);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, undefined);
  for (const [index, built] of f.built.entries()) {
    assert.deepEqual(await f.repositories.getBuild(f.app.id, built.image), {
      image: built.image, imageId: built.imageId, commit: currentCommit, recipe: recipes[index],
    });
  }
  const result = await f.applications.verifyGitDeployment(f.app.name, undefined, '/ready');
  assert.deepEqual(result, { appId: f.app.id, commit: currentCommit, verified: true, updateRecipesSaved: 2, firstDeployment: true, provider: 'github' });
  assertSafeResult(result);
  const persisted = new RepositoryService(new AppStore(f.directory), f.repositoriesDir);
  assert.deepEqual(await persisted.getServiceUpdates(f.app.id), f.built.map((built, index) => ({
    image: built.image, imageId: built.imageId, commit: currentCommit, recipe: recipes[index],
    serviceId: f.runtime.services[index].serviceId, healthPath: index === 0 ? '/ready' : null,
  })));
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
  // Services are checked concurrently within each verification phase.
  assert.deepEqual(f.events.slice(0, 2).sort(), ['health:web', 'health:worker']);
  assert.deepEqual(f.events.slice(2, 4).sort(), ['probe:web', 'probe:worker']);
  assert.deepEqual(f.events.slice(4), ['saveServiceUpdates']);
  assert.equal((await f.applications.verifyGitDeployment(f.app.id, undefined, '/ready')).firstDeployment, false);
  assertSafeResult(await f.applications.getApp(f.app.id, false));
});

test('copying a worker keeps protected environment and includes both instances in Git updates', async (t) => {
  const f = await fixture(t);
  const worker = f.runtime.services.find((service) => service.name === 'worker');
  worker.mounts = { volumes: { uploads: '/app/uploads' }, sharedVolumes: { [`halfcloud-${worker.serviceId}-data`]: '/app/data' } };
  const original = await f.environment.list(worker.serviceId, { API_KEY: secret });
  assert.equal(original[0].protectedFromAI, false);
  await f.environment.replaceVariables(worker.serviceId, [{ ...original[0], protectedFromAI: true }]);

  const copied = await f.applications.copyService(f.app.id, worker.serviceId, 'worker-2');
  assert.equal(copied.state, 'stopped');
  assert.equal(copied.updateRecipeCopied, true);
  assert.doesNotMatch(JSON.stringify(copied), /runtime-only-secret/);
  const copyInput = f.runtime.services.find((service) => service.serviceId === copied.serviceId);
  assert.equal(copyInput.state, 'exited');
  assert.deepEqual(copyInput.mounts, worker.mounts);
  const variables = await f.environment.list(copied.serviceId);
  assert.equal(variables[0].value, secret);
  assert.equal(variables[0].protectedFromAI, true);
  assert.notEqual(variables[0].id, original[0].id);
  assert.equal((await f.applications.listEnvironmentForAgent(copied.serviceId)).variables[0].configured, true);
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).length, 3);

  await f.applications.startService(f.app.id, copied.serviceId);
  const result = await f.applications.updateGitApp(f.app.id);
  assert.equal(result.updated, true);
  assert.equal(result.services.length, 3);
  assert.deepEqual(f.events.filter((event) => event.startsWith('swap:')), ['swap:web', 'swap:worker', 'swap:worker-2']);
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).length, 3);
});

test('copy refuses a repository Service before its update recipe is verified', async (t) => {
  const f = await fixture(t, { verify: false });
  await assert.rejects(f.applications.copyService(f.app.id, 'worker', 'worker-2'), /Verify the source Service update recipe/);
  assert.equal(f.runtime.services.length, 3);
});

test('a private copy of a public Service uses a private update health check', async (t) => {
  const f = await fixture(t);
  const copied = await f.applications.copyService(f.app.id, 'web', 'web-worker');
  const recipe = (await f.repositories.getServiceUpdates(f.app.id)).find((entry) => entry.serviceId === copied.serviceId);
  assert.equal(recipe.healthPath, null);
  assert.deepEqual(f.runtime.services.find((service) => service.serviceId === copied.serviceId).ports, []);
});

test('adding a repository Service requires verification before it joins automatic updates', async (t) => {
  const f = await fixture(t);
  const built = await f.applications.buildRepositoryImage(f.app.id, 'worker', 'Dockerfile.worker');
  await f.applications.addService(f.app.id, { name: 'scheduler', image: built.image, ports: {} });
  await f.applications.startService(f.app.id, 'scheduler');
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  await assert.rejects(f.applications.updateGitApp(f.app.id), /needs a verified update recipe/);

  await f.applications.verifyGitDeployment(f.app.id, 'web', '/ready');
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).length, 3);
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, true);
});

test('replacing a Service at the verified commit refreshes its saved build recipe', async (t) => {
  const f = await fixture(t);
  const old = f.previousUpdates[0];
  const built = await f.applications.buildRepositoryImage(f.app.id, 'web', 'Dockerfile', undefined, {
    dockerfileContent: 'FROM node:22\nCMD ["node", "web.mjs"]\n',
    dockerignoreContent: 'node_modules\n',
  });
  await f.applications.deployRepositoryImage(f.app.id, 'web', built.image, '/ready');
  const updated = (await f.repositories.getServiceUpdates(f.app.id)).find((recipe) => recipe.serviceId === old.serviceId);
  assert.equal(updated.image, built.image);
  assert.equal(updated.imageId, built.imageId);
  assert.equal(updated.healthPath, '/ready');
  assert.deepEqual(updated.recipe, (await f.repositories.getBuild(f.app.id, built.image)).recipe);
  assert.equal((await f.repositories.getServiceUpdates(f.app.id)).length, 2);
});

test('removing a Service removes its saved recipe before the next Git update', async (t) => {
  const f = await fixture(t);
  const worker = f.runtime.services.find((service) => service.name === 'worker');
  await f.applications.removeService(f.app.id, worker.serviceId);
  assert.deepEqual((await f.repositories.getServiceUpdates(f.app.id)).map((recipe) => recipe.serviceId), [f.previousUpdates[0].serviceId]);
  const result = await f.applications.updateGitApp(f.app.id);
  assert.deepEqual(result.services.map((service) => service.serviceId), [f.previousUpdates[0].serviceId]);
});

test('deleting a container directly also removes its saved recipe', async (t) => {
  const f = await fixture(t);
  const worker = f.runtime.services.find((service) => service.name === 'worker');
  await f.applications.deleteContainer(worker.id);
  assert.deepEqual((await f.repositories.getServiceUpdates(f.app.id)).map((recipe) => recipe.serviceId), [f.previousUpdates[0].serviceId]);
});

test('a failed Service deletion restores the saved update recipe', async (t) => {
  const f = await fixture(t);
  const worker = f.runtime.services.find((service) => service.name === 'worker');
  t.mock.method(f.runtime, 'deleteContainer', async () => { throw new Error('Docker deletion failed'); });
  await assert.rejects(f.applications.removeService(f.app.id, worker.serviceId), /Docker deletion failed/);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.ok(f.runtime.services.some((service) => service.serviceId === worker.serviceId));
});

test('initial build staging is cleaned after Docker or build-record failure without changing checkout files', async (t) => {
  for (const failure of ['build', 'record']) await t.test(failure, async (t) => {
    const f = await fixture(t);
    const build = f.runtime.buildImage.bind(f.runtime);
    let input;
    t.mock.method(f.runtime, 'buildImage', async (candidate) => {
      input = candidate;
      assert.notEqual(input.context, path.join(f.checkout, 'web'));
      assert.ok((await stat(input.context)).isDirectory());
      if (failure === 'build') throw new Error('Injected build failure');
      return build(input);
    });
    if (failure === 'record') t.mock.method(f.repositories, 'recordBuild', async () => { throw new Error('Injected record failure'); });
    const succeeded = t.mock.method(f.repositories, 'buildSucceeded');
    await assert.rejects(f.applications.buildRepositoryImage(f.app.id, 'web', 'Dockerfile'), /Injected .* failure/);
    await assert.rejects(stat(input.context), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(f.checkout, 'web', 'Dockerfile'), 'utf8'), recipes[0].dockerfileContent);
    assert.equal(succeeded.mock.callCount(), 0);
    assert.equal(await f.repositories.getBuild(f.app.id, input.image), undefined);
    assert.deepEqual(f.runtime.services, f.previousServices);
  });
});

test('paired empty generated inputs use the existing Dockerfile without writing or generating deployment files', async (t) => {
  const f = await fixture(t);
  for (const method of ['prepareGeneratedBuildContext', 'writeDeploymentFile']) {
    t.mock.method(f.repositories, method, async () => assert.fail(`${method} must not run`));
  }
  const result = await f.applications.buildRepositoryImage(f.app.id, 'web', 'Dockerfile', undefined, { dockerfileContent: '', dockerignoreContent: '' });
  assert.equal(await readFile(path.join(f.checkout, 'web', 'Dockerfile'), 'utf8'), recipes[0].dockerfileContent);
  assert.equal(await readFile(path.join(f.checkout, 'web', '.dockerignore'), 'utf8'), recipes[0].dockerignoreContent);
  await assert.rejects(stat(path.join(f.checkout, 'web', 'Dockerfile.halfcloud')), { code: 'ENOENT' });
  assert.deepEqual((await f.repositories.getBuild(f.app.id, result.image)).recipe, recipes[0]);
  assertSafeResult(result);
});

test('failed first verification never publishes a partial recipe plan or deployed commit', async (t) => {
  const f = await fixture(t, { verify: false });
  t.mock.method(f.applications, 'waitForService', async (_appId, serviceId) => {
    if (serviceId === f.runtime.services[1].serviceId) throw new Error('worker: Service is not healthy and running');
  });
  await assert.rejects(f.applications.verifyGitDeployment(f.app.id, 'web', '/ready'), /worker: Service is not healthy and running/);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), []);
  assert.equal(f.repositories.saveServiceUpdates.mock.callCount(), 0);
  const app = await f.apps.get(f.app.id);
  assert.equal(app.source.currentCommit, undefined);
  assert.equal(app.deployment.errorCode, 'verification_failed');
});

test('deterministic update builds and records every saved recipe before swapping, then commits only after group health', async (t) => {
  const f = await fixture(t);
  for (const method of ['inspect', 'writeDeploymentFile', 'prepareGeneratedBuildContext', 'buildContext', 'buildSucceeded']) {
    t.mock.method(f.repositories, method, async () => assert.fail(`${method} must not run during an update`));
  }
  for (const method of ['inspectRepository', 'writeRepositoryDeploymentFile', 'buildRepositoryImage']) {
    t.mock.method(f.applications, method, async () => assert.fail(`${method} must not run during an update`));
  }
  t.mock.method(globalThis, 'fetch', async () => assert.fail('No LLM or other HTTP request is needed with readiness mocked'));
  // Changed checkout instructions must not replace the verified recipe.
  await writeFile(path.join(f.checkout, 'web', 'Dockerfile'), 'FROM unrelated:latest\n');
  await writeFile(path.join(f.checkout, 'worker', '.dockerignore'), '*\n');
  const updateApp = f.apps.update.bind(f.apps);
  t.mock.method(f.apps, 'update', async (id, changes) => {
    if (changes.source?.currentCommit === nextCommit) {
      assert.equal((await f.apps.get(id)).source.currentCommit, currentCommit);
      const run = await f.repositories.getUpdateRun(id);
      assert.equal(run.phase, 'committed');
      assert.deepEqual(await f.repositories.getServiceUpdates(id), run.updates);
      assert.deepEqual(f.events.filter((event) => event.startsWith('health:')).sort(), ['health:web', 'health:worker']);
      assert.deepEqual(f.events.filter((event) => event.startsWith('probe:')).sort(), ['probe:web', 'probe:worker']);
      assert.equal(f.runtime.backups.size, 2);
      f.events.push('commit');
    }
    return updateApp(id, changes);
  });
  const result = await f.applications.updateGitApp(f.app.name);
  assert.equal(result.updated, true);
  assert.equal(result.commit, nextCommit);
  assertSafeResult(result);
  assert.deepEqual(f.events.filter((event) => !/^(health|probe):/.test(event)), [
    'git:fetch', 'git:commit', 'git:checkout', 'git:commit', 'build:web', 'record:web', 'build:worker', 'record:worker',
    'journal:applying', 'swap:web', 'swap:worker', 'routes',
    'journal:committed', 'saveServiceUpdates', 'commit', 'recover:forward', 'cleanup:web', 'cleanup:worker', 'routes', 'clearUpdateRun',
  ]);
  assert.deepEqual(f.events.slice(12, 14).sort(), ['health:web', 'health:worker']);
  assert.deepEqual(f.events.slice(14, 16).sort(), ['probe:web', 'probe:worker']);
  const updates = await f.repositories.getServiceUpdates(f.app.id);
  assert.deepEqual(f.wait.mock.calls.map((call) => call.arguments), [
    ...updates.map(({ serviceId, imageId, healthPath }) => [f.app.id, serviceId, imageId, healthPath]),
    ...updates.map(({ serviceId, imageId, healthPath }) => [f.app.id, serviceId, imageId, healthPath, true]),
  ]);
  assert.deepEqual(updates.map((update) => update.recipe), recipes);
  assert.deepEqual(updates.map((update) => update.healthPath), ['/ready', null]);
  assert.deepEqual(result.services, updates.map(({ serviceId, image }) => ({ serviceId, image })));
  for (const [index, update] of updates.entries()) {
    assert.notEqual(update.image, f.previousUpdates[index].image);
    assert.equal(update.commit, nextCommit);
    assert.equal(f.runtime.services[index].image, update.image);
    const { serviceId, healthPath, ...build } = update;
    assert.deepEqual(await f.repositories.getBuild(f.app.id, update.image), build);
    await assert.rejects(stat(f.runtime.buildInputs[index].context), { code: 'ENOENT' });
  }
  assert.deepEqual(f.runtime.services[2], f.previousServices[2]);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  const app = await f.apps.get(f.app.id);
  assert.equal(app.source.currentCommit, nextCommit);
  assert.equal(app.deployment.status, 'running');
  assert.equal(app.deployment.image, undefined);
});

test('a failed candidate build never swaps a Service or changes the deployed commit and recipes', async (t) => {
  const f = await fixture(t);
  const build = f.runtime.buildImage.bind(f.runtime);
  let failedContext;
  t.mock.method(f.runtime, 'buildImage', async (input) => {
    if (input.recipe.contextPath === 'worker') {
      failedContext = input.context;
      throw new Error('worker build failed');
    }
    return build(input);
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /worker build failed/);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.equal(f.runtime.backups.size, 0);
  assert.ok(!f.events.some((event) => event.startsWith('swap:') || event.startsWith('journal:')));
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  const app = await f.apps.get(f.app.id);
  assert.equal(app.source.currentCommit, currentCommit);
  assert.equal(app.deployment.errorCode, 'build_failed');
  assert.equal(f.repositories.recordBuild.mock.callCount(), 1);
  await assert.rejects(stat(failedContext), { code: 'ENOENT' });
  await assert.rejects(stat(f.runtime.buildInputs[0].context), { code: 'ENOENT' });
  assert.equal((await f.applications.refreshGitRepository(f.app.id)).changed, false);
});

test('delayed startup failure rolls back ALL swapped Services and resyncs old routes without publishing commit or recipes', async (t) => {
  const f = await fixture(t);
  const webChecked = Promise.withResolvers();
  t.mock.method(f.applications, 'waitForService', async (_id, serviceId) => {
    assert.equal(f.runtime.backups.size, 2);
    assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'applying');
    assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
    assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
    const service = f.runtime.services.find((candidate) => candidate.serviceId === serviceId);
    f.events.push(`health:${service.name}`);
    if (service.name === 'worker') {
      await webChecked.promise;
      await setImmediate();
      // Models a successful container start followed by Node's missing-module crash loop.
      service.state = 'restarting';
      service.status = 'MODULE_NOT_FOUND';
      throw new Error('worker: Service is not healthy and running');
    }
    webChecked.resolve();
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /worker: Service is not healthy and running/);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.deepEqual(f.events.filter((event) => /^(swap|rollback|cleanup|journal):/.test(event)), [
    'journal:applying', 'swap:web', 'swap:worker', 'rollback:worker', 'rollback:web',
  ]);
  assert.deepEqual(f.events.filter((event) => event.startsWith('health:')).sort(), ['health:web', 'health:worker']);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal(f.caddy.sync.mock.callCount(), 2);
  const [newRoutes, restoredRoutes] = f.caddy.sync.mock.calls.map((call) => call.arguments[0]);
  assert.notEqual(newRoutes[0].id, f.previousServices[0].id);
  assert.equal(restoredRoutes[0].id, f.previousServices[0].id);
  assert.deepEqual(restoredRoutes[0].domains, newRoutes[0].domains);
  assert.deepEqual(restoredRoutes.map(({ id, image }) => ({ id, image })), f.previousServices.map(({ id, image }) => ({ id, image })));
  const app = await f.apps.get(f.app.id);
  assert.equal(app.source.currentCommit, currentCommit);
  assert.equal(app.deployment.errorCode, 'verification_failed');
  assert.equal((await f.applications.refreshGitRepository(f.app.id)).changed, false);
});

test('a verified same-commit update is a no-op without builds, swaps or plan writes', async (t) => {
  const f = await fixture(t);
  f.git.mock.mockImplementation(async (args) => ({ stdout: args.includes('rev-parse') ? `${currentCommit}\n` : '', stderr: '' }));
  const before = await f.apps.get(f.app.id);
  const result = await f.applications.updateGitApp(f.app.id);
  assert.deepEqual(result, { appId: f.app.id, commit: currentCommit, updated: false, message: 'Already up to date' });
  assertSafeResult(result);
  assert.deepEqual(await f.apps.get(f.app.id), before);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.deepEqual(f.events, []);
  assert.equal(f.git.mock.calls.filter(({ arguments: [args] }) => args.includes('fetch')).length, 1);
  assert.equal(f.git.mock.calls.filter(({ arguments: [args] }) => args.includes('checkout')).length, 1);
});

test('final group verification rolls back every replacement if an early-ready web or dependency fails during worker warmup', async (t) => {
  for (const failing of ['web', 'redis']) await t.test(failing, async (t) => {
    const f = await fixture(t);
    const webReady = Promise.withResolvers();
    let workerReady = false;
    const wait = t.mock.method(f.applications, 'waitForService', async (appId, serviceId, imageId, healthPath, singleProbe = false) => {
      const service = f.runtime.services.find((candidate) => candidate.serviceId === serviceId);
      if (singleProbe) {
        assert.equal(workerReady, true);
        if (service.name === 'web' && failing === 'web') {
          return ApplicationService.prototype.waitForService.call(f.applications, appId, serviceId, imageId, healthPath, true);
        }
        return;
      }
      if (service.name === 'web') webReady.resolve();
      else {
        await webReady.promise;
        await setImmediate();
        f.runtime.services.find((candidate) => candidate.name === failing).state = 'restarting';
        workerReady = true;
      }
    });
    t.mock.method(globalThis, 'fetch', async () => assert.fail('A failed final image/state probe must not fetch'));
    await assert.rejects(f.applications.updateGitApp(f.app.id), failing === 'web' ? /healthy and running/ : /A Service stopped during update verification/);
    assert.deepEqual(wait.mock.calls.map((call) => [call.arguments[1], call.arguments[4] ?? false]), [
      ...f.previousUpdates.map(({ serviceId }) => [serviceId, false]),
      ...f.previousUpdates.map(({ serviceId }) => [serviceId, true]),
    ]);
    assert.deepEqual(f.events.filter((event) => /^(rollback|cleanup):/.test(event)), ['rollback:worker', 'rollback:web']);
    assert.ok(!f.events.includes('journal:committed'));
    assert.deepEqual(f.runtime.services.slice(0, 2), f.previousServices.slice(0, 2));
    assert.equal(f.runtime.backups.size, 0);
    assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
    assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
    assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
    assert.equal(f.caddy.sync.mock.callCount(), 2);
    assert.deepEqual(f.caddy.sync.mock.calls.at(-1).arguments[0].map(({ id, image }) => ({ id, image })), f.previousServices.map(({ id, image }) => ({ id, image })));
  });
});

test('first deployment can save distinct custom readiness endpoints for multiple APIs', async (t) => {
  const f = await fixture(t, { verify: false });
  const worker = f.runtime.services[1];
  worker.ports = [{ host: 10002, container: 3000, protocol: 'tcp' }];
  await f.domains.initialize(worker.serviceId, 'worker.example.com');
  t.mock.method(f.applications, 'waitForService', async (_appId, serviceId, _imageId, healthPath) => {
    assert.equal(healthPath, serviceId === worker.serviceId ? '/worker-ready' : '/web-ready');
  });
  await f.applications.verifyGitDeployment(f.app.id, undefined, '/', { web: '/web-ready', [worker.serviceId]: '/worker-ready' });
  assert.deepEqual((await f.repositories.getServiceUpdates(f.app.id)).map(({ healthPath }) => healthPath), ['/web-ready', '/worker-ready']);
});

test('recovery must durably republish a committed decision before deleting any backup', async (t) => {
  const f = await fixture(t);
  t.mock.method(f.repositories, 'saveServiceUpdates', async () => { throw new Error('Interrupted finalization'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  const repositories = new RepositoryService(new AppStore(f.directory), f.repositoriesDir, f.resolveHost, f.git);
  t.mock.method(repositories, 'saveUpdateRun', async () => { throw new Error('Cannot flush commit decision'); });
  const recover = t.mock.method(f.runtime, 'recoverContainerReplacements');
  await assert.rejects(f.makeApplications(f.apps, repositories).recoverUpdates(), /Cannot flush commit decision/);
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(f.runtime.backups.size, 2);
});

test('legacy Apps without verified recipes fail before Git, builds, or runtime access', async (t) => {
  const f = await fixture(t, { verify: false });
  const before = await f.apps.get(f.app.id);
  for (const method of ['listContainers', 'inspectContainer', 'buildImage', 'beginContainerImageReplacement', 'recoverContainerReplacements']) {
    t.mock.method(f.runtime, method, async () => assert.fail(`${method} must not run`));
  }
  await assert.rejects(f.applications.updateGitApp(f.app.name), /no verified update recipes/);
  assert.equal(f.git.mock.callCount(), 0);
  assert.deepEqual(await f.apps.get(f.app.id), before);
  assert.deepEqual(f.events, []);
});

test('another update and Service/configuration mutations are blocked before modification, then the guard releases', async (t) => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const build = f.runtime.buildImage.bind(f.runtime);
  t.mock.method(f.runtime, 'buildImage', async (input) => {
    entered.resolve();
    await release.promise;
    return build(input);
  });
  const updating = f.applications.updateGitApp(f.app.id);
  try {
    await entered.promise;
    const gitCalls = f.git.mock.callCount();
    const web = f.runtime.services[0];
    const before = await f.apps.get(f.app.id);
    const variables = await f.applications.listEnvironment(web.id);
    const domains = await f.domains.get(web.serviceId);
    const writes = [
      t.mock.method(f.runtime, 'startContainer'), t.mock.method(f.runtime, 'createContainer'),
      t.mock.method(f.environment, 'replaceVariables'), t.mock.method(f.domains, 'replace'),
      t.mock.method(f.domains, 'add'), t.mock.method(f.domains, 'remove'),
    ];
    for (const operation of [
      () => f.applications.updateGitApp(f.app.name),
      () => f.applications.verifyGitDeployment(f.app.id),
      () => f.applications.writeRepositoryDeploymentFile(f.app.id, 'web/Dockerfile', 'FROM scratch\n'),
      () => f.applications.startApp(f.app.id),
      () => f.applications.stopApp(f.app.id),
      () => f.applications.deleteApp(f.app.id),
      () => f.applications.startService(f.app.id, web.serviceId),
      () => f.applications.stopService(f.app.id, web.serviceId),
      () => f.applications.removeService(f.app.id, web.serviceId),
      () => f.applications.startContainer(web.id),
      () => f.applications.stopContainer(web.id),
      () => f.applications.deleteContainer(web.id),
      () => f.applications.addService(f.app.id, { name: 'extra', image: 'redis:7', ports: {} }),
      () => f.applications.saveEnvironmentVariable(web.id, { variableId: variables[0].id, name: 'API_KEY', value: 'changed' }),
      () => f.applications.saveEnvironmentVariables(web.id, []),
      () => f.applications.deleteEnvironmentVariable(web.id, variables[0].id),
      () => f.applications.addDomain(web.id, 'custom.example.com'),
      () => f.applications.removeDomain(web.id, domains[0].hostname, true),
      () => f.applications.setPrimaryDomain(web.id, domains[0].hostname),
    ]) await assert.rejects(operation(), /An App update or its recovery is in progress/);
    assert.ok(writes.every((write) => write.mock.callCount() === 0));
    assert.deepEqual(await f.apps.get(f.app.id), before);
    assert.deepEqual(await f.applications.listEnvironment(web.id), variables);
    assert.deepEqual(await f.domains.get(web.serviceId), domains);
    assert.deepEqual(f.runtime.services, f.previousServices);
    assert.equal(f.caddy.sync.mock.callCount(), 0);
    assert.equal(f.git.mock.callCount(), gitCalls);
    assert.equal(f.runtime.backups.size, 0);
  } finally {
    release.resolve();
    await updating;
  }
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, false);
});

test('startup rolls an applying journal back and restores the previous persisted plan', async (t) => {
  const f = await fixture(t);
  await f.repositories.refresh(f.app.id);
  const updates = [];
  for (const previous of f.previousUpdates) {
    const build = await f.repositories.prepareSavedBuild(f.app.id, previous.recipe);
    try {
      const result = await f.runtime.buildImage(build);
      await f.repositories.recordBuild(f.app.id, build, result.imageId);
      updates.push({ ...previous, image: result.image, imageId: result.imageId, commit: nextCommit });
    } finally {
      await build.cleanup();
    }
  }
  await f.repositories.saveUpdateRun(f.app.id, { phase: 'applying', commit: nextCommit, previousUpdates: f.previousUpdates, updates });
  for (const [index, update] of updates.entries()) await f.runtime.beginContainerImageReplacement(f.previousServices[index].id, update.image);
  await f.repositories.saveServiceUpdates(f.app.id, updates);
  const store = new AppStore(f.directory);
  const repositories = new RepositoryService(store, f.repositoriesDir, f.resolveHost, f.git);
  const restarted = f.makeApplications(store, repositories);
  const gitCalls = f.git.mock.callCount();
  await assert.rejects(restarted.updateGitApp(f.app.id), /interrupted update needs recovery/);
  assert.equal(f.git.mock.callCount(), gitCalls);
  f.events.length = 0;
  await restarted.recoverUpdates();
  assert.deepEqual(f.events, ['recover:rollback', 'rollback:web', 'rollback:worker', 'routes']);
  assert.deepEqual(f.runtime.services, f.previousServices);
  assert.deepEqual(await repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.equal((await store.get(f.app.id)).source.currentCommit, currentCommit);
  assert.equal((await store.get(f.app.id)).deployment.errorCode, 'deployment_failed');
  assert.equal(await repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual(f.caddy.sync.mock.calls.at(-1).arguments[0].map(({ id }) => id), f.previousServices.map(({ id }) => id));
  await restarted.recoverUpdates();
  assert.deepEqual(f.runtime.services, f.previousServices);
});

test('startup publishes the committed plan and commit when finalization failed before either was saved', async (t) => {
  const f = await fixture(t);
  t.mock.method(f.repositories, 'saveServiceUpdates', async () => { throw new Error('Plan publication interrupted'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /committed, but finalization is pending/);
  const run = await f.repositories.getUpdateRun(f.app.id);
  assert.equal(run.phase, 'committed');
  assert.equal(f.runtime.backups.size, 2);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  const store = new AppStore(f.directory);
  const repositories = new RepositoryService(store, f.repositoriesDir, f.resolveHost, f.git);
  const restarted = f.makeApplications(store, repositories);
  const gitCalls = f.git.mock.callCount();
  f.events.length = 0;
  await restarted.recoverUpdates();
  assert.deepEqual(f.events, ['recover:forward', 'cleanup:web', 'cleanup:worker', 'recover:forward', 'routes']);
  assert.deepEqual(await repositories.getServiceUpdates(f.app.id), run.updates);
  assert.equal((await store.get(f.app.id)).source.currentCommit, nextCommit);
  assert.equal((await store.get(f.app.id)).deployment.status, 'running');
  assert.equal(await repositories.getUpdateRun(f.app.id), undefined);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal(f.git.mock.callCount(), gitCalls);
  assert.deepEqual(f.runtime.services.slice(0, 2).map(({ image }) => image), run.updates.map(({ image }) => image));
});

test('a committed journal finishes forward on restart after partial container cleanup, never rolling back', async (t) => {
  const f = await fixture(t);
  const recover = f.runtime.recoverContainerReplacements.bind(f.runtime);
  const recovery = t.mock.method(f.runtime, 'recoverContainerReplacements', async (plan, appId) => {
    assert.equal(plan.get(f.app.id)?.size, 2);
    assert.equal(appId, f.app.id);
    assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
    await f.runtime.backups.values().next().value.transaction.commit();
    throw new Error('Docker unavailable during second backup cleanup');
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /committed, but finalization is pending/);
  assert.equal(f.runtime.backups.size, 1);
  const run = await f.repositories.getUpdateRun(f.app.id);
  assert.equal(run.phase, 'committed');
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), run.updates);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, nextCommit);
  const gitCalls = f.git.mock.callCount();
  await assert.rejects(f.applications.updateGitApp(f.app.id), /An App update or its recovery is in progress/);
  assert.equal(f.git.mock.callCount(), gitCalls);
  recovery.mock.restore();
  const recoverCalls = t.mock.method(f.runtime, 'recoverContainerReplacements', recover);
  const store = new AppStore(f.directory);
  const repositories = new RepositoryService(store, f.repositoriesDir, f.resolveHost, f.git);
  const restarted = f.makeApplications(store, repositories);
  f.events.length = 0;
  await restarted.recoverUpdates();
  assert.deepEqual(f.events, ['recover:forward', 'cleanup:worker', 'recover:forward', 'routes']);
  assert.deepEqual(recoverCalls.mock.calls.map((call) => call.arguments.map((argument) => argument instanceof Map ? [...argument.keys()] : argument)), [[[f.app.id]], [[f.app.id], f.app.id]]);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal(await repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual(await repositories.getServiceUpdates(f.app.id), run.updates);
  assert.equal((await store.get(f.app.id)).source.currentCommit, nextCommit);
  assert.equal((await store.get(f.app.id)).deployment.status, 'running');
  assert.deepEqual(f.runtime.services.slice(0, 2).map(({ image }) => image), run.updates.map(({ image }) => image));
  assert.deepEqual(f.runtime.services[2], f.previousServices[2]);
  assert.equal(f.git.mock.callCount(), gitCalls);
  await restarted.recoverUpdates();
  assert.equal(f.runtime.backups.size, 0);
});

test('chat recovery finishes a committed update without restarting HalfCloud', async (t) => {
  const f = await fixture(t);
  const interrupted = t.mock.method(f.repositories, 'saveServiceUpdates', async () => { throw new Error('Plan publication interrupted'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
  interrupted.mock.restore();
  const result = await f.applications.recoverGitAppUpdate(f.app.id);
  assert.deepEqual(result, { appId: f.app.id, recovered: true, result: 'completed' });
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.equal(f.runtime.backups.size, 0);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, nextCommit);
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, false);
});

test('a removed recovery journal releases the guard even when its directory sync reports failure', async (t) => {
  const f = await fixture(t);
  const clear = f.repositories.clearUpdateRun.bind(f.repositories);
  let failed = false;
  t.mock.method(f.repositories, 'clearUpdateRun', async (appId) => {
    await clear(appId);
    if (!failed) {
      failed = true;
      throw new Error('Directory sync failed after journal removal');
    }
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual(await f.applications.recoverGitAppUpdate(f.app.id), {
    appId: f.app.id, recovered: false, message: 'No interrupted update needed recovery',
  });
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, false);
});

test('startup quarantines a partially finalized update and chat recreates the missing Service forward', async (t) => {
  const f = await fixture(t);
  const missing = f.previousUpdates[0];
  const issues = [{
    code: 'missing_replacement', appId: f.app.id, serviceId: missing.serviceId,
    name: f.previousServices[0].runtimeName, backupId: 'backup-web', backupName: 'backup-web-pending',
  }];
  let repaired = false;
  const recover = t.mock.method(f.runtime, 'recoverContainerReplacements', async (plan) => {
    const expectations = plan.get(f.app.id);
    f.events.push(expectations?.size ? 'recover:forward' : 'recover:rollback');
    if ([...expectations?.values() ?? []].some(({ action }) => action === 'retain')) return issues;
    return expectations?.size && !repaired ? issues : [];
  });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  await f.runtime.backups.get(f.previousUpdates[1].serviceId).transaction.commit();
  const committed = await f.repositories.getUpdateRun(f.app.id);
  const missingUpdate = committed.updates.find(({ serviceId }) => serviceId === missing.serviceId);
  assert.equal(committed.phase, 'committed');
  const prune = t.mock.method(f.runtime, 'pruneUnusedImages');
  await assert.rejects(f.applications.pruneUnusedImages(), /cannot be pruned while an App update needs recovery/);
  assert.equal(prune.mock.callCount(), 0);
  await f.applications.recoverUpdates();
  assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
  assert.equal((await f.apps.get(f.app.id)).deployment.status, 'failed');
  await assert.rejects(f.applications.startApp(f.app.id), /update or its recovery is in progress/);
  t.mock.method(f.runtime, 'recreateMissingContainerReplacement', async (issue, image, imageId) => {
    assert.equal(issue.serviceId, missing.serviceId);
    assert.equal(image, missingUpdate.image);
    assert.equal(imageId, missingUpdate.imageId);
    assert.deepEqual((await f.repositories.getUpdateRun(f.app.id)).repairingServiceIds, [missing.serviceId]);
    repaired = true;
    await f.runtime.backups.get(missing.serviceId).transaction.commit();
  });
  t.mock.method(f.runtime, 'assertImageIdentity', async () => {});
  const result = await f.applications.recoverGitAppUpdate(f.app.id);
  assert.deepEqual(result, { appId: f.app.id, recovered: true, result: 'completed' });
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual((await f.repositories.getServiceUpdates(f.app.id)).map(({ commit }) => commit), [nextCommit, nextCommit]);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, nextCommit);
  recover.mock.restore();
  assert.equal((await f.applications.updateGitApp(f.app.id)).updated, false);
});

test('chat recovery restores an unrelated retained Service, completes Git recovery, and unlocks the App', async (t) => {
  const f = await fixture(t);
  const interrupted = t.mock.method(f.repositories, 'saveServiceUpdates', async () => { throw new Error('Plan publication interrupted'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  interrupted.mock.restore();
  const redis = f.previousServices[2];
  const issue = {
    code: 'missing_replacement', appId: f.app.id, serviceId: redis.serviceId,
    name: redis.runtimeName, backupId: 'redis-backup', backupName: `${redis.runtimeName}-halfcloud-replacement-v1-00000000-0000-4000-8000-000000000000-running-committed`,
  };
  let restored = false;
  const recover = f.runtime.recoverContainerReplacements.bind(f.runtime);
  t.mock.method(f.runtime, 'recoverContainerReplacements', async (plan, appId) => {
    assert.equal(plan.get(f.app.id)?.has(redis.serviceId), false, 'the unrelated Service must not inherit the Git commit decision');
    if (!restored) return [issue];
    return recover(plan, appId);
  });
  const restore = t.mock.method(f.runtime, 'restoreMissingStandaloneReplacements', async (issues) => {
    assert.deepEqual(issues, [issue]);
    restored = true;
  });
  assert.deepEqual(await f.applications.recoverGitAppUpdate(f.app.id), { appId: f.app.id, recovered: true, result: 'completed' });
  assert.equal(restore.mock.callCount(), 1);
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  const added = await f.applications.addService(f.app.id, { name: 'adminer', image: 'adminer:latest', ports: {} });
  assert.ok(added.services.some(({ name }) => name === 'adminer'));
});

test('startup resets a committed journal when every Service is provably on the previous generation', async (t) => {
  const f = await fixture(t);
  const interrupted = t.mock.method(f.repositories, 'saveServiceUpdates', async () => { throw new Error('Plan publication interrupted'); });
  await assert.rejects(f.applications.updateGitApp(f.app.id), /finalization is pending/);
  interrupted.mock.restore();
  for (const backup of [...f.runtime.backups.values()]) await backup.transaction.rollback();
  assert.equal((await f.repositories.getUpdateRun(f.app.id)).phase, 'committed');
  await f.applications.recoverUpdates();
  assert.equal(await f.repositories.getUpdateRun(f.app.id), undefined);
  assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
  assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
  await f.applications.addService(f.app.id, { name: 'adminer', image: 'adminer:latest', ports: {} });
  assert.ok((await f.applications.getApp(f.app.id, false)).services.some(({ name }) => name === 'adminer'));
});

test('uncertain commit writes retain all containers and recover forward, including unreadable decisions', async (t) => {
  for (const unreadable of [false, true]) await t.test(unreadable ? 'decision reread fails closed' : 'committed rename followed by sync failure', async (t) => {
    const f = await fixture(t);
    const save = f.repositories.saveUpdateRun.bind(f.repositories);
    const read = f.repositories.getUpdateRun.bind(f.repositories);
    let attemptedCommit = false;
    t.mock.method(f.repositories, 'saveUpdateRun', async (appId, run) => {
      await save(appId, run);
      if (run.phase === 'committed') {
        attemptedCommit = true;
        throw new Error('Directory sync failed after journal rename');
      }
    });
    const reread = t.mock.method(f.repositories, 'getUpdateRun', async (appId) => {
      if (unreadable && attemptedCommit) throw new Error('Journal read failed');
      return read(appId);
    });
    await assert.rejects(f.applications.updateGitApp(f.app.id), unreadable ? /commit decision could not be read/ : /committed, but finalization is pending/);
    assert.equal(reread.mock.callCount(), 3);
    const run = await read(f.app.id);
    assert.equal(run.phase, 'committed');
    assert.equal(f.runtime.backups.size, 2);
    assert.ok(!f.events.some((event) => /^(rollback|cleanup|recover):/.test(event)));
    assert.equal(f.repositories.clearUpdateRun.mock.callCount(), 0);
    assert.equal(f.repositories.saveServiceUpdates.mock.callCount(), 0);
    assert.deepEqual(await f.repositories.getServiceUpdates(f.app.id), f.previousUpdates);
    assert.equal((await f.apps.get(f.app.id)).source.currentCommit, currentCommit);
    await assert.rejects(f.applications.updateGitApp(f.app.id), /An App update or its recovery is in progress/);
    await assert.rejects(f.applications.deleteApp(f.app.id), /An App update or its recovery is in progress/);
    if (unreadable) {
      await assert.rejects(f.applications.recoverUpdates(), /Journal read failed/);
      assert.equal(f.runtime.backups.size, 2);
      assert.ok(!f.events.some((event) => /^(rollback|cleanup|recover):/.test(event)));
    }
    const store = new AppStore(f.directory);
    const repositories = new RepositoryService(store, f.repositoriesDir, f.resolveHost, f.git);
    f.events.length = 0;
    await f.makeApplications(store, repositories).recoverUpdates();
    assert.deepEqual(f.events, ['recover:forward', 'cleanup:web', 'cleanup:worker', 'recover:forward', 'routes']);
    assert.equal(f.runtime.backups.size, 0);
    assert.deepEqual(await repositories.getServiceUpdates(f.app.id), run.updates);
    assert.equal((await store.get(f.app.id)).source.currentCommit, nextCommit);
    assert.equal(await repositories.getUpdateRun(f.app.id), undefined);
    assert.deepEqual(f.runtime.services.slice(0, 2).map(({ image }) => image), run.updates.map(({ image }) => image));
  });
});

test('Docker healthcheck timing allows readiness after the default first probe at 30 seconds', async (t) => {
  const f = await fixture(t);
  const worker = f.runtime.services[1];
  f.wait.mock.restore();
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const inspect = f.runtime.inspectContainer.bind(f.runtime);
  const probes = t.mock.method(f.runtime, 'inspectContainer', async (id) => {
    now = [30_001, 31_000, 32_000, 33_000][probes.mock.callCount()];
    return {
      ...await inspect(id), health: now === 30_001 ? 'starting' : 'healthy',
      healthcheck: { intervalMs: 30_000, startPeriodMs: 0, startIntervalMs: 5_000, retries: 3, timeoutMs: 30_000 },
    };
  });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Private worker readiness does not use HTTP'));
  await f.applications.waitForService(f.app.id, worker.serviceId, f.built[1].imageId, null);
  assert.equal(probes.mock.callCount(), 4);
  assert.equal(now, 33_000);
});

test('readiness requires three healthy image checks and accepts Basic Auth 401 only on the public route', async (t) => {
  const f = await fixture(t);
  const web = f.runtime.services[0];
  const stored = await f.domains.get(web.serviceId);
  await f.domains.replace(web.serviceId, stored.map((domain) => ({ ...domain, access: { type: 'basic_auth', username: 'operator', passwordHash: 'hash' } })));
  const inspect = t.mock.method(f.runtime, 'inspectContainer');
  const cancel = t.mock.fn(async () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    return { status: url.startsWith('https:') ? 401 : 200, body: { cancel } };
  });
  f.wait.mock.restore();
  await f.applications.waitForService(f.app.id, web.serviceId, f.built[0].imageId, '/ready');
  assert.equal(inspect.mock.callCount(), 3);
  assert.equal(fetch.mock.callCount(), 6);
  assert.equal(cancel.mock.callCount(), 6);
  assert.deepEqual(fetch.mock.calls.map((call) => call.arguments[0]), Array.from({ length: 3 }, () => [
    'http://127.0.0.1:10001/ready', `https://${stored[0].hostname}/ready`,
  ]).flat());
});

test('readiness rejects wrong images, startup crash loops, unhealthy containers and failed HTTP checks', async (t) => {
  for (const scenario of [
    { name: 'wrong image', inspection: { imageId: `sha256:${'f'.repeat(64)}` }, error: /expected built image/, fetches: 0 },
    { name: 'missing-module startup crash', inspection: { state: 'restarting' }, error: /healthy and running/, fetches: 0 },
    { name: 'Docker health failure', inspection: { health: 'unhealthy' }, error: /healthy and running/, fetches: 0 },
    { name: 'local unauthorized', localStatus: 401, error: /Application health check returned HTTP 401/, fetches: 1 },
    { name: 'public HTTP failure', publicStatus: 503, error: /Public health check returned HTTP 503/, fetches: 2 },
    { name: 'unprotected public unauthorized', publicStatus: 401, error: /Public health check returned HTTP 401/, fetches: 2 },
  ]) await t.test(scenario.name, async (t) => {
    const f = await fixture(t);
    const web = f.runtime.services[0];
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const inspect = f.runtime.inspectContainer.bind(f.runtime);
    t.mock.method(f.runtime, 'inspectContainer', async (id) => {
      now = 30_001;
      return { ...await inspect(id), ...scenario.inspection };
    });
    const fetch = t.mock.method(globalThis, 'fetch', async (url) => ({
      status: url.startsWith('https:') ? scenario.publicStatus ?? 200 : scenario.localStatus ?? 200,
      body: { async cancel() {} },
    }));
    f.wait.mock.restore();
    await assert.rejects(f.applications.waitForService(f.app.id, web.serviceId, f.built[0].imageId, '/ready'), scenario.error);
    assert.equal(fetch.mock.callCount(), scenario.fetches);
  });
});

test('new preview waits past local startup deadline for HTTPS and retains the TLS failure', async (t) => {
  const f = await fixture(t);
  const web = f.runtime.services[0];
  const [{ hostname }] = await f.domains.get(web.serviceId);
  f.wait.mock.restore();
  let now = 0;
  let publicProbes = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.startsWith('https:')) {
      now = ++publicProbes === 1 ? 31_000 : 121_000;
      const cause = Object.assign(new Error('private raw diagnostic'), { code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' });
      throw new TypeError('fetch failed', { cause });
    }
    return { status: 200 };
  });
  await assert.rejects(f.applications.waitForService(f.app.id, web.serviceId, f.built[0].imageId, '/ready', false, false, undefined, true), (error) => {
    assert.deepEqual(error.readiness, {
      hostname, containerState: 'running', containerHealth: null, localStatus: 200,
      failure: { endpoint: 'public', kind: 'tls', code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' },
    });
    assert.doesNotMatch(JSON.stringify(error), /private raw diagnostic/);
    return true;
  });
  assert.equal(publicProbes, 2);
});
