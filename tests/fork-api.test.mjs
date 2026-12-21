import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { ForkRecipeStore, forkInputSchema } from '../dist/backend/fork-recipes.js';
import { deployBranch, forkManagement } from '../dist/backend/fork-routes.js';

test('deployment tokens survive restart, are bound to one recipe and cannot change the deployment plan', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'halfcloud-forks-'));
  let store = new ForkRecipeStore(dir);
  const input = { name: 'Preview', sourceAppId: 'app_test', repository: 'https://example.org/project',
    services: [{ name: 'web', environment: { PRIVATE: 'test-only-value' } }] };
  const recipe = store.save(input);
  assert.equal(recipe.ttlHours, 24);
  const other = store.save({ ...input, name: 'Other' });
  const { token } = store.issueToken(recipe.id);
  store.close();
  const db = new DatabaseSync(path.join(dir, 'halfcloud.sqlite'));
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM fork_recipes').all()), new RegExp(token));
  db.close();
  store = new ForkRecipeStore(dir);
  const deployFork = t.mock.fn(async ({ id }, branch) => ({ id, branch }));
  const apps = { forkRecipes: store, deployFork };
  const app = express();
  app.use(express.json());
  app.post('/api/deploy', deployBranch(apps));
  app.use((req, res, next) => req.get('cookie') === 'session' ? next() : res.sendStatus(401));
  app.use('/api/fork-recipes', forkManagement(apps));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = (url, method, body, token, session = false) => fetch(`http://127.0.0.1:${server.address().port}/api/${url}`, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...(session && { cookie: 'session' }) },
  });
  const request = { branch: 'feature/123' };
  const deploy = (token, body = request) => api('deploy', 'POST', body, token);
  assert.equal((await deploy('wrong')).status, 401);
  assert.equal((await api('deploy', 'POST', request, undefined, true)).status, 401);
  const tokenPath = `fork-recipes/${recipe.id}/token`;
  assert.equal((await api(tokenPath, 'POST', {}, token)).status, 401);
  for (const invalid of [{ ...request, ttlHours: 48 }, { ...request, recipeId: other.id }, { ...request, seed: ['run'] }, {}, ...['', 'foo/.bar', 'a..b', '--main', 'feature.lock/x', 'foo:bar', 'a\nb'].map((branch) => ({ branch }))]) {
    assert.equal((await deploy(token, invalid)).status, 400);
  }
  assert.equal(deployFork.mock.callCount(), 0);
  assert.deepEqual(await (await deploy(token)).json(), { id: recipe.id, ...request });
  const list = await api('fork-recipes', 'GET', undefined, undefined, true);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await list.json(), [other, { ...recipe, hasToken: true }]);
  const inheritancePath = `fork-recipes/${recipe.id}/environment-inheritance`;
  assert.equal((await api(inheritancePath, 'PUT', { enabled: true }, token)).status, 401);
  assert.equal((await api(inheritancePath, 'PUT', { enabled: true }, undefined, true)).status, 204);
  assert.equal(store.authenticate(`Bearer ${token}`).inheritEnvironment, true);
  assert.equal(store.list().find(({ id }) => id === recipe.id).inheritEnvironment, true);
  assert.equal((await api(inheritancePath, 'PUT', { enabled: false }, undefined, true)).status, 204);
  assert.equal(store.authenticate(`Bearer ${token}`).inheritEnvironment, false);
  const rotated = await api(tokenPath, 'POST', {}, undefined, true);
  assert.equal(rotated.headers.get('cache-control'), 'no-store');
  const { token: replacement } = await rotated.json();
  assert.equal((await deploy(token)).status, 401);
  assert.equal((await deploy(replacement)).status, 200);
  deployFork.mock.mockImplementationOnce(async (recipe, branch, id) => {
    const now = new Date().toISOString();
    store.recordDeployment({ id, recipeId: recipe.id, sourceAppId: recipe.sourceAppId, branch, startedAt: now, updatedAt: now,
      status: 'failed', stage: 'initializing', step: 'seeding the database', service: 'web', reason: 'database_schema_missing', exitCode: 23 });
    throw new Error('test-only-value');
  });
  const failed = await deploy(replacement);
  assert.equal(failed.status, 502);
  const failure = await failed.json();
  assert.doesNotMatch(JSON.stringify(failure), /test-only-value/);
  assert.equal(failure.deploymentId, failed.headers.get('x-halfcloud-deployment-id'));
  assert.equal(failure.stage, 'initializing');
  assert.equal(failure.reason, 'database_schema_missing');
  assert.equal(failure.exitCode, 23);
  assert.equal((await api(tokenPath, 'DELETE', {}, undefined, true)).status, 204);
  assert.equal((await deploy(replacement)).status, 401);
  const final = store.issueToken(recipe.id);
  assert.equal((await api(`fork-recipes/${recipe.id}`, 'DELETE', {}, undefined, true)).status, 204);
  assert.equal((await deploy(final.token)).status, 401);
});

test('recipe lifetime accepts whole hours from 1 to 720', () => {
  const input = { name: 'Preview', sourceAppId: `app_${crypto.randomUUID()}`, services: [{ serviceId: 'service_web' }] };
  for (const ttlHours of [undefined, 1, 24, 720]) assert.equal(forkInputSchema.safeParse({ ...input, ttlHours }).success, true);
  for (const ttlHours of [null, 0, -1, 1.5, 721, '24']) assert.equal(forkInputSchema.safeParse({ ...input, ttlHours }).success, false);
});
