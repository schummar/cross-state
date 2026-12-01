import { createEmail, exampleEmails, settle, setup, type Email } from './fixtures';
import {
  useCollection,
  useCollectionItem,
  useCollectionItemQuery,
  useCollectionQuery,
} from '@collection/useCollection';
import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, expectTypeOf, test, vi } from 'vite-plus/test';

describe('useCollection', () => {
  test('renders items and updates when they change', async () => {
    const { createPeer, server } = setup();
    const { client } = createPeer();
    const renders = vi.fn();

    function Component() {
      const emails = useCollection(client, { userId: '1' });
      renders(emails.length);

      return <div data-testid="div">{emails.map((email) => email.subject).join(',')}</div>;
    }

    render(<Component />);
    const div = screen.getByTestId('div');
    expect(div.textContent).toBe('');

    await act(() => settle());
    expect(div.textContent).toBe('Hello 1,Hello 3');

    await act(async () => {
      await server.put(createEmail(1, { subject: 'Updated' }));
      await server.put(createEmail(2, { userId: '2', subject: 'Not mine' }));
      await settle();
    });
    expect(div.textContent).toBe('Updated,Hello 3');

    act(() => {
      void client.put(createEmail(4, { subject: 'Local' }));
    });
    expect(div.textContent).toBe('Updated,Hello 3,Local');

    // Renders: initial, sync started, synced, update, local change. None for the change that did not concern the query.
    expect(renders.mock.calls.map(([count]) => count)).toEqual([0, 0, 2, 2, 3]);
  });

  test('exposes the sync state', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const states: string[] = [];

    function Component() {
      const { status, isSyncing, items } = useCollectionQuery(peer.client, {});
      states.push(`${status}:${isSyncing}:${items.length}`);
      return null;
    }

    render(<Component />);
    await act(() => settle());
    act(() => peer.link.disconnect());
    await act(async () => {
      peer.link.connect();
      await settle();
    });

    expect(states).toEqual([
      'pending:false:0',
      'pending:true:0',
      'synced:false:3',
      'local:false:3',
      'local:true:3',
      'synced:false:3',
    ]);
  });

  test('stops the query when the component unmounts', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    function Component() {
      useCollection(peer.client, {});
      return null;
    }

    const { unmount } = render(<Component />);
    await act(() => settle());
    unmount();
    await settle();

    expect(peer.sentOps().map((x) => x[0])).toEqual(['enable', 'disable']);
    expect(peer.client.getQuery({}).get().items).toEqual(exampleEmails);
  });

  test('components with the same query share one subscription', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    function Component() {
      return <span>{useCollection(peer.client, {}).length}</span>;
    }

    render(
      <>
        <Component />
        <Component />
      </>,
    );
    await act(() => settle());

    expect(peer.sentOps('enable')).toHaveLength(1);
  });
});

