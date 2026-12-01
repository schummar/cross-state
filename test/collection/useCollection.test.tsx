import { createEmail, exampleEmails, settle, setup } from './fixtures';
import { useCollection, useCollectionQuery } from '@collection/useCollection';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vite-plus/test';

describe('useCollection', () => {
  test('renders items and updates when they change', async () => {
    const { createPeer, server } = setup();
    const { client } = createPeer();
    const renders = vi.fn();

    function Component() {
      const emails = useCollection(client, { query: { userId: '1' } });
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
      void client.update(createEmail(4, { subject: 'Local' }));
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
      const { status, isSyncing, items } = useCollectionQuery(peer.client, { query: {} });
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
      useCollection(peer.client, { query: {} });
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
      return <span>{useCollection(peer.client, { query: {} }).length}</span>;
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
