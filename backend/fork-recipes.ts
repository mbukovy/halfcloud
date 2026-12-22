import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { deploymentCommandSchema, type ServiceUpdateRecipe } from './repositories.js';
import type { PreviewDeployment } from './preview-diagnostics.js';

const serviceId = z.string().regex(/^service_[a-zA-Z0-9_-]{1,120}$/);
export const defaultForkTtlHours = 24;
export const forkTtlHoursSchema = z.number().int().min(1).max(720);
export const previewSeedPreparationSchema = z.array(deploymentCommandSchema).max(5);
export const previewSetupStepSchema = z.object({
  serviceId, command: deploymentCommandSchema,
  network: z.enum(['app', 'service']).default('app'),
  phase: z.enum(['before-start', 'after-start']).default('before-start'),
}).strict();
export type PreviewSetupStep = z.infer<typeof previewSetupStepSchema>;
export function forkExpiration(hours = defaultForkTtlHours, now = Date.now()) {
  return new Date(now + hours * 3_600_000).toISOString();
}

export const forkInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  sourceAppId: z.string().regex(/^app_[a-f0-9-]{36}$/),
  services: z.array(z.object({
    serviceId,
    environment: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(32768).regex(/^[^\0]*$/)).default({}),
  }).strict()).min(1).max(100),
  seed: z.object({ serviceId, command: deploymentCommandSchema, before: previewSeedPreparationSchema.optional() }).strict().optional(),
  ttlHours: forkTtlHoursSchema.optional(),
  inheritEnvironment: z.boolean().optional(),
}).strict().refine(({ services }) => new Set(services.map((s) => s.serviceId)).size === services.length, 'Choose each Service only once');

export type ForkInput = z.infer<typeof forkInputSchema>;
export type ForkService = ForkInput['services'][number] & {
  name: string;
  imageId: string;
  targets: string[];
  volumes: Record<string, string>;
  sharedVolumes: Record<string, string>;
  update?: ServiceUpdateRecipe;
};

export interface ForkRecipe extends Omit<ForkInput, 'services'> {
  id: string;
  repository: string;
  services: ForkService[];
  setup?: PreviewSetupStep[];
  recordedSetup?: PreviewSetupStep[];
}

export class ForkError extends Error {
  constructor(message: string, readonly status = 409, options?: ErrorOptions) { super(message, options); }
}

export function forkName(recipe: ForkRecipe, branch: string) {
  const key = createHash('sha256').update(`${recipe.id}:${branch}`).digest('hex').slice(0, 12);
  return `${recipe.name} · ${branch.slice(0, 42)} · ${key}`;
}

export function checkForkServices(recipe: ForkRecipe, services: Array<{ name: string; serviceId?: string }>, updates: ServiceUpdateRecipe[]) {
  const git = recipe.services.filter((s) => s.update);
  const matches = services.length === recipe.services.length && updates.length === git.length
    && recipe.services.every((s) => services.some((current) => current.name === s.name))
    && git.every(({ name, update }, index) => {
      const saved = updates[index]!;
      return services.some((s) => s.name === name && s.serviceId === saved.serviceId)
        && isDeepStrictEqual(saved.recipe, update!.recipe) && saved.healthPath === update!.healthPath
        && saved.deploymentStrategy === update!.deploymentStrategy && isDeepStrictEqual(saved.preDeployCommand, update!.preDeployCommand);
    });
  if (!matches) throw new ForkError('Preview Services or deployment settings have changed. Restore them or create a new preview.');
}

// The first selected consumer owns a fresh volume even when the original
// owner wasn't selected. Subsequent consumers share only that new volume.
export function forkStorage(source: ForkService, serviceId: string, volumeNames: Map<string, string>) {
  const namedVolumes: Record<string, string> = {};
  const sharedVolumes: Record<string, string> = {};
  const mounts = [
    ...Object.entries(source.sharedVolumes).map(([name, target]) => [`volume:${name}`, target] as const),
    ...Object.entries(source.volumes).map(([name, target]) => [`bind:${name}`, target] as const),
  ];
  for (const [key, target] of mounts) {
    const existing = volumeNames.get(key);
    if (existing) sharedVolumes[existing] = target;
    else {
      const local = `data-${volumeNames.size}`;
      namedVolumes[local] = target;
      volumeNames.set(key, `halfcloud-${serviceId}-${local}`);
    }
  }
  return { namedVolumes, sharedVolumes };
}

