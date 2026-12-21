import { execFile } from 'node:child_process';
import { readdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { ApplicationService } from './applications.js';
import { hostCategory, maintenance } from './maintenance.js';

const category = z.enum([...hostCategory.options, 'npmCache', 'buildCache', 'unusedImages']);
export const cleanupInput = z.object({ categories: category.array().min(1).max(category.options.length) }).strict();
type Runtime = Pick<ApplicationService, 'diskUsage' | 'listUnusedImages' | 'pruneBuildCache' | 'pruneUnusedImages'>;

async function filesystems() {
  const disks = new Map<number, { paths: string[]; totalBytes: number; availableBytes: number }>();
  for (const path of ['/', '/var', '/var/log', '/var/log/journal', '/run/log/journal', '/var/cache/apt/archives',
    '/var/lib/systemd/coredump', homedir(), `${homedir()}/.local/share/docker`]) {
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    const existing = disks.get(info.dev);
    if (existing) existing.paths.push(path);
    else {
      const fs = await statfs(path).catch(() => null);
      if (!fs) continue;
      disks.set(info.dev, { paths: [path], totalBytes: fs.blocks * fs.bsize, availableBytes: fs.bavail * fs.bsize });
    }
  }
  return [...disks.values()];
}

async function npmCache(remove: boolean) {
  const path = '/home/halfcloudrunner/.npm/_cacache';
  if (homedir() !== '/home/halfcloudrunner') throw new Error('HalfCloud runner cache unavailable');
  try {
    if (await realpath(path) !== path) throw new Error('Unexpected npm cache location');
    if (remove) {
      // The cache root is a systemd writable mount inside a read-only home.
      for (const entry of await readdir(path)) await rm(`${path}/${entry}`, { recursive: true, force: true });
      return 'completed';
    }
    const { stdout } = await promisify(execFile)('/usr/bin/du', ['-sx', '-B1', path], { timeout: 20000 });
    return Number.parseInt(stdout, 10);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return remove ? 'already empty' : 0;
    throw error;
  }
}

const failure = (error: unknown) => ({ error: error instanceof Error ? error.message : 'Operation failed' });

export async function analyzeDisk(runtime: Runtime) {
  const [disks, host, docker, unusedImages, npmCacheBytes] = await Promise.all([
    filesystems(), maintenance.diskUsage().catch(failure), runtime.diskUsage().catch(failure),
    runtime.listUnusedImages().then(({ images, totalSize }) => ({ count: images.length, listedBytes: totalSize })).catch(failure),
    npmCache(false).catch(failure),
  ]);
  return { disks, host, docker, unusedImages, npmCacheBytes };
}

export async function cleanDisk(runtime: Runtime, input: z.infer<typeof cleanupInput>) {
  const selected = new Set(input.categories);
  const before = await filesystems();
  const host = hostCategory.options.filter(key => selected.has(key));
  const results = {
    ...(host.length && { host: await maintenance.cleanDisk(host).catch(failure) }),
    ...(selected.has('npmCache') && { npmCache: await npmCache(true).catch(failure) }),
    ...(selected.has('unusedImages') && { unusedImages: await runtime.pruneUnusedImages().catch(failure) }),
    ...(selected.has('buildCache') && { buildCache: await runtime.pruneBuildCache().catch(failure) }),
  };
  return { results, before, after: await filesystems() };
}
