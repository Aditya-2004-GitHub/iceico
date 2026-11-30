import { describe, expect, it } from 'vitest';
import { parseWorkerEnv } from '../config/env.js';

describe('Worker Foundation', () => {
  it('parses valid worker environment configuration', () => {
    const env = parseWorkerEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REDIS_URL: 'redis://localhost:6379',
      APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      WORKER_CONCURRENCY: '4',
      WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
    });

    expect(env.REDIS_URL).toBe('redis://localhost:6379');
    expect(env.APP_DATABASE_URL).toBe('postgresql://app_user:test@localhost:5433/test');
    expect(env.WORKER_CONCURRENCY).toBe(4);
    expect(env.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(5000);
  });

  it('fails fast when REDIS_URL or APP_DATABASE_URL is missing', () => {
    expect(() =>
      parseWorkerEnv({
        NODE_ENV: 'test',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      }),
    ).toThrow('Invalid worker environment configuration');

    expect(() =>
      parseWorkerEnv({
        NODE_ENV: 'test',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow('Invalid worker environment configuration');
  });
});
