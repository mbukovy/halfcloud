import { createConnection } from 'node:net';
import { z } from 'zod';

const statusSchema = z.object({
  available: z.literal(true),
  automaticSecurityUpdates: z.boolean(),
  rebootRequired: z.boolean(),
  running: z.boolean(),
  checkedAt: z.string().nullable(),
  pendingUpdates: z.number().int().nonnegative().nullable(),
  securityUpdates: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  history: z.array(z.object({ at: z.string(), action: z.string(), result: z.string() })).max(50),
});

export class MaintenanceService {
  constructor(private readonly socketPath = '/run/halfcloud-maintenance.sock') {}

  private request(input: { operation: 'status' } | { operation: 'setPolicy'; enabled: boolean }) {
    return new Promise<z.infer<typeof statusSchema>>((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      let output = '';
      const fail = () => {
        socket.destroy();
        reject(new Error('VPS maintenance service unavailable. Run the HalfCloud updater to install it, or check halfcloud-maintenance.socket.'));
      };
      socket.setTimeout(5000, fail);
      socket.on('error', fail);
      socket.on('connect', () => socket.write(`${JSON.stringify(input)}\n`));
      socket.on('data', (chunk) => {
        output += chunk.toString('utf8');
        if (output.length > 32768) return fail();
        if (!output.includes('\n')) return;
        socket.destroy();
        try {
          resolve(statusSchema.parse(JSON.parse(output.trim())));
        } catch {
          fail();
        }
      });
      socket.on('end', () => { if (!output.includes('\n')) fail(); });
    });
  }

  async getStatus() {
    try {
      return await this.request({ operation: 'status' });
    } catch (error) {
      return { available: false as const, error: (error as Error).message };
    }
  }

  setPolicy(enabled: boolean) {
    return this.request({ operation: 'setPolicy', enabled: z.boolean().parse(enabled) });
  }
}

export const maintenance = new MaintenanceService();
