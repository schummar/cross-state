import { createEmail, settle, setup } from './fixtures';
import { applyChangeOps, diffDeep, mergeChangeOps } from '@collection/changes';
import { simpleHash } from '@lib/hash';
import { describe, expect, test } from 'vite-plus/test';

describe('diffDeep', () => {
  test('describes changes of nested fields with paths', () => {
    const before = { id: '1', a: 1, nested: { b: 1, c: { d: 1 } }, gone: true };
    const after = { id: '1', a: 2, nested: { b: 1, c: { d: 2 } }, added: 'x' };
    const ops = diffDeep(before, after);

    expect(ops).toEqual([['a', 2], ['nested.c.d', 2], ['gone'], ['added', 'x']]);
    expect(applyChangeOps(before, ops!)).toEqual(after);
  });

  test('appends to arrays that only got longer', () => {
    const before = { list: [{ x: 1 }, { x: 2 }] };
    const after = { list: [{ x: 1 }, { x: 2 }, { x: 3 }] };
    const ops = diffDeep(before, after);

    expect(ops).toEqual([['list', [{ x: 3 }], 'push']]);
    expect(applyChangeOps(before, ops!)).toEqual(after);
  });

  test('replaces arrays that changed otherwise', () => {
    expect(diffDeep({ list: [1, 2] }, { list: [2, 1, 3] })).toEqual([['list', [2, 1, 3]]]);
    expect(diffDeep({ list: [1, 2] }, { list: [1] })).toEqual([['list', [1]]]);
  });

  test('keeps dates and other values that are not plain objects as a whole', () => {
    const ops = diffDeep({ at: new Date(1) }, { at: new Date(2) });
    expect(ops).toEqual([['at', new Date(2)]]);
  });

  test('gives up on keys that can not be part of a path', () => {
    expect(diffDeep({ 'a.b': 1 }, { 'a.b': 2 })).toBe(null);
    expect(diffDeep({ n: { '': 1 } }, { n: { '': 2 } })).toBe(null);
  });

  test('appending does not drop earlier changes when merged', () => {
    expect(mergeChangeOps([['list', [1]]], [['list', [2], 'push']])).toEqual([
      ['list', [1]],
      ['list', [2], 'push'],
    ]);
  });

  test('appending to something that is not an array fails', () => {
    expect(() => applyChangeOps({ list: 1 }, [['list', [2], 'push']])).toThrow();
  });
});

describe('patches on the wire', () => {
  test('clients that have the previous version only get what has changed', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.update('1', { subject: 'Changed' });
    await settle();

    expect(peer.receivedOps('update', 'patch')).toEqual([
      ['patch', '1', [['subject', 'Changed']], 4, 1],
    ]);
    expect(peer.client.getItem('1')?.subject).toBe('Changed');
  });

  test('an item that enters the query is sent as a whole', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({ userId: '1' }).subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.update('2', { userId: '1' });
    await settle();

    expect(peer.receivedOps('update', 'patch').map((message) => message[0])).toEqual(['update']);
    expect(peer.client.getItem('2')?.userId).toBe('1');
  });

  test('a client whose version does not fit asks for the whole item', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();

    // Something went wrong: The client has another version than the server thinks
    (peer.client as any).base.get(simpleHash('1')).v = 0;
    peer.clear();

    await server.update('1', { subject: 'Changed' });
    await settle();

    expect(peer.sentOps('fetch')).toEqual([['fetch', ['1']]]);
    expect(peer.client.getItem('1')).toEqual({
      ...createEmail(1),
      body: 'World 1',
      subject: 'Changed',
    });
    expect(peer.client.getVersion('1')).toBe(4);
  });

  test('can be turned off', async () => {
    const { createPeer, server } = setup({ server: { partialUpdates: false } });
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    await server.update('1', { subject: 'Changed' });
    await settle();

    expect(peer.receivedOps('patch')).toEqual([]);
    expect(peer.receivedOps('update')).toHaveLength(1);
  });

  test('the whole item is sent if that is smaller', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    using _ = peer.client.getQuery({}).subscribe(() => undefined);
    await settle();
    peer.clear();

    // Every field changes
    await server.put(
      createEmail(1, { userId: '9', subject: 'S', body: 'B', modifiedOn: new Date(0) }),
    );
    await settle();

    expect(peer.receivedOps('update', 'patch').map((message) => message[0])).toEqual(['update']);
  });
});
