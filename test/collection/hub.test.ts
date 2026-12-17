import { alice, bob, Email, exampleEmails, sortById, type User } from './fixtures';
import { createClientCollection } from '@collection/client';
import { createCollection } from '@collection/collection';
import { DirectConnection } from '@collection/directConnection';
import { InMemoryStore } from '@collection/inMemoryStore';
import { ServerCollection, ServerCollectionHub } from '@collection/server';
import { describe, expect, test, vi } from 'vite-plus/test';

const ids = (items: Iterable<{ id: string }>) => sortById(items).map((x) => x.id);

/** One collection per workspace, the same definition with another domain. */
function workspaceCollection(workspace: string) {
  return createCollection({
    domain: `emails:${workspace}`,
    schema: Email,
    id: 'id',
    authorizeRead: (user: User) => workspace !== 'secret' || user.id === alice.id,
  });
}

function setup() {
  const servers = new Map<string, ServerCollection<ReturnType<typeof workspaceCollection>>>();
  const resolve = vi.fn(async (domain: string) => {
    await new Promise((r) => setTimeout(r, 5));
    const workspace = domain.split(':')[1];
    if (!domain.startsWith('emails:') || !workspace || workspace === 'missing') return undefined;
    let server = servers.get(workspace);
    if (!server) {
      const collection = workspaceCollection(workspace);
      server = new ServerCollection({
        collection,
        store: new InMemoryStore({
          collection,
          initialData: exampleEmails.filter((email) =>
            email.id.startsWith(workspace === 'a' ? '1' : '2'),
          ),
        }),
      });
      servers.set(workspace, server);
    }
    return server;
  });
  const hub = new ServerCollectionHub({ resolve });

  function client(workspace: string, user: User = alice) {
    const link = new DirectConnection<User>({
      user,
      accept: (connection) => hub.connect(connection),
    });
    return createClientCollection({
      collection: workspaceCollection(workspace),
      connection: link.client,
    });
  }

  return { hub, resolve, servers, client };
}

describe('hub with collections on demand', () => {
  test('starts a collection when a client first asks for it', async () => {
    const { client, resolve, servers } = setup();
    const a = client('a');
    const b = client('b');

    expect(ids(await a.get({}))).toEqual(
      ids(exampleEmails.filter((email) => email.id.startsWith('1'))),
    );
    expect(ids(await b.get({}))).toEqual(
      ids(exampleEmails.filter((email) => email.id.startsWith('2'))),
    );
    expect(servers.size).toBe(2);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test('resolves a domain once per connection and keeps messages in order', async () => {
    const { client, resolve } = setup();
    const a = client('a');
    const [first, second] = await Promise.all([a.get({}), a.get({ subject: { $ne: 'x' } })]);

    expect(first.length).toBeGreaterThan(0);
    expect(ids(second)).toEqual(ids(first));
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test('changes on the server reach connected clients live', async () => {
    const { client, servers } = setup();
    const a = client('a');
    const query = a.getQuery({});
    await a.get({});
    const created = { ...exampleEmails[0]!, id: '1-new', subject: 'new' };
    await servers.get('a')!.put(created);

    await vi.waitFor(() => expect(ids(query.get().items)).toContain('1-new'));
  });

  test('the collection’s own rules apply', async () => {
    const { client } = setup();

    const forbidden = client('secret', bob).getQuery({});
    const unsubscribe = forbidden.subscribe(() => undefined);
    await vi.waitFor(() => expect(forbidden.get().error).toBeTruthy());
    unsubscribe();
    expect((await client('secret', alice).get({})).length).toBeGreaterThan(0);
  });

  test('unknown domains are ignored', async () => {
    const { client, resolve } = setup();
    const missing = client('missing');
    const query = missing.getQuery({});
    const unsubscribe = query.subscribe(() => undefined);
    await new Promise((r) => setTimeout(r, 30));

    expect(query.get().status).toBe('pending');
    expect(resolve).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
