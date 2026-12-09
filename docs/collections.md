# Collections

_Experimental - the API may still change._

A collection is a set of items that lives on a server and is kept in sync with any number of clients.

- Clients subscribe to **queries** and get exactly the matching items - a whole collection or a tiny part of it.
- Every later change arrives **live**: new items, updates, deletes, and items that start or stop matching a query.
- After a **reconnect** or a longer **offline** phase, clients catch up with what they missed instead of loading everything again.
- Writes are **optimistic**: visible at once, confirmed by the server later, rolled back if refused.
- The server decides per user what can be **read and written**.
- Queries and items are **typed end to end**.

```
npm install cross-state
```

| Import                           | Contains                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `cross-state/collection`         | everything for client and server                                                     |
| `cross-state/collection/react`   | `useCollection`, `useCollectionQuery`, `useCollectionItem`, `useCollectionItemQuery` |
| `cross-state/collection/zod`     | `filterSchema` (optional, needs `zod`)                                               |
| `cross-state/collection/mongodb` | `MongoStore` (optional, needs `mongodb`)                                             |

## Quick start

### Define a collection

The definition is shared by client and server. Items are described by a schema of any library that implements [Standard Schema](https://standardschema.dev) - zod, valibot, arktype and others.

```ts
// shared/todos.ts
import { createCollection } from 'cross-state/collection';
import { z } from 'zod';

export type Todo = z.infer<typeof Todo>;
export const Todo = z.object({
  id: z.string(),
  userId: z.string(),
  title: z.string(),
  done: z.boolean(),
  dueOn: z.date().optional(),
});

export const todos = createCollection({
  domain: 'todos', // unique name, used to route messages
  schema: Todo,
  id: 'id', // the field that identifies an item
  authorizeWrite: 'allow-all', // let everybody write - see "Authorization" for real rules
});
```

Items whose type is defined elsewhere, such as responses of an external API, don't need a full schema. `typedSchema<T>()` types them as `T` and lets the schema check only what the collection relies on. `T` must fit the schema's output:

```ts
import { createCollection, typedSchema } from 'cross-state/collection';

export const repos = createCollection({
  domain: 'repos',
  schema: typedSchema<GitRepository>()(z.looseObject({ id: z.string() })),
  id: 'id',
});
```

### Start a server

A `ServerCollection` connects a collection with a store. Every incoming socket becomes a connection.

```ts
// server.ts
import { todos } from './shared/todos';
import {
  CLOSE_UNAUTHORIZED,
  COLLECTION_DEFLATE,
  InMemoryStore,
  ServerCollection,
  ServerCollectionHub,
  WebSocketServerConnection,
} from 'cross-state/collection';
import { WebSocketServer } from 'ws';

const todoServer = new ServerCollection({
  collection: todos,
  store: new InMemoryStore({ collection: todos }),
});

// A hub bundles several collections, so they share one socket per client
const hub = new ServerCollectionHub({ collections: [todoServer] });

new WebSocketServer({
  port: 8080,
  perMessageDeflate: COLLECTION_DEFLATE,
  // Nothing a client sends is larger - and `ws` would otherwise buffer up to 100 MiB per message
  maxPayload: 1_000_000,
  // Browsers send cookies with WebSocket requests of any page. Only accept your own.
  verifyClient: ({ origin }) => origin === 'https://app.example.com',
}).on('connection', (socket, request) => {
  const user = authenticate(request); // your own logic
  const connection = new WebSocketServerConnection(socket, user);

  if (!user) {
    // Tells the client to stop reconnecting until it calls retry()
    connection.close(CLOSE_UNAUTHORIZED, 'Not signed in');
    return;
  }

  hub.connect(connection);
});
```

With a single collection you can skip the hub and call `todoServer.connect(connection)` directly.

**Compress.** Messages are JSON with a lot of repetition. `perMessageDeflate` (supported by all browsers) shrinks an initial sync of 500 items from 448 kB to 24 kB in the benchmark (`test/collection/websocket.test.ts`). `COLLECTION_DEFLATE` holds settings that suit collections: messages under 1 kB are sent as they are, and a smaller compression window than the default keeps the memory per connection down. Pass `true` for the defaults of `ws`, or your own settings. Compression runs in the background, so the server sends the initial sync in chunks of about 32 kB and only produces the next one when the socket has taken the last one (`chunkBytes`). Without that, a large initial sync is buffered in full while it is compressed - in the benchmark, six cold loads of 5 MB each raised the server's memory (RSS) from 78 to 104 MiB with compression; with it, they stay at 78 MiB.

**Secure the socket.** Three things are yours to do, because they happen before a collection sees a message:

- **Check the origin** if you authenticate with cookies. Browsers attach them to WebSocket requests from any page, so without the check another site could open a connection as the signed-in user (`verifyClient` above; not needed for tokens that the page has to send itself).
- **Limit the message size** in the WebSocket server (`maxPayload`). `WebSocketServerConnection` closes the connection on messages over `maxMessageSize`, but by then `ws` has already received and inflated them.
- **Authenticate before `hub.connect`.** A connection that is not connected to a hub or collection can't ask for anything.

`WebSocketServerConnection` takes care of the rest: a frame that violates the protocol closes that connection, and so does a client that does not read what it is sent - once more than `maxBufferedSize` (default: 32,000,000 characters) waits for it.

**Refuse with a close code, not an HTTP status.** Browsers don't tell a page why a WebSocket upgrade failed, so a 401 looks just like being offline and the client would retry forever. Accept the socket and close it with `CLOSE_UNAUTHORIZED` (4401) or `CLOSE_FORBIDDEN` (4403) instead. The same works later, for example when the session expires (see [Sessions](#sessions)).

### Connect a client

```ts
// client.ts
import { todos } from './shared/todos';
import { createClientCollection, WebSocketClientConnection } from 'cross-state/collection';

const connection = new WebSocketClientConnection({ url: 'ws://localhost:8080' });

export const todoClient = createClientCollection({ collection: todos, connection });
```

The connection reconnects on its own, with an increasing delay (`reconnectDelay`, `maxReconnectDelay`). A quarter of the delay is left to chance (`reconnectJitter`), so the clients of a restarted server don't all come back in the same moment. Without `url` it connects to the current origin, plus `path` if given (`{ path: '/sync' }`). Several client collections can share one connection.

If the server closes the connection with one of the codes in `stopOnCodes` (default: 4401 and 4403), the connection does not try again by itself. `connection.lastClose` tells how the last connection ended (`{ code, reason, stopped }`), `connection.onClose(listener)` reports every end. After the user has signed in again, call `connection.retry()`.

```ts
connection.onClose(({ code }) => {
  if (code === CLOSE_UNAUTHORIZED) showSignIn();
});
```

#### Connection state

`client.connectionState` is a store with the details of the connection to the server, e.g. to show "Connecting...", "Reconnecting in 8 s" or "Signed out":

```ts
interface ConnectionState {
  status: 'connecting' | 'connected' | 'reconnecting' | 'stopped' | 'closed';
  attempt: number; // failed attempts since the connection was last established
  nextRetryAt?: number; // when the next attempt starts (ms since epoch), while waiting for it
  lastClose?: { code: number; reason: string; stopped: boolean }; // how the last connection or attempt ended
}
```

- `connecting`: not connected yet - trying, or waiting for the next try (`nextRetryAt`).
- `connected`: same as `isConnected`.
- `reconnecting`: the connection was lost and is being re-established - trying, or waiting for the next try.
- `stopped`: the server closed the connection with one of the `stopOnCodes`. Nothing happens until `connection.retry()`.
- `closed`: `connection.close()` was called.

```tsx
import { useStore } from 'cross-state/react';

function ConnectionBanner() {
  const { status, nextRetryAt, lastClose } = useStore(todoClient.connectionState);

  if (status === 'stopped' && lastClose?.code === CLOSE_UNAUTHORIZED) return <SignInPrompt />;
  if (status === 'reconnecting')
    return (
      <Banner>
        Offline. {nextRetryAt ? <RetryCountdown at={nextRetryAt} /> : 'Reconnecting...'}
      </Banner>
    );
  if (status === 'connecting') return <Banner>Connecting...</Banner>;
  return null;
}
```

The same is available on the connection itself: `connection.connectionState` and `connection.onConnectionState(listener)`. A socket that is accepted and then closed by the server - as in the auth example above - is briefly `connected`. Browsers don't reveal why a WebSocket failed beyond the close code, so `lastClose.code` is all there is to tell errors apart (1006 for a connection that could not be established or broke off).

### Use it

```tsx
import { useCollection } from 'cross-state/collection/react';

function OpenTodos({ userId }: { userId: string }) {
  const open = useCollection(todoClient, { userId, done: false });

  return (
    <ul>
      {open.map((todo) => (
        <li key={todo.id} onClick={() => todoClient.put({ ...todo, done: true })}>
          {todo.title}
        </li>
      ))}
    </ul>
  );
}
```

That is the whole setup. The component renders the matching todos, re-renders when any client or the server changes one of them, and a todo disappears from the list the moment it is done - because it no longer matches `done: false`.

Without React:

```ts
const items = await todoClient.get({ done: false }); // once

const query = todoClient.getQuery({ done: false }); // live
const cancel = query.subscribe(({ items, status }) => console.log(status, items));
```

A query is a regular cross-state store. It is active - subscribed on the server - as long as it has subscribers.

## Queries

Queries are filters in a subset of the MongoDB query language. They are checked against the item type, evaluated the same way on client and server, and can be passed to a database as they are.

```ts
todoClient.get({
  userId: '123',
  title: { $in: ['Milk', 'Bread'] },
  dueOn: { $lt: new Date() },
});
```

| Operator                     | Meaning                                                     |
| ---------------------------- | ----------------------------------------------------------- |
| `field: value`, `$eq`        | equal                                                       |
| `$ne`                        | not equal                                                   |
| `$in`, `$nin`                | equal to any / none of the values                           |
| `$gt`, `$gte`, `$lt`, `$lte` | comparisons of numbers, strings, dates, bigints, booleans   |
| `$exists`                    | whether the field is present                                |
| `$elemMatch`                 | for arrays of objects: one element matches the given filter |
| `$and`, `$or`, `$nor`        | combine filters                                             |

All conditions of a filter have to be met. `{}` matches everything.

A few rules, all taken from MongoDB:

- **Arrays**: a condition on an array field matches if any element matches. `{ tags: 'work' }` finds items whose `tags` contain `'work'`. An array as value compares the whole array.
- **null** also matches fields that are not there: `{ dueOn: null }` finds todos without a due date.
- **Comparisons are strict.** Values of different types are never equal, greater or less. A date only compares with a date.

### Nested objects and arrays of objects

Fields of nested objects are addressed in dot notation. To look into the elements of an array, use `$elemMatch` - it requires a single element to meet all conditions.

```ts
client.get({
  'owner.address.city': { $in: ['Berlin', 'Paris'] },
  attachments: { $elemMatch: { name: 'a.pdf', size: { $gt: 100 } } },
});
```

Dot notation leads through objects only, not through arrays.

Dotted keys are type checked wherever a filter is passed to a function (`get`, `getQuery`, `useCollection`, `matchesFilter`). The plain type `Filter<T>` only knows the direct fields of an item. For a filter that is created somewhere else, `defineFilter` does the check:

```ts
import { defineFilter } from 'cross-state/collection';

const inBerlin = defineFilter<Doc>()({ 'owner.address.city': 'Berlin' });
```

### No sorting, no limits

A query describes _which_ items you want, not their order or number. Sort and slice on the client - the items are there anyway. To keep the amount of data small, narrow the filter (a date range, a folder, an owner).

## Query state

`useCollection` returns the items. `useCollectionQuery` - and `query.get()` on a query - return the full state:

```tsx
import { useCollectionQuery } from 'cross-state/collection/react';

const { items, status, isSyncing, isInitialized, error } = useCollectionQuery(todoClient, {
  done: false,
});
```

| `status`    | Meaning                                            |
| ----------- | -------------------------------------------------- |
| `'pending'` | nothing is known yet                               |
| `'local'`   | items are available locally, but might be outdated |
| `'synced'`  | in sync with the server and receiving live changes |

- `isInitialized` is true as soon as there are items to show (`status !== 'pending'`).
- `isSyncing` is true while the query is being synchronized with the server - initially and after each reconnect.
- `error` is set if the server refused the query - or if the server has sent an item for it that does not fit the client's schema (for example after a deployment that has only reached one side). Such an item is left out, and `error` names it and its issues until a valid state of it arrives.

`client.get(filter)` resolves as soon as the query is in sync. While offline it resolves with local items, if there are any.

### Several queries at once

`combineQueries` combines the state of several queries - of the same or of different collections - into one store: `status` is `'synced'` once all of them are, `error` is the first error of any of them, `items` holds the items of each query in order.

```tsx
import { combineQueries } from 'cross-state/collection';
import { useStore } from 'cross-state/react';

const page = combineQueries(todoClient.getQuery({ done: false }), userClient.getQuery({}));

function Page() {
  const {
    status,
    error,
    items: [todos, users],
  } = useStore(page);
  // ...
}
```

Queries can also be used in calculated stores of your own, like any other store: `createStore(({ use }) => f(use(q1), use(q2)))`. They stay subscribed while the store recalculates.

### A single item

For a detail view, subscribe to one item by its id. It is fetched and kept up to date - whether or not a list has loaded it already. If one has, nothing is transferred again.

```tsx
import { useCollectionItem, useCollectionItemQuery } from 'cross-state/collection/react';

const todo = useCollectionItem(todoClient, id); // the item or undefined

const { item, isInitialized, status, isSyncing, error } = useCollectionItemQuery(todoClient, id);
```

`item` is `undefined` while nothing is known yet and when the item does not exist; `isInitialized` tells the two apart. The id may be `null` or `undefined`, e.g. while nothing is selected - then nothing is subscribed.

### Memory

Results are kept up to date change by change: a change costs one look at the changed item per query, however many items a client holds.

Items of queries that have had no subscriber for a while are dropped from memory, unless another query still needs them. Items with unconfirmed writes are never dropped.

```ts
createClientCollection({
  collection: todos,
  connection,
  memoryRetention: { minutes: 30 }, // default: 5 minutes. Infinity keeps everything.
});
```

What happens when such a query is used again depends on whether there is a `storage`:

- **Without**, it starts over: it is `'pending'` until the server has sent everything again.
- **With**, its items are still in the storage. They are read back - also while offline - and the server only confirms them and sends what is new. See [Large amounts of data](#large-amounts-of-data).

Other things a client knows without asking the server:

```ts
client.getItem('42'); // a single item, if it is known locally
client.items; // all items that are in memory right now
client.pending; // writes that are not confirmed yet
```

## Writes

```ts
client.put({ id: '42', userId: '1', title: 'Buy milk', done: false }); // create or replace
client.update('42', { done: true }); // change some fields
client.delete('42');
```

All of them are optimistic: The change shows up in all local queries immediately. The server confirms it later - or refuses it, in which case the change is rolled back.

```ts
import { CollectionRejectError } from 'cross-state/collection';

try {
  await client.put(todo); // resolves when the server has confirmed
} catch (error) {
  if (error instanceof CollectionRejectError) {
    error.rejection.reason; // 'invalid' | 'forbidden' | 'conflict' | 'error'
  }
}
```

You don't have to await the result. A central place for failures is `onReject`:

```ts
createClientCollection({
  collection: todos,
  connection,
  onReject: ({ type, id, reason }) => toast(`Could not ${type} ${id}: ${reason}`),
});
```

What you get without doing anything:

- Writes made while the connection is down are queued and sent when it is back, in order.
- A write whose confirmation got lost is sent again, but not applied twice.
- While a write is pending, it wins over changes that arrive from the server, so the UI does not flicker.
- Items keep their position in a list while they have pending changes.

### Partial updates

`put` replaces the whole item: if two people edit different fields at the same time, the later `put` overwrites the earlier one. `update` only sets the fields you name and leaves the rest alone - also what others change in the meantime.

```ts
client.update('42', { title: 'Buy oat milk', done: true });

// Fields of nested objects in dot notation. Other fields of `address` stay as they are.
client.update('42', { 'address.city': 'Berlin' });

// undefined removes a field
client.update('42', { note: undefined });

// Or change the item as you know it: the direct fields that differ are sent
client.update('42', (todo) => ({ ...todo, done: !todo.done }));
```

- Fields and paths are checked against the item type, like filters.
- A value replaces what was there: an object or array given for a field is not merged into the old one. To change one field of a nested object, name its path. Paths lead through objects only, not into arrays.
- The server applies the changes to the current item, validates the result with the schema and passes the old and the resulting item to `authorizeWrite`. The id can't be changed.
- Updating an item that does not exist (anymore) is rejected with `'conflict'`.
- While an update is pending, the item shows your fields on top of whatever arrives from the server for the other fields.
- With `rejectStale` and for changes that were held back, an update is still refused if the item has changed at all since you have seen it - not only if the fields you touch have changed.

### Pending changes

A change is pending until the server has confirmed it. By default, pending changes only live as long as the page: a reload or a closed tab drops them. That fits apps that are usually online - a change that silently waits in storage would surprise the user, and might never reach the server if they don't come back.

To keep users from losing changes by accident, ask before they leave:

```ts
import { guardPendingChanges } from 'cross-state/collection';

const removeGuard = guardPendingChanges(todoClient, userClient);
```

It registers the browser's "leave page?" dialog only while one of the clients has pending changes. `client.hasPendingChanges` is a store, if you want to show the state yourself.

Offline-first apps turn persistence on. Pending changes are then written to the [storage](#offline-and-persistence), survive reloads and are sent whenever the server is reachable again:

```ts
createClientCollection({ collection: todos, connection, storage, persistPending: true });
```

### Changes that were held back

A change that could not be sent for a while - the client was offline - is old news when it finally arrives. Under "last write wins" it would overwrite whatever has happened on the server since. So a change that has waited for longer than `conditionalAfter` (default: 10 seconds) is sent with a condition: it is only applied if the item still is as the client last saw it. If nothing has changed, it is written as usual. If something has, it is rejected with `'conflict'` and arrives at `onReject`.

```ts
createClientCollection({ collection: todos, connection, conditionalAfter: { minutes: 1 } });
```

- The time counts from when the change was made.
- A create that was held back means "only if it still does not exist". Deletes are checked the same way.
- `0` makes every change conditional, `Infinity` none.
- With the write policy `rejectStale` every change is conditional anyway.

### One change per item at a time

A client sends a change to an item only when its previous change to that item has been confirmed. Changes to different items do not wait for each other.

- What you change while a change is on its way is **merged**: three more edits to the item become one write with the last content. Partial updates are merged field by field. Every `put` and `delete` still returns its own promise; they all settle with the merged write.
- The same happens to changes that are made offline: per item one write is sent on reconnect.
- The item shows the latest content locally right away, as always. Only other clients see quick successive edits one round trip later, and possibly not every step in between.

For input that changes with every keystroke, hold changes back a little so they are merged before the first one is sent:

```ts
createClientCollection({ collection: todos, connection, writeDebounce: 300 });
// or with a limit for a steady stream of changes
createClientCollection({
  collection: todos,
  connection,
  writeDebounce: { wait: 300, maxWait: { seconds: 2 } },
});
```

Held back changes are sent right away when the visibility of the page changes (the user switches tabs or minimizes the window) or the page is left, and when you call `client.flushWrites()`.

A change that is held back counts as pending: `hasPendingChanges` is true, and a reload drops it unless `persistPending` is set. The default is no delay.

### Write policies

By default, the last write that reaches the server wins. With `rejectStale`, a write is refused with `'conflict'` if the item has changed since the client has last seen it:

```ts
new ServerCollection({ collection: todos, store, writePolicy: 'rejectStale' });
```

Editing the same item several times in a row works with `rejectStale` too, because a client only has one change per item on its way - see [One change per item at a time](#one-change-per-item-at-a-time).

Under both policies, a write that would not change anything is confirmed without doing anything: no new version, no message to other clients. That is what makes it safe to send a change again when its confirmation got lost - also to another server, and also under `rejectStale`.

### Writing on the server

```ts
await todoServer.put({ id: '42', userId: '1', title: 'Created by a job', done: false });
await todoServer.update('42', { done: true });
await todoServer.delete('42');
```

Changes made this way reach all clients like any other change. They are not subject to `authorizeWrite`, but they are validated against the schema: an invalid item is not stored, and the call throws a `CollectionValidationError` that names the fields. Fields that are `undefined` are left out.

**Writing what is already there costs nothing.** If the stored item equals the one you write, nothing is written, no version is taken and no client hears about it - `put` just returns the stored record. The same goes for an `update` that changes nothing. So a job that mirrors data from elsewhere can simply write everything, every time, without reading and comparing first.

**Write many items at once** with `putMany` and `deleteMany`:

```ts
await todoServer.putMany(todosFromGit); // validated first, then written
await todoServer.deleteMany(['41', '42']);
```

With `MongoStore`, a batch is one transaction (per 1000 writes, see `batchSize`): one read for all items, one block of sequence numbers for those that actually changed, one bulk write. Clients get all changes of a batch in one message per connection. Other stores write the items one by one, unless they implement `writeMany` (see [Custom stores](#custom-stores)).

**Writes are batched on their own.** Writes that arrive while another one is being written wait for it and are then written together, as if they had been passed to one `putMany`. So code that writes item by item from many places at once - a job that reloads things in parallel - gets batches without collecting them itself. A write that arrives while nothing is written starts at once, so this adds no delay. Each call still gets its own result. Writes that are awaited one after another can't be batched this way. `batchWrites: { wait: 50 }` holds the first write of a batch back for 50 ms to collect more, `batchWrites: false` turns batching off. If a batch fails, all of its writes fail.

**Reading on the server** goes through the server collection, too - without `authorizeRead`, since it is the server's own code:

```ts
const todo = await todoServer.get('42'); // the item or null
const open = await todoServer.list({ done: false }); // all matching items
```

**Has the collection ever been filled?** A fresh, empty store and a store whose items have all been deleted look alike to clients: both give an empty, synced query. `server.isLoaded` tells whether anything has ever been written to the collection - in this run or an earlier one, since the store's sequence is persistent - and `await server.loaded` waits for it. Useful for health checks, or to hold back connections until a first import has run.

As a rough guide, measured against a local MongoDB with items of about 1.7 kB: 500 single `put`s take about 2 s, 500 unchanged single `put`s about 1 s, and a `putMany` of 500 items about 50 ms, changed or not.

## Authorization

Access rules are part of the collection definition and are enforced on the server.

```ts
interface User {
  id: string;
  isAdmin?: boolean;
}

export const todos = createCollection({
  domain: 'todos',
  schema: Todo,
  id: 'id',

  // What a user can read: a filter that is added to every query
  authorizeRead: (user: User) => (user.isAdmin ? true : { userId: user.id }),

  // What a user can write
  authorizeWrite: ({ oldItem, newItem }, user: User) =>
    !!user.isAdmin ||
    ((!oldItem || oldItem.userId === user.id) && (!newItem || newItem.userId === user.id)),
});
```

The user is whatever you pass to the connection: `new WebSocketServerConnection(socket, user)`.

**Reading.** `authorizeRead` returns a filter for the user. Users only ever get items that match it, whatever they ask for - including live changes. If a todo is handed over to somebody else, it disappears for the previous owner and appears for the new one. The function may also return `true` to allow everything and `false` to allow nothing for that user. Instead of a function, `'allow-all'` (the default) and `'disallow-all'` set the rule for everybody. The function has to answer right away: it runs wherever the rule is needed, so look up what it needs when the connection is made and keep it with the user. Anything but a filter or a boolean - a promise, for example - allows nothing.

**Writing.** The default is `'disallow-all'`: clients can not write at all. A function decides per write. It gets the stored item (`oldItem`, `null` when creating) and the new one (`newItem`, `null` when deleting). `'allow-all'` lets every client write everything. Only `true` allows a write. The function may return a promise, e.g. to look something up - but the writes of a collection are processed one after another, so everybody waits for it.

The check and the write belong together: an item is only written if it is still the one that the rule has seen. If somebody else has changed it in between - another server, another application - the rule is asked again for the new state.

**What users can't read, they can't probe.** To a user, an item that they may not read looks like one that does not exist: asking for it by id gets the same answer, and so does trying to change or delete it (unless the write rule allows it, of course). One case can't be hidden: creating an item under an id that is taken by an item the user can't see is refused, where it would work for a free id - so use ids that can't be guessed if that matters. Error messages about an item's content only go to users who may read it.

### When rights change

Rules are applied when a query starts. If a user or their rights change while they are connected - a role is granted, a membership revoked - tell the connection:

```ts
connection.setUser({ ...user, isAdmin: false });
```

Call it on any change of the user; it is cheap. Each collection works out the rule for each running query again:

- If nothing has changed for a query, nothing happens.
- Otherwise the server switches that query to the new rule at once - nothing is forwarded according to the old rights anymore, whatever the client does - and asks the client to revalidate it: the client loses what it may not see anymore and gets what it may see now.
- If the user may not read anything anymore, the query ends with the error `'Forbidden'`.

The rule itself is never sent to the client. Write rules need nothing: `authorizeWrite` is evaluated for each write with the current user. To end a session altogether, call `connection.close()`.

### Sessions

A connection belongs to whoever opened it, for as long as it is open - nothing ties it to the session it was authenticated with. Tie it yourself:

- **Expiry.** `connection.expireAt(session.expiresAt)` closes the connection with `CLOSE_UNAUTHORIZED` when the session runs out. Call it again when the session is extended, `expireAt(null)` cancels it.
- **Sign-out.** Keep the connections per session and close them when the session ends:

```ts
const connections = new Map<string, Set<ServerConnection>>();

wss.on('connection', (socket, request) => {
  const session = getSession(request); // your own logic
  const connection = new WebSocketServerConnection(socket, session?.user);

  if (!session) {
    connection.close(CLOSE_UNAUTHORIZED, 'Not signed in');
    return;
  }

  connection.expireAt(session.expiresAt);
  const set = connections.get(session.id) ?? new Set();
  connections.set(session.id, set.add(connection));
  connection.onClose(() => set.delete(connection));
  hub.connect(connection);
});

function onSignOut(sessionId: string) {
  for (const connection of connections.get(sessionId) ?? []) {
    connection.close(CLOSE_UNAUTHORIZED, 'Signed out');
  }
  connections.delete(sessionId);
}
```

The client then stops reconnecting until `connection.retry()` is called - typically after the next sign-in. To wipe what the client has stored, see [Signing out](#signing-out).

### Filter validation

The server never trusts a filter. By default it checks the structure: only the supported operators, nothing hidden in values. That is enough to keep clients from smuggling anything into a database query - but it lets them query every field that is stored, and values have to arrive in the right type.

To restrict filters to the fields and value types of your model, pass a filter schema:

```ts
import { filterSchema } from 'cross-state/collection/zod';

export const todos = createCollection({
  domain: 'todos',
  schema: Todo,
  filter: filterSchema(Todo), // or filterSchema(Todo.pick({ ... })) to allow fewer fields
  id: 'id',
});
```

Now a query for an unknown field or with a value of the wrong type is refused. Values also pass through the schema of their field, so a model with `z.coerce.date()` gets its dates back even if the transport has turned them into strings.

`filter` accepts any Standard Schema that produces a filter. For other libraries, `createFilterSchema` does the work - you only describe the fields:

```ts
import { createFilterSchema } from 'cross-state/collection';

const filter = createFilterSchema<Todo>({
  id: { schema: idSchema },
  title: { schema: titleSchema },
  tags: { schema: tagsSchema, element: () => ({ schema: tagSchema }) }, // arrays
  owner: { schema: ownerSchema, fields: () => ({ name: { schema: nameSchema } }) }, // nested objects
});
```

## Projections

Clients don't have to get the whole stored item. A projection defines what they get to see instead. It is defined next to the collection, in the code that clients and server share, and clients use it like any other collection:

```ts
import { createCollection, createProjection } from 'cross-state/collection';

export const accounts = createCollection({
  domain: 'accounts',
  schema: Account, // { id, name, ownerId, secret }
  id: 'id',
  authorizeRead: 'disallow-all', // clients only get the projection
});

export const accountSummaries = createProjection(accounts, {
  domain: 'accountSummaries',
  schema: Account.omit({ secret: true, ownerId: true }),
  authorizeRead: (user: User) => (user.isAdmin ? true : { ownerId: user.id }),
  authorizeWrite: ({ oldItem, newItem }, user: User) =>
    oldItem?.ownerId === user.id && newItem?.ownerId === user.id,
});

// Server: served along with the collection, from the same store
const server = new ServerCollection({
  collection: accounts,
  store,
  projections: [accountSummaries],
});

// Client
const client = createClientCollection({ collection: accountSummaries, connection });
```

**Reading.** Without further options, the stored item is parsed with the projection's `schema`. That happens once per change, for all connections. Changes of hidden fields only move the version on: clients get an empty patch. Items that don't fit the schema are left out and reported through `onError`.

For anything that depends on the user, pass `project`. Its result is parsed with `schema`, too:

```ts
export const accountsWithSecret = createProjection(accounts, {
  domain: 'accountsWithSecret',
  schema: Account.omit({ ownerId: true }).extend({ secret: Secret.or(z.object({})) }),
  project: (item, user: User) => ({ ...item, secret: user.isAdmin ? item.secret : {} }),
  merge: (item, projection, user: User) => ({
    ...item!,
    ...projection,
    secret: user.isAdmin ? projection.secret : item!.secret,
  }),
  authorizeWrite: (_change, user: User) => !!user.isAdmin,
});
```

`project` runs for each connection separately, and queries of different connections don't share any work. Use it where the schema alone is not enough.

**Rules and filters.** `authorizeRead` and `authorizeWrite` of a projection see the stored items, so they can use hidden fields. The rules of the base collection don't apply to projections. A filter has to pass the `filter` schemas of the projection and of the base collection. It is then applied to what the client gets to see - and to nothing else: to the stored items, only `authorizeRead` is applied. So a client can't find out about hidden values by filtering for them, whatever operators it combines. The price: the database can't narrow a projection's query down beyond `authorizeRead`, so the server goes through all items that the user may read. Keep that set small for large collections, or query the base collection where nothing needs to be hidden.

**Writing.** Whatever a client writes is parsed with the projection's `schema` first. Only what fits gets through. Use a schema that drops unknown fields, like zod objects do by default, but not with `.passthrough()`. Then `merge(item, projection, user)` builds the stored item: `item` is the stored one, or `null` when creating. The default replaces what the client sees of the item with what it has sent and keeps the rest - for top-level fields. Write `merge` yourself for nested objects and for new items, because the default can't fill in hidden fields. The result is validated with the base collection's schema and checked with `authorizeWrite`.

- `update` applies the changes to what the client sees of the stored item, then merges.
- `put` replaces the visible fields and keeps the hidden ones.
- `delete` works as usual.

If somebody else writes in between, the write is repeated on top of that.

## Offline and persistence

Pass a storage, and the client becomes local-first:

```ts
createClientCollection({
  collection: todos,
  connection,
  storage: localStorage,
  storageKey: `todos:${user.id}:`, // keep the data of different users apart
});
```

- Items and sync positions **survive a reload**. So do pending writes, if you set `persistPending`.
- Queries that were used before show their items from the storage (`status: 'local'`), also without a connection.
- When a query is used again - after a reload or after its items were dropped from memory - the client only fetches **what has changed**. The server compares a fingerprint of what the storage had, so nothing outdated survives.
- With `persistPending`, writes that were made offline in an earlier session are sent first.

Nothing is read ahead: a client starts with its sync positions only, and reads the items of a query from the storage when the query is used for the first time. Until then the query is `'pending'`. `await client.get(filter)` waits for it.

`storage` is anything with `getItem`, `setItem`, `removeItem` and a way to list keys (`keys()`, `length`/`key()` or `listItems()`); methods may be async. `localStorage` works as it is.

### IndexedDB

For more than a few hundred items, use the IndexedDB storage instead:

```ts
import { createClientCollection, createIndexedDBStorage } from 'cross-state/collection';

createClientCollection({
  collection: todos,
  connection,
  storage: createIndexedDBStorage(),
  storageKey: `todos:${user.id}:`,
});
```

- `localStorage` is limited to about 5 MB and blocks the page while it reads and writes. IndexedDB has neither problem.
- Changes that arrive together - like the first sync of a big query - are written in one transaction.
- Reads are as small as they can be, see [Large amounts of data](#large-amounts-of-data).
- All collections can share one storage. Their `storageKey` keeps them apart.

`createIndexedDBStorage({ name, storeName })` takes the name of the database (default `'cross-state'`) and of the object store in it (default `'collection'`).

A custom storage can get the same by offering these optional methods. Without them, the client falls back to `getItem` and listing keys.

| Optional method         | What it does                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `setItems(entries)`     | write many entries at once: each is a key with its new value, or `null` to remove it |
| `getItems(keys)`        | read the given entries at once, `null` for missing ones                              |
| `scan(prefix, options)` | iterate over all entries whose key starts with the prefix, in chunks                 |
| `listKeys(prefix)`      | the keys that start with the prefix, without reading the values                      |
| `count(prefix)`         | how many keys start with the prefix                                                  |

| Option           | Default                            | Meaning                                                                                            |
| ---------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `storageKey`     | `cross-state:collection:<domain>:` | prefix of all keys                                                                                 |
| `retention`      | `{ days: 7 }`                      | how long data of queries that are not used anymore is kept                                         |
| `storageCleanup` | `{ hours: 24 }`                    | how often the storage is searched for items that no query asks for anymore; `false` to turn it off |

`await client.ready` resolves when the sync positions have been loaded, `await client.flushStorage()` when everything has been written.

### Large amounts of data

A page that shows a lot of data should not keep it in memory after the user has moved on - and should not download it again when they come back. A low `memoryRetention` together with a storage does that:

```ts
createClientCollection({
  collection: todos,
  connection,
  storage: createIndexedDBStorage(),
  memoryRetention: { seconds: 30 },
});
```

When a query is dropped from memory, nothing is written: its items are in the storage already. When it is used again, the client reads them back in the cheapest way it can:

1. **A filter on the id** - `{ id }` or `{ id: { $in: [...] } }` - is a direct lookup.
2. **If everything that is in the storage is in memory anyway**, nothing is read.
3. **Otherwise the storage is walked through once**, in chunks: each item is parsed, kept if it matches and discarded if not. It costs time, but no bandwidth and no server load.

Then the query is revalidated: the server sends what is newer than the newest item the client has, plus a fingerprint of the whole result. Only if the fingerprints differ, the two narrow down what is missing or outdated. A new query that finds some of its items in the storage - left there by other queries - starts the same way instead of downloading everything.

### Several tabs

There are two ways to run several tabs of one browser.

#### One connection for all tabs

Wrap the connection in a `TabConnection`. Then only one tab talks to the server, and the others go through it:

```ts
import { TabConnection, WebSocketClientConnection } from 'cross-state/collection';

const connection = new TabConnection({
  connect: () => new WebSocketClientConnection({ url: 'wss://example.com/sync' }),
});

const todoClient = createClientCollection({ collection: todos, connection, storage });
```

- One tab is **in charge**: it holds the connection and writes to the storage. `connect` is only called there. The server sees one client per browser, and data is downloaded once, however many tabs show it.
- The other tabs ask the tab in charge instead of the server. It answers from what it has in memory, keeps the queries of all tabs in sync with the server and passes their changes on. Everything else works as usual in every tab: live queries, optimistic writes, `onReject`.
- When the tab in charge is closed, another one takes over, connects and continues with what it has - plus what is in the storage. For the remaining tabs that looks like a short reconnect.
- Browsers slow down tabs in the background and may freeze them. Passing things on is not affected by the slowdown; for the rest, visible tabs remind the tab in charge regularly. If it does not answer anymore, a visible tab takes over (`timeout`, default 10 seconds).
- `client.isConnected` and `client.connectionState` tell in every tab whether - and how - the server can be reached: they describe the connection of the tab in charge. `connection.isLeader` and `client.isPersisting` tell whether a tab is the one in charge.
- Tabs with the same `name` share a connection (default: all of an origin). Use different names for different servers or users.

Good to know:

- A pending change of one tab shows in the other tabs when the server has confirmed it, not before.
- A change that is on its way while the tab in charge changes is sent again by the tab that made it. If the first attempt had reached the server after all, it is recognized as long as the item still is what the change made it. Otherwise it is applied again - or rejected as a conflict where versions are checked.
- The tab in charge keeps the items of all tabs' queries in memory.
- It needs the [Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) and `BroadcastChannel`. Where they are missing, every tab simply uses its own connection.

#### One connection per tab

Without `TabConnection`, every tab has its own connection and only the storage is shared. To keep tabs from overwriting each other's data, only one of them writes to it at a time. This is coordinated with the Web Locks API and needs no setup.

- The first tab is in charge of the storage. All other tabs read from it and work normally - live, with optimistic writes - but nothing they do is persisted.
- When the tab in charge is closed, another one takes over: it stores its own state, picks up what the storage has in addition for the queries it shows, and - with `persistPending` - sends pending changes that the closed tab had not got through.
- By default pending changes are not persisted anyway, so there is nothing more to it. With `persistPending`, only the tab in charge persists them: a pending change of another tab is lost if that tab is closed before it reconnects or takes over. `client.isPersisting` (a store) tells whether a client is the one in charge.

Pass `locks: false` if there only ever is one client per storage.

To show whether the client is online, subscribe to its connection state. It is a regular store:

```tsx
import { useStore } from 'cross-state/react';

const isConnected = useStore(todoClient.isConnected);
```

For more detail - connecting, reconnecting, signed out - use `client.connectionState`, see [Connection state](#connection-state).

### Signing out

`client.clearStorage()` makes a client forget everything: items in memory and in the storage, sync positions and pending changes (their promises reject). Clients of the same storage in other tabs are told through a `BroadcastChannel` and do the same - so none of them writes the previous user's data back. Queries that are still in use start over with the server.

```ts
async function signOut() {
  await Promise.all([todoClient.clearStorage(), userClient.clearStorage()]);
  connection.close(); // or keep it and connect as the next user
}
```

Not every session ends with a sign-out - it may expire, or the tab is simply closed. So tell each client whose data it holds:

```ts
createClientCollection({ collection: todos, connection, storage, storageUser: user.id });
```

Each user then has their own part of the storage. The next user neither sees the previous user's items, nor are the previous user's unsent changes (`persistPending`) sent in their name - also while a tab of the previous user is still open. What a user has stored stays on the device until it is cleared, so still call `clearStorage()` on sign-out where you can.

If you share one connection between tabs with a `TabConnection`, give it a `name` per user as well: otherwise a tab of the next user would talk through the connection of the previous one.

To remove the IndexedDB database itself, `await storage.destroy()` deletes it and closes the connections of other tabs. Using the storage again creates a new, empty database, so dispose or clear the clients that use it first.

## Staying consistent

After a connection loss, clients catch up on their own. There is nothing to configure and nothing to call:

- For **short gaps**, the server replays what the client has missed from a log of recent changes.
- For **long gaps** - or after a server restart - the client gets everything that is newer than what it has, and then compares a fingerprint of its items with the server. Only if they differ, both sides narrow down where, and the client fetches or drops exactly those items.
- If the server comes back with **different data**, clients notice and start over.

Deleted items and items that no longer match a query are found this way too. Your data does not need tombstones or soft deletes.

### Changes behind the server's back

With [MongoDB](#mongodb), changes that bypass the server - a script that writes to the database directly - are forwarded live like any other change. Stores that can not watch their data, like `InMemoryStore`, do not notice them. They are picked up when clients revalidate:

```ts
todoServer.resync(); // server: ask all clients to revalidate now
todoClient.resync(); // client: revalidate all active queries now

createClientCollection({ collection: todos, connection, verifyInterval: { minutes: 10 } }); // periodically
```

A revalidation of a consistent state costs one round trip and transfers no items. It is the only thing that makes the server read all ids and versions of a query from its store: ordinary comparisons after a reconnect use a fingerprint that the server keeps up to date itself, which by nature does not contain what the server has not noticed.

By default the fingerprint covers ids and versions. That finds outside inserts and deletes. To also find outside edits that did not change an item's version, let it cover the content:

```ts
new ServerCollection({ collection: todos, store, verify: 'content' });
```

## Multiple servers

Several server nodes can serve the same store. With [MongoDB](#mongodb) that works out of the box. For other stores, a backplane tells each node about the changes of the others, so every client gets every change, whichever node it is connected to. Clients can switch nodes at any time.

```ts
new ServerCollection({ collection: todos, store, backplane });
```

A backplane is two methods on top of anything that can publish and subscribe:

```ts
interface Backplane {
  publish(domain: string, message: unknown): void;
  subscribe(domain: string, listener: (message: unknown) => void): () => void;
}
```

`InMemoryBackplane` connects nodes within one process, which is mostly useful for tests. An implementation for Redis would publish to a channel per domain and has to serialize messages in a way that preserves types like `Date`.

Messages may arrive out of order - nodes put them back in order before they forward them. If a message gets lost, the node notices the gap, waits for `gapTimeout` and then asks its clients to revalidate.

## MongoDB

`MongoStore` keeps the items in a MongoDB collection. It needs a replica set (a single node is enough), because it relies on transactions and change streams.

```ts
import { MongoStore } from 'cross-state/collection/mongodb';
import { MongoClient } from 'mongodb';

const mongo = await MongoClient.connect('mongodb://localhost:27017/app?replicaSet=rs0');

const todoServer = new ServerCollection({
  collection: todos,
  store: new MongoStore({ collection: todos, client: mongo }),
});
```

That is all it takes to get:

- **Queries that run in the database.** Filters are passed on to MongoDB as they are - they already are MongoDB queries. Add the indexes your queries need, as for any MongoDB collection.
- **Multiple servers without a backplane.** Every server that uses the collection learns about the changes of the others through a change stream.
- **Changes by other applications, live.** A script, an admin tool or another service that writes to the collection directly - clients get those inserts, updates and deletes like any other change. No `resync` needed.

Documents are your items, unchanged, plus a version field (`_v`). The id of an item is also used as `_id`. A collection that already has documents can be used as it is, provided `_id` holds the id of each item.

| Option           | Default                           |                                                                                           |
| ---------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| `client`         |                                   | A connected `MongoClient`                                                                 |
| `db`             | database of the connection string | Name of the database                                                                      |
| `name`           | `domain` of the collection        | Name of the MongoDB collection                                                            |
| `versionField`   | `'_v'`                            | Field that holds the version of a document. Not part of the items.                        |
| `metaCollection` | `'cross-state.meta'`              | Collection that holds one small document per collection: its sequence counter             |
| `setup`          | `true`                            | Create the collection and the index on the version field, and enable pre- and post-images |
| `onError`        |                                   | Called when the change stream fails. It is re-opened and clients revalidate.              |
| `batchSize`      | `1000`                            | How many writes of a `putMany` / `deleteMany` go into one transaction                     |

Things to know:

- **Set a `filter` schema.** Without it, clients can filter on every field that is stored in a document - also on fields that your item schema would never send to them. See [Filter validation](#filter-validation).
- **Documents are sent as they are stored.** The schema validates what is written through the server, not what is read. If other applications add fields to the documents, clients receive them (and their schema drops them). To keep fields from clients, use a [projection](#projections). `_deleted` is reserved: the store uses it while a document is being deleted and removes it from items.
- **Indexes.** Besides the indexes for your queries: the initial sync reads in the order of the version field, and revalidation only needs ids and versions. A compound index of the fields you filter by plus `_v` (e.g. `{ userId: 1, _v: 1 }`) serves both from the index alone. Without it, a selective query either walks the `_v` index or sorts in memory.
- **Writes are serialized per collection.** Each write is a small transaction that takes the next sequence number, so the order of versions is the order of changes. That costs write throughput on collections with very many concurrent writers - use `putMany` for bulk writes. Writes that change nothing don't take a sequence number and write nothing.
- **Pre- and post-images are required** (`changeStreamPreAndPostImages`). They are how a server learns what a document looked like before somebody else changed it - which tells whose queries it has left. The store enables them itself if the database user is allowed to (`collMod`, e.g. the `dbAdmin` role). Otherwise prepare the collection once, or the store refuses to start:

  ```js
  db.runCommand({ collMod: 'todos', changeStreamPreAndPostImages: { enabled: true } });
  ```

  MongoDB then keeps the previous state of each changed document for as long as the change is in the oplog. That costs some write load and storage on the database.

- **The store always talks to the primary**, whatever the read preference of the client is: it reads its own writes and writes in transactions. Fields that are `undefined` are left out instead of being stored as `null`.
- **If the meta document disappears** (e.g. the database was dropped), the next write fails with an error that says so, and the store starts over with a new epoch: the write after that works, and clients revalidate everything.
- **Call `store.close()`** on shutdown to stop the change stream.

## Server options

```ts
new ServerCollection({ collection, store, ...options });
```

| Option              | Default           | Meaning                                                                                                                                      |
| ------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `chunkSize`         | `1000`            | how many items are sent at once during the initial sync of a query at most                                                                   |
| `chunkBytes`        | `32_000`          | ... and how many bytes (estimated); the next chunk waits until the transport has sent the last one                                           |
| `changelogSize`     | `1000`            | how many recent changes are kept in memory to catch up clients after short gaps                                                              |
| `changelogMaxBytes` | `10_000_000`      | how much heap the changelog may take (estimated from the items' shape, within about 10% for JSON-like data); older changes are dropped first |
| `partialUpdates`    | `true`            | send only what has changed of an item to clients that have its previous version, when smaller                                                |
| `verify`            | `'version'`       | what revalidation covers: `'version'` (ids and versions) or `'content'`                                                                      |
| `writePolicy`       | `'lastWriteWins'` | or `'rejectStale'`                                                                                                                           |
| `backplane`         | -                 | connects multiple nodes                                                                                                                      |
| `watermarkInterval` | `10_000`          | how often (ms) clients without relevant changes are told that they are up to date; `0` to disable                                            |
| `gapTimeout`        | `5000`            | how long (ms) to wait for missing changes of other nodes before clients are asked to revalidate                                              |
| `projections`       | `[]`              | projections of the collection that are served along with it - see [Projections](#projections)                                                |
| `batchWrites`       | `true`            | write concurrent server writes together - see [Writing on the server](#writing-on-the-server)                                                |
| `limits`            | see below         | protection against clients that misbehave                                                                                                    |
| `onError`           | `console.error`   | `(error, context) => void` for errors that no caller gets to see, e.g. a failed start                                                        |

**Memory.** Each changelog entry holds the item before and after the change - roughly twice the size of the item in memory (about 4 kB for an item whose JSON is 1.7 kB). With the defaults that is up to 1000 entries or 10 MB per collection and node, whichever is reached first. A smaller log costs nothing but more revalidations after reconnects.

`server.dispose()` stops timers and the backplane subscription.

### Limits

Servers don't trust clients. A message that a collection can't make sense of - an unknown operation, something that is not an id where an id belongs, an invalid encoding - ends the connection. (A WebSocket frame that is not JSON, or that is meant for a collection the server does not serve, is ignored.) On top of that, these limits apply per connection and collection:

| `limits.`               | Default    | When exceeded                                                                                          |
| ----------------------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| `maxSubscriptions`      | `100`      | further queries fail with an error                                                                     |
| `maxFilterConditions`   | `100`      | the query fails with an error                                                                          |
| `maxFilterValues`       | `1000`     | (`$in`, `$nin`) the query fails                                                                        |
| `maxMutationsPerSecond` | `100`      | further changes are rejected with `'error'`                                                            |
| `maxPullIds`            | `10_000`   | the request is refused                                                                                 |
| `maxQueryItems`         | `Infinity` | the query fails with an error                                                                          |
| `maxRequestsPerSecond`  | `1000`     | (everything but changes) the connection is closed                                                      |
| `maxQueuedMessages`     | `10_000`   | (waiting to be processed) the connection is closed                                                     |
| `maxConcurrentSyncs`    | `4`        | further initial syncs wait for their turn                                                              |
| `maxClients`            | `100`      | (tabs or earlier sessions sending changes through one connection) changes of further ones are rejected |

`maxQueryItems` is unlimited by default: set it if clients could ask for more than you want to send.

```ts
new ServerCollection({
  collection,
  store,
  limits: { maxSubscriptions: 20, maxQueryItems: 50_000 },
});
```

`WebSocketServerConnection` closes the connection on messages larger than `maxMessageSize` (default: 1,000,000 characters), and when more than `maxBufferedSize` (default: 32,000,000 characters) waits to be sent because the client does not read: `new WebSocketServerConnection(socket, user, { maxMessageSize, maxBufferedSize })`. See [Secure the socket](#start-a-server) for what to set on the WebSocket server itself.

## Custom transports

Messages are handed to connections in a form that survives plain JSON: dates, maps, sets and bigints are already encoded, and decoded again on the other side. So a transport only has to carry JSON - `JSON.stringify` and `JSON.parse` are enough, which is all the WebSocket connections do. To use something else, extend `ClientConnection` and `ServerConnection`:

```ts
import { ClientConnection, type CollectionUpMessage } from 'cross-state/collection';

class MyClientConnection extends ClientConnection {
  constructor(private transport: MyTransport) {
    super();
    transport.onOpen(() => this.setConnected(true));
    transport.onClose(() => this.setConnected(false));
    transport.onMessage(([domain, messages]) => this.receive(domain, messages));
  }

  send(domain: string, messages: CollectionUpMessage[]) {
    this.transport.send([domain, messages]);
  }
}
```

The server side is the same with `ServerConnection`: call `this.receive(domain, messages)` for incoming messages, implement `send`, set `this.user`, and call `this.notifyClose()` when the connection ends. A server connection stands for one session - after a reconnect, create a new one.

The encoding is compact and can't be confused with your data: a date travels as a string like `"~d1767225600000"`, and a string or field name of yours that happens to start with `~` is escaped. The client's storage uses the same encoding.

### Testing

`DirectConnection` connects a client and a server in the same process and can simulate connection losses. Messages go through JSON on the way, as they would with a real transport:

```ts
import { DirectConnection } from 'cross-state/collection';

const link = new DirectConnection({ user, accept: (connection) => hub.connect(connection) });
const client = createClientCollection({ collection: todos, connection: link.client });

link.disconnect();
// ... change things on both sides ...
link.connect();
```

## Custom stores

A store holds the items and gives every change a sequence number that increases across the whole collection. That number is the version of the item. `InMemoryStore` is the built-in implementation; it takes `initialData` and can be shared by several nodes of one process.

```ts
interface CollectionStore {
  getState(): { epoch: string; seq: number };
  list(filter, since: number | null): Iterable<{ item; v: number }>; // matching items with v > since
  get(id): { item; v: number } | null;
  put(
    item,
    options?: { ifVersion?: number | null; skipUnchanged?: boolean },
  ): Change | { conflict: true } | { unchanged: true; record: { item; v: number } };
  delete(id, options?: { ifVersion?: number | null }): Change | { conflict: true } | null;
  writeMany?(
    writes: ({ type: 'put'; item; options? } | { type: 'delete'; id; options? })[],
  ): Result[]; // optional, for batches
  listVersions?(filter): Iterable<{ id; v: number }>; // optional, speeds up revalidation
  watch?(listener: (event: Change | 'reset') => void): () => void; // optional, see below
}
```

All methods may be async, `list` may return an async iterable. `epoch` identifies the lifetime of the sequence: it has to change whenever versions can not be compared with earlier ones anymore, e.g. after restoring a backup.

`skipUnchanged` asks the store not to write an item that it already holds like that. A store that ignores the option still works - it just writes and notifies every time. `writeMany` takes the writes of a batch, returns one result per write as `put` and `delete` would, and gives the changes consecutive sequence numbers in their order. Without it, the server writes the items of a batch one by one.

A store that notices changes itself - whoever made them - can report them through `watch`, in the order of their sequence numbers. Servers then need no backplane. `'reset'` tells them that the store has lost track, which makes clients revalidate.

## How it works

**Versions.** Every change gets the next number of a sequence that is shared by the whole collection. An item's version is the number of its latest change. A client remembers how far it has come - its cursor - per query.

**Live changes.** The server evaluates each change against the queries of each connection. If the new state matches, the item is sent. If only the old state matched, the client is told to remove it. That is how deletes, items leaving a query and permission changes look the same to a client.

If the client already has the previous version - its query matched before and is in sync - and the change is smaller than the item, only the change is sent: the fields that differ, as paths into nested objects, and for arrays that only got longer just the new entries. A job with a growing history sends one line per progress tick instead of the whole job (about 130 bytes instead of 2-4.6 kB in the benchmark). Should the client have another version after all, it asks for the whole item. Changes that happen at the same time, like those of a batch, reach each connection in one message.

**Catching up** happens in up to three steps, cheapest first:

1. _Changelog._ Each node keeps its latest changes in memory. If the client's cursor is within that range, the node knows exactly what the client has missed - including removals - without touching the store.
2. _Delta._ Otherwise the store is asked for all matching items with a version above the cursor.
3. _Digest._ What a delta can not show is what is gone. So the server adds a fingerprint - count and hash - of the ids and versions of all matching items. The client computes the same over its own. If they are equal, it is done. If not, the client sends one hash per bucket of its items, the server answers with the contents of the buckets that differ, and the client fetches or removes exactly those items. Even for a million items that stays below 100 kB in two round trips, when only a few items differ.

   Both sides keep the fingerprint of a query up to date as changes arrive, instead of working it out each time: adding and removing an item is a single xor. So a comparison usually costs nothing but the message.

Because step 3 compares what is actually there, nothing has to be remembered about deleted items.

**Epochs.** If a store starts a new sequence, versions mean something else. The server tells clients its epoch; a client that knows another one keeps its items for display, but has all of them confirmed again.

**Optimistic writes.** A client keeps the server's state and its own pending writes apart and shows the combination. A confirmation or rejection only removes the pending write - there is nothing to merge or to undo.

## Current limitations

- **No sorting or limits in queries.** Sort and slice on the client.
- **A query whose items are not in memory walks through the whole storage when it is used**, unless it filters by id. Items of other queries are parsed and discarded on the way. There are no indexes for other fields.
- **A reload is followed by a fingerprint comparison per query**, where a short reconnect would be answered from the changelog. Servers keep the fingerprints of queries that somebody is subscribed to, so this is cheap unless the query is new to the server.
- **Starting or revalidating a query looks at all items in memory once.** Changes afterwards are cheap, but a client with hundreds of thousands of items in memory and many short-lived queries will notice.
- **Items in the storage that no query asks for anymore are removed with a delay**: a minute after the start and then once a day (`storageCleanup`), or when `client.cleanStorage()` is called.
- **The server checks every distinct query for every change.** Equal queries of many connections are evaluated once, but different queries are not indexed against each other yet.
- **A change that is sent again can be reported as a conflict.** Servers recognize a resend if it reaches the same server, or if the item still is what the change made it. If the confirmation got lost, the client reconnects to another server _and_ somebody else has changed the item in between, the resend is rejected with `'conflict'` under `rejectStale` - although it had been applied. The client still ends up with the right state.
- **Dot notation does not lead through arrays.** Use `$elemMatch`.
- **Object values are compared field by field in the browser, but exactly in MongoDB.** `{ meta: { a: 1, b: 2 } }` does not match a stored `{ b: 2, a: 1 }` there. Prefer dot notation for nested objects.
- **No consistency across collections.** Each collection is synchronized on its own.
- **The changelog holds each change twice**, the item before and after it. Memory per collection and node is bounded by `changelogSize` and `changelogMaxBytes` (10 MB by default) - lower them for collections with large items.
- **Single server writes are transactions.** A `put` that is awaited before the next one starts - also one that changes nothing - is one transaction of its own. Concurrent writes are batched (see `batchWrites`), and `putMany` writes one transaction per 1000 items.
- **Patches only reach clients that are known to have the previous version.** Items that enter a query, and clients whose query is still syncing, get the whole item. Arrays are patched only when entries are appended; any other change to an array sends the whole array.
- **Compression is up to the transport.** `COLLECTION_DEFLATE` is a recommendation for `ws`; other servers (e.g. behind a proxy that terminates WebSockets) have to enable permessage-deflate themselves.
- **Backpressure needs a transport that reports when data is sent.** `WebSocketServerConnection` does (with `ws`); other connections can implement `whenWritable()`, otherwise chunks are produced as fast as the store delivers them.
- **Projections are top-level views, not field selections per query.** A client gets one shape per projection. For a list view and a detail view, define two projections. Each one has its own cache on the client.
- **Projections cost more on revalidation.** Their fingerprints are worked out from whole items, because whether an item matches depends on what the client gets to see. With `project`, every connection is also projected and matched on its own.
- **A change of hidden fields is still a change.** It moves the version on, so with `rejectStale` a pending write from a projection client conflicts with it.
- **Projection schemas have to validate synchronously.**
- **A refused WebSocket upgrade (HTTP 401/403) still looks like being offline** to browsers. Accept the socket and close it with `CLOSE_UNAUTHORIZED` / `CLOSE_FORBIDDEN` instead.
- **Clearing the storage reaches other tabs through `BroadcastChannel`.** Where it is not available, other tabs only notice on their next start.
