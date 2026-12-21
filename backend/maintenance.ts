import { createConnection } from 'node:net';
import { z } from 'zod';

export const updateMode = z.enum(['off', 'security', 'all']);

const statusSchema = z.object({
  available: z.literal(true),
  automaticSecurityUpdates: z.boolean(),
  automaticUpdateMode: updateMode.optional(),
  rebootRequired: z.boolean(),
  running: z.boolean(),
  checkedAt: z.string().nullable(),
  pendingUpdates: z.number().int().nonnegative().nullable(),
  securityUpdates: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  history: z.array(z.object({ at: z.string(), action: z.string(), result: z.string() })).max(50),
});

export const hostCategory = z.enum(['journal', 'rotatedLogs', 'aptCache', 'coreDumps']);
const bytes = z.number().int().nonnegative().nullable();
const diskSchema = z.object({ directoryBytes: z.record(z.string(), bytes), categoryBytes: z.record(hostCategory, bytes) });
const cleanupSchema = z.object({ results: z.partialRecord(hostCategory, z.enum(['completed', 'failed', 'maintenance busy'])) });

export class MaintenanceService {
  constructor(private readonly socketPath = '/run/halfcloud-maintenance.sock') {}

  private request<T>(input: object, schema: z.ZodType<T>, timeout = 5000) {
    return new Promise<T>((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      let output = '';
      const fail = () => {
        socket.destroy();
        reject(new Error('VPS maintenance service unavailable. Run the HalfCloud updater to install it, or check halfcloud-maintenance.socket.'));
      };
      socket.setTimeout(timeout, fail);
      socket.on('error', fail);
      socket.on('connect', () => socket.write(`${JSON.stringify(input)}\n`));
      socket.on('data', (chunk) => {
        output += chunk.toString('utf8');
        if (output.length > 32768) return fail();
        if (!output.includes('\n')) return;
        socket.destroy();
        try {
          const result = JSON.parse(output.trim());
          if (result?.error === 'Disk maintenance busy') return reject(new Error(result.error));
          resolve(schema.parse(result));
        } catch {
          fail();
        }
      });
      socket.on('end', () => { if (!output.includes('\n')) fail(); });
    });
  }

  async getStatus() {
    try {
      return await this.request({ operation: 'status' }, statusSchema);
    } catch (error) {
      return { available: false as const, error: (error as Error).message };
    }
  }

  setPolicy(enabled: boolean) {
    return this.request({ operation: 'setPolicy', enabled: z.boolean().parse(enabled) }, statusSchema);
  }

  setUpdateMode(mode: z.infer<typeof updateMode>) {
    return this.request({ operation: 'setPolicy', mode: updateMode.parse(mode) }, statusSchema);
  }

  diskUsage() {
    return this.request({ operation: 'diskUsage' }, diskSchema, 45000);
  }

  cleanDisk(categories: z.infer<typeof hostCategory>[]) {
    return this.request({ operation: 'cleanDisk', categories: hostCategory.array().nonempty().parse(categories) }, cleanupSchema, 100000);
  }
}

export const maintenance = new MaintenanceService();
