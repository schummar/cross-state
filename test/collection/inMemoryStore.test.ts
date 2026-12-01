import { createEmail, emailCollection, exampleEmails } from './fixtures';
import { InMemoryStore } from '@collection/inMemoryStore';
import { describe, expect, test } from 'vite-plus/test';

function createStore() {
  return new InMemoryStore({ collection: emailCollection, initialData: exampleEmails });
}

describe('InMemoryStore', () => {
  test('initial data gets increasing versions', () => {
    const store = createStore();

    expect(store.getState().seq).toBe(3);
    expect(store.list({}, null).map((x) => [x.item.id, x.v])).toEqual([
      ['1', 1],
      ['2', 2],
      ['3', 3],
    ]);
  });

  test('every store has its own epoch unless specified', () => {
    expect(createStore().getState().epoch).not.toBe(createStore().getState().epoch);
    expect(new InMemoryStore({ collection: emailCollection, epoch: 'x' }).getState().epoch).toBe(
      'x',
    );
  });

  test('put assigns the next sequence number as version', () => {
    const store = createStore();
    const item = createEmail(1, { subject: 'changed' });

    expect(store.put(item)).toEqual({
      seq: 4,
      id: '1',
      old: { item: exampleEmails[0], v: 1 },
      new: { item, v: 4 },
    });
    expect(store.get('1')).toEqual({ item, v: 4 });
    expect(store.put(createEmail(9))).toMatchObject({ seq: 5, old: null });
  });

  test('delete consumes a sequence number', () => {
    const store = createStore();

    expect(store.delete('2')).toEqual({
      seq: 4,
      id: '2',
      old: { item: exampleEmails[1], v: 2 },
      new: null,
    });
    expect(store.get('2')).toBe(null);
    expect(store.delete('2')).toBe(null);
    expect(store.getState().seq).toBe(4);
  });

  test('list filters by include, exclude and version', () => {
    const store = createStore();
    store.put(createEmail(1, { subject: 'changed' }));

    expect(store.list({ userId: '1' }, null).map((x) => x.item.id)).toEqual(['3', '1']);
    expect(store.list({ userId: '1', $nor: [{ id: '3' }] }, null).map((x) => x.item.id)).toEqual([
      '1',
    ]);
    expect(store.list({}, 2).map((x) => x.item.id)).toEqual(['3', '1']);
    expect(store.list({}, 4)).toEqual([]);
    expect(store.list({ userId: '1', id: '3' }, null).map((x) => x.item.id)).toEqual(['3']);
  });

  test('conditional writes', () => {
    const store = createStore();

    expect(store.put(createEmail(1), { ifVersion: 2 })).toEqual({ conflict: true });
    expect(store.put(createEmail(1), { ifVersion: null })).toEqual({ conflict: true });
    expect(store.put(createEmail(1), { ifVersion: 1 })).toMatchObject({ seq: 4 });
    expect(store.put(createEmail(9), { ifVersion: 1 })).toEqual({ conflict: true });
    expect(store.put(createEmail(9), { ifVersion: null })).toMatchObject({ seq: 5 });
    expect(store.delete('9', { ifVersion: 1 })).toEqual({ conflict: true });
    expect(store.delete('9', { ifVersion: 5 })).toMatchObject({ seq: 6 });
    expect(store.getState().seq).toBe(6);
  });
});
