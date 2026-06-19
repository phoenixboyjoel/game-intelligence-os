/**
 * Typed agent error carrying a queue routing category (15-job-queue §10.1), so the worker can
 * route an agent failure (retry / DLQ / gate) the same way as an adapter failure. Agent code throws
 * this; the worker's runAgent wrapper maps it via failJob. No secrets in `message` (13-security §2).
 */
import type { ErrorCategory } from '../queue/lanes.js';

export class AgentError extends Error {
  constructor(
    readonly category: ErrorCategory,
    message: string,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}
