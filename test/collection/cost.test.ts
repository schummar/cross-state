// @vitest-environment node
import { createCollection } from '@collection/collection';
import { ServerConnection, type CollectionDownMessage } from '@collection/connection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { MongoStore } from '@collection/mongodb';
import { ServerCollection } from '@collection/server';
import type { CollectionStore } from '@collection/store';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { z } from 'zod';

/**
 * What the server costs: bytes on the wire per change, memory per changelog entry, time for bulk writes.
 * The numbers are printed, so they can be compared between versions. The assertions guard the improvements.
 *
 * The MongoDB part needs a replica set: Set MONGODB_URI - otherwise a temporary one is started, if possible.
 */

const Job = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['queued', 'running', 'done']),
  progress: z.number(),
  owner: z.object({ id: z.string(), name: z.string() }),
  history: z.array(z.object({ at: z.number(), message: z.string() })),
});
type Job = z.infer<typeof Job>;

const jobCollection = createCollection({
  domain: 'job',
  schema: Job,
  id: 'id',
  authorizeWrite: 'allow-all',
});

function createJob(id: number, historyLength = 20): Job {
  return {
    id: `job-${id}`,
    name: `Index job number ${id} for the main catalogue`,
    status: 'running',
    progress: 0,
    owner: { id: `user-${id % 7}`, name: `User ${id % 7}` },
    history: Array.from({ length: historyLength }, (_, index) => ({
      at: 1_700_000_000_000 + index * 1000,
      message: `Step ${index} of job ${id} finished without problems`,
    })),
  };
}

/** One progress tick: progress goes up and a line is added to the history. */
function tick(job: Job): Job {
  const step = job.history.length;
  return {
    ...job,
    progress: job.progress + 1,
    history: [
      ...job.history,
      { at: 1_700_000_000_000 + step * 1000, message: `Step ${step} of ${job.id} finished` },
    ],
  };
}

/** Counts what the server sends - as the JSON that a transport would send. */
class MeasuringConnection extends ServerConnection {
  bytes = 0;
  frames = 0;
  messages: CollectionDownMessage[] = [];

  send(_domain: string, messages: CollectionDownMessage[]): void {
    this.frames++;
    this.bytes += JSON.stringify(messages).length;
    this.messages.push(...messages);
  }

  close(): void {
    this.notifyClose();
  }

  reset(): void {
    this.bytes = 0;
    this.frames = 0;
    this.messages = [];
  }
}

class CopyingStore extends InMemoryStore<typeof jobCollection> {
  override put(...args: Parameters<InMemoryStore<typeof jobCollection>['put']>) {
    return structuredClone(super.put(...args));
  }
}

async function settle(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    await new Promise((resolve) => setTimeout(resolve));
  }
}

/** A server with one connection that is subscribed to everything and in sync. */
async function subscribed(store: CollectionStore<typeof jobCollection>, changelogSize?: number) {
  const server = new ServerCollection({
    collection: jobCollection,
    store,
    changelogSize,
    watermarkInterval: 0,
  });
  await server.ready;

  const connection = new MeasuringConnection();
  server.connect(connection);
  connection.receive('job', [['enable', 'all', {}, null]]);
  await settle();
  connection.reset();

  return { server, connection };
}

const results: Record<string, string | number> = {};

afterAll(() => {
  // oxlint-disable-next-line no-console
  console.log('\nCollection cost\n' + JSON.stringify(results, null, 2));
});

describe('bytes per change', () => {
  test('progress ticks of a job with a growing history', async () => {
    const store = new InMemoryStore({ collection: jobCollection, initialData: [createJob(1)] });
    const { server, connection } = await subscribed(store);

    let job = createJob(1);
    for (let index = 0; index < 50; index++) {
      job = tick(job);
      await server.put(job);
    }
    await settle();

    results['bytes per progress tick (history 20..70)'] = Math.round(connection.bytes / 50);
    results['item size at the end'] = JSON.stringify(job).length;
    // Only the new history line and the progress are sent
    expect(connection.bytes / 50).toBeLessThan(300);
    server.dispose();
  });

  test('a sweep that writes 500 unchanged items', async () => {
    const jobs = Array.from({ length: 500 }, (_, index) => createJob(index));
    const store = new InMemoryStore({ collection: jobCollection, initialData: jobs });
    const { server, connection } = await subscribed(store);
    const seqBefore = store.getState().seq;

    for (const job of jobs) {
      await server.put(structuredClone(job));
    }
    await settle();

    results['unchanged sweep of 500: bytes sent'] = connection.bytes;
    results['unchanged sweep of 500: new versions'] = store.getState().seq - seqBefore;
    expect(connection.bytes).toBe(0);
    expect(store.getState().seq).toBe(seqBefore);
    server.dispose();
  });
});

