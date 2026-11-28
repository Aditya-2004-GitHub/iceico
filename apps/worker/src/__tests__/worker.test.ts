import { describe, expect, it } from 'vitest';
import { parseWorkerEnv } from '../config/env.js';

describe('Worker Foundation', () => {
  it('parses valid worker environment configuration', () => {
    const env = parseWorkerEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REDIS_URL: 'redis://localhost:6379',
      WORKER_CONCURRENCY: '4',
      WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
    });

    expect(env.REDIS_URL).toBe('redis://localhost:6379');
    expect(env.WORKER_CONCURRENCY).toBe(4);
    expect(env.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(5000);
  });

  it('fails fast when REDIS_URL is missing', () => {
    expect(() => parseWorkerEnv({ NODE_ENV: 'test' })).toThrow(
      'Invalid worker environment configuration',
    );
  });
});