describe('useCollectionItem', () => {
  test('renders a single item and keeps it up to date', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();
    const renders = vi.fn();

    function Component() {
      const email = useCollectionItem(peer.client, '2');
      expectTypeOf(email).toEqualTypeOf<Email | undefined>();
      renders(email?.subject);

      return <div data-testid="div">{email?.subject ?? 'nothing'}</div>;
    }

    render(<Component />);
    const div = screen.getByTestId('div');
    expect(div.textContent).toBe('nothing');

    await act(() => settle());
    expect(div.textContent).toBe('Hello 2');
    // Only that one item was fetched
    expect(peer.sentOps('enable')).toEqual([
      ['enable', expect.any(String), { id: '2' }, null, false],
    ]);
    expect(peer.receivedOps('update')).toHaveLength(1);
    expect(peer.client.items).toHaveLength(1);

    await act(async () => {
      await server.put(createEmail(2, { subject: 'Updated' }));
      await server.put(createEmail(1, { subject: 'Other item' }));
      await settle();
    });
    expect(div.textContent).toBe('Updated');
    expect(renders.mock.calls.map(([subject]) => subject)).toEqual([
      undefined,
      undefined,
      'Hello 2',
      'Updated',
    ]);
  });

  test('shows optimistic changes', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    function Component() {
      return (
        <div data-testid="div">{useCollectionItem(peer.client, '1')?.subject ?? 'nothing'}</div>
      );
    }

    render(<Component />);
    const div = screen.getByTestId('div');
    await act(() => settle());

    act(() => {
      void peer.client.put(createEmail(1, { subject: 'Local' }));
    });
    expect(div.textContent).toBe('Local');

    await act(() => settle());
    expect(div.textContent).toBe('Local');
    expect(peer.client.pending).toEqual([]);
  });

  test('becomes undefined when the item is deleted', async () => {
    const { createPeer, server } = setup();
    const peer = createPeer();

    function Component() {
      return (
        <div data-testid="div">{useCollectionItem(peer.client, '1')?.subject ?? 'nothing'}</div>
      );
    }

    render(<Component />);
    const div = screen.getByTestId('div');
    await act(() => settle());
    expect(div.textContent).toBe('Hello 1');

    await act(async () => {
      await server.delete('1');
      await settle();
    });
    expect(div.textContent).toBe('nothing');

    await act(async () => {
      await server.put(createEmail(1, { subject: 'Back again' }));
      await settle();
    });
    expect(div.textContent).toBe('Back again');
  });

  test('an item that does not exist is known to be missing', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    const states: string[] = [];

    function Component() {
      const { item, isInitialized, status, isSyncing } = useCollectionItemQuery(
        peer.client,
        'nope',
      );
      states.push(`${item?.id}:${isInitialized}:${status}:${isSyncing}`);
      return null;
    }

    render(<Component />);
    await act(() => settle());

    expect(states).toEqual([
      'undefined:false:pending:false',
      'undefined:false:pending:true',
      'undefined:true:synced:false',
    ]);
  });

  test('exposes the sync state of the item', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    let latest: unknown;

    function Component() {
      latest = useCollectionItemQuery(peer.client, '1');
      return null;
    }

    render(<Component />);
    await act(() => settle());

    expect(latest).toEqual({
      item: exampleEmails[0],
      isInitialized: true,
      status: 'synced',
      isSyncing: false,
      error: undefined,
    });

    act(() => peer.link.disconnect());
    expect(latest).toMatchObject({ item: exampleEmails[0], status: 'local' });
  });

  test('follows the id', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    let setId: (id: string) => void = () => undefined;

    function Component() {
      const [id, set] = useState('1');
      setId = set;
      return (
        <div data-testid="div">{useCollectionItem(peer.client, id)?.subject ?? 'nothing'}</div>
      );
    }

    render(<Component />);
    const div = screen.getByTestId('div');
    await act(() => settle());
    expect(div.textContent).toBe('Hello 1');

    act(() => setId('3'));
    expect(div.textContent).toBe('nothing');
    await act(() => settle());
    expect(div.textContent).toBe('Hello 3');

    expect(peer.sentOps('enable', 'disable').map((message) => [message[0], message[2]])).toEqual([
      ['enable', { id: '1' }],
      ['disable', undefined],
      ['enable', { id: '3' }],
    ]);
  });

  test('without an id nothing is subscribed', async () => {
    const { createPeer } = setup();
    const peer = createPeer();
    let setId: (id: string | null) => void = () => undefined;
    let latest: unknown;

    function Component() {
      const [id, set] = useState<string | null | undefined>(undefined);
      setId = set;
      latest = useCollectionItemQuery(peer.client, id);
      return null;
    }

    render(<Component />);
    await act(() => settle());

    expect(peer.sentOps()).toEqual([]);
    expect(latest).toEqual({
      item: undefined,
      isInitialized: false,
      status: 'pending',
      isSyncing: false,
      error: undefined,
    });

    act(() => setId('1'));
    await act(() => settle());
    expect(latest).toMatchObject({ item: exampleEmails[0], status: 'synced' });

    act(() => setId(null));
    await act(() => settle());
    expect(latest).toMatchObject({ item: undefined, status: 'pending' });
    expect(peer.sentOps().map((message) => message[0])).toEqual(['enable', 'disable']);
  });

  test('uses what a list has already loaded', async () => {
    const { createPeer } = setup();
    const peer = createPeer();

    function Component() {
      const emails = useCollection(peer.client, {});
      const first = useCollectionItem(peer.client, emails[0]?.id);
      return <div data-testid="div">{first?.subject ?? 'nothing'}</div>;
    }

    render(<Component />);
    await act(() => settle());

    expect(screen.getByTestId('div').textContent).toBe('Hello 1');
    // The list has brought the item, so the server has nothing to send for it
    expect(peer.receivedOps('update')).toHaveLength(3);
  });

  test('the id is typed', () => {
    const { createPeer } = setup();
    const { client } = createPeer();

    function Component() {
      // @ts-expect-error ids of emails are strings
      useCollectionItem(client, 1);
      return null;
    }

    expect(Component).toBeTypeOf('function');
  });
});
