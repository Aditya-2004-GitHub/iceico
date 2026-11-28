import pino from 'pino';

export function createWorkerLogger(level: string) {
  return pino({
    level,
    base: { service: 'worker' },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export type WorkerLogger = ReturnType<typeof createWorkerLogger>;
