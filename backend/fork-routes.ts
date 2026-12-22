import { randomUUID } from 'node:crypto';
import express, { type RequestHandler } from 'express';
import { z } from 'zod';
import { AppBusyError, type ApplicationService } from './applications.js';
import { ForkError, forkInputSchema, forkTtlHoursSchema } from './fork-recipes.js';
import { branchSchema } from './repositories.js';

const deployment = z.object({ branch: branchSchema }).strict();

// This single endpoint accepts a recipe-scoped token in place of a session.
export function deployBranch(apps: ApplicationService): RequestHandler {
  const store = apps.forkRecipes;
  return async (request, response) => {
    response.set('Cache-Control', 'no-store');
    const recipe = store.authenticate(request.get('authorization'));
    if (!recipe) {
      response.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Invalid deployment token' });
      return;
    }
    const input = deployment.safeParse(request.body);
    if (!input.success) {
      response.status(400).json({ error: 'Send only a valid Git branch name in the branch field' });
      return;
    }
    const deploymentId = randomUUID();
    response.set('X-HalfCloud-Deployment-Id', deploymentId);
    try {
      response.json(await apps.deployFork(recipe, input.data.branch, deploymentId));
    } catch (error) {
      if (error instanceof AppBusyError) {
        response.removeHeader('X-HalfCloud-Deployment-Id');
        response.status(409).json({ error: 'Deployment in progress' });
        return;
      }
      // Expose only the safe diagnostic summary, never build/container output.
      let attempt;
      try {
        [attempt] = store.listDeployments({ id: deploymentId });
      } catch {
        console.error(`[preview:${deploymentId}] Could not read deployment diagnostics`);
      }
      response.status(error instanceof ForkError ? error.status : 502).json({
        error: error instanceof ForkError ? error.message : 'Deployment failed. Check preview deployment diagnostics in HalfCloud.',
        deploymentId,
        ...(attempt && { stage: attempt.stage, step: attempt.step, service: attempt.service, reason: attempt.reason,
          exitCode: attempt.exitCode, cleanup: attempt.cleanup, inheritsSourceEnvironment: attempt.inheritsSourceEnvironment,
          readiness: attempt.readiness }),
      });
    }
  };
}

export function forkManagement(apps: ApplicationService) {
  const store = apps.forkRecipes;
  const router = express.Router();
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  router.get('/', (_request, response) => response.json(store.list()));
  router.post('/', async (request, response) => response.status(201).json(await apps.saveForkRecipe(forkInputSchema.parse(request.body))));
  router.put('/:id/lifetime', (request, response) => {
    const { ttlHours } = z.object({ ttlHours: forkTtlHoursSchema }).strict().parse(request.body);
    response.json(store.setLifetime(request.params.id, ttlHours));
  });
  router.put('/:id/environment-inheritance', (request, response) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(request.body);
    store.setEnvironmentInheritance(request.params.id, enabled);
    response.status(204).end();
  });
  router.post('/:id/deploy', async (request, response) => {
    const { branch } = deployment.parse(request.body);
    response.json(await apps.deployFork(store.get(request.params.id), branch));
  });
  router.post('/:id/token', (request, response) => response.json(store.issueToken(request.params.id)));
  router.delete('/:id/token', (request, response) => {
    store.revoke(request.params.id);
    response.status(204).end();
  });
  router.delete('/:id', (request, response) => {
    store.delete(request.params.id);
    response.status(204).end();
  });
  return router;
}
