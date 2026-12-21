import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MaintenanceService } from '../dist/backend/maintenance.js';
import { cleanDisk, cleanupInput } from '../dist/backend/disk.js';

test('cleanup continues after protected image refusal and measures available space', async () => {
  assert.throws(() => cleanupInput.parse({ categories: ['unusedVolumes'] }));
  assert.throws(() => cleanupInput.parse({ categories: ['journal'], path: '/var' }));
  const report = await cleanDisk({
    async pruneUnusedImages() { throw new Error('Update needs recovery'); },
    async pruneBuildCache() { return { spaceReclaimed: 128 }; },
  }, { categories: ['unusedImages', 'buildCache'] });
  assert.deepEqual(report.results, { unusedImages: { error: 'Update needs recovery' }, buildCache: { spaceReclaimed: 128 } });
  assert.ok(report.before[0].availableBytes >= 0);
  assert.ok(report.after[0].availableBytes >= 0);
});

test('host maintenance policies, scheduling, failure handling and APT configuration', () => {
  execFileSync('/usr/bin/python3', ['-B', 'tests/maintenance-host.test.py'], { stdio: 'pipe' });
});

test('maintenance client handles fragmented status and sends only structured policy', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'halfcloud-maintenance-'));
  const socketPath = path.join(directory, 'worker.sock');
  const requests = [];
  const result = { available: true, automaticSecurityUpdates: true, rebootRequired: true,
    running: false, checkedAt: null, pendingUpdates: null, securityUpdates: null, error: null, history: [] };
  const server = createServer((socket) => {
    socket.once('data', (chunk) => {
      requests.push(JSON.parse(chunk.toString()));
      const response = JSON.stringify(requests.at(-1).mode ? { ...result, automaticUpdateMode: 'all' } : result);
      socket.write(response.slice(0, 10));
      setTimeout(() => socket.end(`${response.slice(10)}\n`), 5);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const client = new MaintenanceService(socketPath);
    assert.deepEqual(await client.getStatus(), result);
    assert.deepEqual(await client.setPolicy(true), result);
    assert.deepEqual(await client.setUpdateMode('all'), { ...result, automaticUpdateMode: 'all' });
    assert.deepEqual(requests, [{ operation: 'status' }, { operation: 'setPolicy', enabled: true }, { operation: 'setPolicy', mode: 'all' }]);
    assert.throws(() => client.setPolicy('true'));
    assert.throws(() => client.setUpdateMode('reboot'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('missing service is unavailable and cannot pretend a policy was saved', async () => {
  const client = new MaintenanceService('/tmp/halfcloud-nonexistent-maintenance.sock');
  assert.equal((await client.getStatus()).available, false);
  await assert.rejects(client.setPolicy(true), /unavailable/);
});

test('malformed worker response is rejected', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'halfcloud-maintenance-'));
  const socketPath = path.join(directory, 'worker.sock');
  const server = createServer((socket) => socket.once('data', () => socket.end('{"available":true}\n')));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    assert.equal((await new MaintenanceService(socketPath).getStatus()).available, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
