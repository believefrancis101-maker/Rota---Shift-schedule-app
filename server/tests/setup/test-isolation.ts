import { vi } from 'vitest';
import { configureTestEnvironment } from '../support/test-env-guard.js';
import { resolveDbSuiteFromEnv } from '../support/suite-identity.js';

configureTestEnvironment(resolveDbSuiteFromEnv());

vi.mock('ioredis', () => {
  class FakeRedis {
    public readonly __testRedisStub = true;
    public status = 'ready';

    public on = vi.fn(function (this: FakeRedis) {
      return this;
    });

    public connect = vi.fn(async () => {});
    public quit = vi.fn(async () => 'OK');
    public disconnect = vi.fn(() => undefined);
    public exists = vi.fn(async () => 0);
    public get = vi.fn(async () => null);
    public set = vi.fn(async () => 'OK');
    public del = vi.fn(async () => 0);
    public duplicate = vi.fn(() => new FakeRedis());
  }

  return {
    Redis: FakeRedis,
    Cluster: FakeRedis,
    default: FakeRedis,
  };
});

// BullMQ imports this constant directly; keep it available without loading real ioredis.
vi.mock('ioredis/built/utils', () => ({
  CONNECTION_CLOSED_ERROR_MSG: 'Connection is closed.',
}));

vi.mock('../../src/modules/notifications/queue.js', () => ({
  notificationQueue: {
    __testQueueStub: true,
    add: vi.fn(async () => undefined),
    on: vi.fn(),
    close: vi.fn(async () => undefined),
    getJob: vi.fn(async () => null),
    obliterate: vi.fn(async () => undefined),
  },
}));