// Resolve once per new preview. All selected Services can reference the same
// generated password, without putting source credentials into the recipe.
export function forkEnvironments(services: ForkService[], urls: Map<string, string>) {
  const secrets = new Map<string, string>();
  const expand = (value: string) => value.replace(/\{\{(secret|url):([^{}]*)\}\}/g, (_, kind, name: string) => {
    if (kind === 'url') {
      const url = urls.get(name);
      if (!url) throw new ForkError(`No public Service named ${name} in the preview`);
      return url;
    }
    if (!/^[\w-]{1,64}$/.test(name)) throw new ForkError('Invalid preview secret name');
    if (!secrets.has(name)) secrets.set(name, randomBytes(32).toString('hex'));
    return secrets.get(name)!;
  });
  return services.map(({ environment }) => Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, expand(value)])));
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export class ForkRecipeStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(dataDir, 'halfcloud.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS fork_recipes (
        id TEXT PRIMARY KEY, source_app_id TEXT NOT NULL, recipe TEXT NOT NULL,
        summary TEXT NOT NULL, token_hash TEXT UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS preview_deployments (
        id TEXT PRIMARY KEY,
        recipe_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        started_at TEXT NOT NULL,
        summary TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS initial_deployment_steps (
        app_id TEXT PRIMARY KEY,
        steps TEXT NOT NULL
      ) STRICT;
      UPDATE preview_deployments
      SET summary = json_set(summary, '$.status', 'interrupted')
      WHERE json_extract(summary, '$.status') = 'running';`);
  }

  save(input: Omit<ForkRecipe, 'id'>, existingId?: string) {
    const id = existingId ?? randomUUID();
    const ttlHours = input.ttlHours ?? defaultForkTtlHours;
    const summary = { id, name: input.name, sourceAppId: input.sourceAppId, services: input.services.map((s) => s.name),
      seeded: !!input.seed, ttlHours, inheritEnvironment: input.inheritEnvironment ?? false };
    const recipe = JSON.stringify({ ...input, id, ttlHours });
    if (existingId) {
      const row = this.db.prepare(`UPDATE fork_recipes SET recipe = ?, summary = ? WHERE id = ? AND source_app_id = ?
        RETURNING token_hash IS NOT NULL AS active`).get(recipe, JSON.stringify(summary), id, input.sourceAppId);
      if (!row) throw new ForkError('Choose a recipe belonging to this source App');
      return { ...summary, hasToken: Boolean(row.active) };
    }
    this.db.prepare('INSERT INTO fork_recipes(id, source_app_id, recipe, summary) VALUES (?, ?, ?, ?)')
      .run(id, input.sourceAppId, recipe, JSON.stringify(summary));
    return { ...summary, hasToken: false };
  }

  initialSteps(appId: string): PreviewSetupStep[] {
    const row = this.db.prepare('SELECT steps FROM initial_deployment_steps WHERE app_id = ?').get(appId);
    return row ? JSON.parse(String(row.steps)) : [];
  }

  recordInitialStep(appId: string, step: PreviewSetupStep) {
    const steps = this.initialSteps(appId);
    if (steps.length >= 30 || steps.some((entry) => isDeepStrictEqual(entry, step))) return;
    this.db.prepare(`INSERT INTO initial_deployment_steps(app_id, steps) VALUES (?, ?)
      ON CONFLICT(app_id) DO UPDATE SET steps = excluded.steps`).run(appId, JSON.stringify([...steps, step]));
  }

  list() {
    return this.db.prepare('SELECT summary, token_hash IS NOT NULL AS active FROM fork_recipes ORDER BY rowid DESC').all()
      .map((row) => ({ ttlHours: defaultForkTtlHours, inheritEnvironment: false, ...JSON.parse(String(row.summary)), hasToken: !!row.active }));
  }

  setEnvironmentInheritance(id: string, enabled: boolean) {
    const json = JSON.stringify(enabled);
    const changed = this.db.prepare(`UPDATE fork_recipes
      SET recipe = json_set(recipe, '$.inheritEnvironment', json(?)), summary = json_set(summary, '$.inheritEnvironment', json(?))
      WHERE id = ?`).run(json, json, id).changes;
    if (!changed) throw new ForkError('Fork recipe not found', 404);
  }

  setLifetime(id: string, hours: number) {
    const ttlHours = forkTtlHoursSchema.parse(hours);
    const row = this.db.prepare(`UPDATE fork_recipes
      SET recipe = json_set(recipe, '$.ttlHours', ?), summary = json_set(summary, '$.ttlHours', ?)
      WHERE id = ? RETURNING summary`).get(ttlHours, ttlHours, id);
    if (!row) throw new ForkError('Fork recipe not found', 404);
    return { recipeId: id, name: JSON.parse(String(row.summary)).name as string, ttlHours };
  }

  lifetime(id: string) {
    const row = this.db.prepare("SELECT json_extract(recipe, '$.ttlHours') AS hours FROM fork_recipes WHERE id = ?").get(id);
    if (row) return forkTtlHoursSchema.parse(row.hours ?? defaultForkTtlHours);
  }

  seedStatus(id: string) {
    const recipe = this.get(id);
    const service = recipe.services.find((entry) => entry.serviceId === recipe.seed?.serviceId);
    return {
      recipeId: id, name: recipe.name, seedService: service?.name ?? null,
      preparationSteps: recipe.seed?.before?.length ?? 0,
      savedMigrations: recipe.services.filter((entry) => entry.update?.preDeployCommand).map((entry) => entry.name),
    };
  }

  setSeedPreparation(id: string, commands: string[][]) {
    const before = previewSeedPreparationSchema.parse(commands);
    const { seed, services } = this.get(id);
    if (!seed || !services.some((entry) => entry.serviceId === seed.serviceId)) {
      throw new ForkError('This preview recipe has no seed Service');
    }
    this.db.prepare(`UPDATE fork_recipes SET recipe = json_set(recipe, '$.seed.before', json(?)) WHERE id = ?`)
      .run(JSON.stringify(before), id);
    return this.seedStatus(id);
  }

  recordDeployment(attempt: PreviewDeployment) {
    this.db.prepare(`INSERT INTO preview_deployments(id, recipe_id, branch, started_at, summary)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET summary = excluded.summary`)
      .run(attempt.id, attempt.recipeId, attempt.branch, attempt.startedAt, JSON.stringify(attempt));
    if (attempt.status !== 'running') {
      this.db.exec(`DELETE FROM preview_deployments WHERE id IN (
        SELECT id FROM preview_deployments WHERE json_extract(summary, '$.status') <> 'running'
        ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET 100
      )`);
    }
  }

  listDeployments(filter: { id?: string; recipeId?: string; branch?: string }) {
    return this.db.prepare(`SELECT summary FROM preview_deployments
      WHERE (? IS NULL OR id = ?) AND (? IS NULL OR recipe_id = ?) AND (? IS NULL OR branch = ?)
      ORDER BY started_at DESC, rowid DESC LIMIT 10`)
      .all(filter.id ?? null, filter.id ?? null, filter.recipeId ?? null, filter.recipeId ?? null, filter.branch ?? null, filter.branch ?? null)
      .map((row) => JSON.parse(String(row.summary)) as PreviewDeployment);
  }

  get(id: string): ForkRecipe {
    const row = this.db.prepare('SELECT recipe FROM fork_recipes WHERE id = ?').get(id);
    if (!row) throw new ForkError('Fork recipe not found', 404);
    return JSON.parse(String(row.recipe));
  }

  issueToken(id: string) {
    const token = `hc_${randomBytes(32).toString('base64url')}`;
    if (!this.db.prepare('UPDATE fork_recipes SET token_hash = ? WHERE id = ?').run(digest(token), id).changes) throw new ForkError('Fork recipe not found', 404);
    return { token };
  }

  authenticate(header?: string): ForkRecipe | undefined {
    const token = /^Bearer (hc_[\w-]{43})$/i.exec(header ?? '')?.[1];
    if (!token) return;
    const row = this.db.prepare('SELECT recipe FROM fork_recipes WHERE token_hash = ?').get(digest(token));
    if (row) return JSON.parse(String(row.recipe));
  }

  revoke(id: string) { this.db.prepare('UPDATE fork_recipes SET token_hash = NULL WHERE id = ?').run(id); }
  delete(id: string) { this.db.prepare('DELETE FROM fork_recipes WHERE id = ?').run(id); }
  deleteSource(appId: string) {
    this.db.prepare('DELETE FROM fork_recipes WHERE source_app_id = ?').run(appId);
    this.db.prepare('DELETE FROM initial_deployment_steps WHERE app_id = ?').run(appId);
  }
  close() { this.db.close(); }
}