describe('changelog memory', () => {
  const gc = (globalThis as { gc?: () => void }).gc;

  test.skipIf(!gc)('memory per changelog entry', async () => {
    const count = 1000;
    const jobs = Array.from({ length: count }, (_, index) => createJob(index));
    // Like a database: Records are fresh copies, not shared with what the store keeps
    const store = new CopyingStore({ collection: jobCollection, initialData: jobs });

    const measure = async (changelogSize: number) => {
      const server = new ServerCollection({
        collection: jobCollection,
        store,
        changelogSize,
        watermarkInterval: 0,
      });
      await server.ready;

      gc!();
      const before = process.memoryUsage().heapUsed;

      // Every item is replaced once - the store then holds the new items, the log whatever it keeps of the changes
      for (const job of jobs) {
        await server.put({ ...structuredClone(job), progress: job.progress + changelogSize + 1 });
      }

      gc!();
      const after = process.memoryUsage().heapUsed;
      server.dispose();
      return after - before;
    };

    // Same writes with and without a log: the difference is what the log holds
    const withoutLog = await measure(0);
    const withLog = await measure(count);
    const perEntry = Math.round((withLog - withoutLog) / count);

    results['item size (JSON)'] = JSON.stringify(jobs[0]).length;
    results['changelog bytes per entry (heap)'] = perEntry;
    expect(perEntry).toBeGreaterThan(0);
  });
});

describe('MongoDB', () => {
  let client: MongoClient | undefined;
  let stop: (() => Promise<unknown>) | undefined;
  const databases: string[] = [];

  beforeAll(async () => {
    try {
      let uri = process.env.MONGODB_URI;

      if (!uri) {
        const { MongoMemoryReplSet } = await import('mongodb-memory-server');
        const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        stop = () => replSet.stop();
        uri = replSet.getUri();
      }

      client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 5000 });
    } catch (error) {
      console.warn('MongoDB is not available, skipping:', String(error));
    }
  }, 300_000);

  afterAll(async () => {
    for (const db of databases) {
      await client?.db(db).dropDatabase();
    }
    await client?.close();
    await stop?.();
  });

  async function mongoSetup(initialData: Job[] = []) {
    const db = `cross-state-cost-${process.pid}-${Date.now()}-${databases.length}`;
    databases.push(db);
    const store = new MongoStore({ collection: jobCollection, client: client!, db });
    const server = new ServerCollection({ collection: jobCollection, store, watermarkInterval: 0 });
    await server.ready;

    for (const job of initialData) {
      await store.put(job);
    }

    return { store, server };
  }

  test('500 puts, one by one', async (context) => {
    if (!client) {
      context.skip();
    }

    const { store, server } = await mongoSetup();
    const jobs = Array.from({ length: 500 }, (_, index) => createJob(index));

    const start = performance.now();
    for (const job of jobs) {
      await server.put(job);
    }
    results['mongo: 500 new items, one by one (ms)'] = Math.round(performance.now() - start);

    const again = performance.now();
    for (const job of jobs) {
      await server.put(structuredClone(job));
    }
    results['mongo: 500 unchanged items, one by one (ms)'] = Math.round(performance.now() - again);

    const changed = performance.now();
    for (const job of jobs) {
      await server.put({ ...job, progress: 1 });
    }
    results['mongo: 500 changed items, one by one (ms)'] = Math.round(performance.now() - changed);

    server.dispose();
    await store.close();
  }, 120_000);

  test('500 puts, as one batch', async (context) => {
    if (!client) {
      context.skip();
    }

    const { store, server } = await mongoSetup();
    const jobs = Array.from({ length: 500 }, (_, index) => createJob(index));
    const connection = new MeasuringConnection();
    server.connect(connection);
    connection.receive('job', [['enable', 'all', {}, null]]);
    await settle();
    connection.reset();

    const start = performance.now();
    await server.putMany(jobs);
    results['mongo: 500 new items, batch (ms)'] = Math.round(performance.now() - start);

    const again = performance.now();
    await server.putMany(jobs.map((job) => structuredClone(job)));
    results['mongo: 500 unchanged items, batch (ms)'] = Math.round(performance.now() - again);

    const changed = performance.now();
    await server.putMany(jobs.map((job) => ({ ...job, progress: 1 })));
    results['mongo: 500 changed items, batch (ms)'] = Math.round(performance.now() - changed);

    await settle();
    results['mongo: frames sent for 2 batches of 500'] = connection.frames;
    expect(connection.frames).toBe(2);
    expect(
      connection.messages.filter((message) => message[0] === 'update' || message[0] === 'patch'),
    ).toHaveLength(1000);

    server.dispose();
    await store.close();
  }, 120_000);
});
