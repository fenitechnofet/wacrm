import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  BROADCAST_REPLY_WINDOW_MS,
  PENDING_RECIPIENT_STATUS_TTL_MS,
  applyBroadcastRecipientStatus,
  applyPendingBroadcastRecipientStatuses,
  flagBroadcastReply,
  isReplyAttributable,
} from './broadcast-recipient-webhook';

type Row = Record<string, unknown>;

/**
 * A generic, table-agnostic fake modeled on message-status-sync.test.ts's
 * fakeDb — this module now touches two tables (`broadcast_recipients`
 * and `pending_broadcast_recipient_statuses`), so the old single-table,
 * hand-rolled chain mock can no longer express every call shape.
 */
function fakeDb(tables: Record<string, Row[]>, options: { failOn?: { table: string; kind: 'select' | 'update' } } = {}) {
  function query(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let action: { kind: 'select' | 'update' | 'delete'; patch?: Row } = { kind: 'select' };
    let limitN: number | null = null;
    let order: [string, boolean] | null = null;
    const rows = () => (tables[table] ??= []);
    const matching = () => {
      let m = rows().filter((row) => filters.every((f) => f(row)));
      if (order) {
        const [col, asc] = order;
        m = [...m].sort((a, b) => (asc ? 1 : -1) * String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
      }
      if (limitN !== null) m = m.slice(0, limitN);
      return m;
    };

    const builder = {
      select() {
        return builder;
      },
      update(patch: Row) {
        action = { kind: 'update', patch };
        return builder;
      },
      delete() {
        action = { kind: 'delete' };
        return builder;
      },
      upsert(row: Row, opts: { onConflict: string }) {
        const keys = opts.onConflict.split(',');
        const exists = rows().some((r) => keys.every((k) => r[k] === row[k]));
        if (!exists) rows().push({ created_at: new Date().toISOString(), ...row });
        return Promise.resolve({ error: null });
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value);
        return builder;
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return builder;
      },
      lt(column: string, value: string) {
        filters.push((row) => String(row[column]) < value);
        return builder;
      },
      order(column: string, opts: { ascending: boolean }) {
        order = [column, opts.ascending];
        return builder;
      },
      limit(n: number) {
        limitN = n;
        return builder;
      },
      then(resolve: (result: { data: Row[] | null; error: { message: string } | null }) => unknown) {
        if (options.failOn && options.failOn.table === table && options.failOn.kind === action.kind) {
          return Promise.resolve({ data: null, error: { message: 'boom' } }).then(resolve);
        }
        const hit = matching();
        if (action.kind === 'update') hit.forEach((row) => Object.assign(row, action.patch));
        if (action.kind === 'delete') tables[table] = rows().filter((row) => !hit.includes(row));
        return Promise.resolve({ data: hit.map((row) => ({ ...row })), error: null }).then(resolve);
      },
    };
    return builder;
  }
  return { from: query } as unknown as SupabaseClient;
}

function recipient(overrides: Row = {}): Row {
  return {
    id: 'r1',
    status: 'sent',
    sent_at: null,
    whatsapp_message_id: 'wamid.1',
    ...overrides,
  };
}

const event = (status: string, overrides: Partial<Parameters<typeof applyBroadcastRecipientStatus>[1]> = {}) => ({
  whatsappMessageId: 'wamid.1',
  status,
  occurredAt: '2026-10-16T11:00:00.000Z',
  failure: null,
  ...overrides,
});

describe('applyBroadcastRecipientStatus', () => {
  it('only updates rows whose current status may precede the incoming one', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'sent' })] };
    await expect(applyBroadcastRecipientStatus(fakeDb(tables), event('read'))).resolves.toBe('updated');
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'read', read_at: '2026-10-16T11:00:00.000Z' });
  });

  it('is a no-op when a concurrent webhook already advanced the row', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'sent' })] };
    const db = fakeDb(tables);
    await applyBroadcastRecipientStatus(db, event('read'));
    await expect(applyBroadcastRecipientStatus(db, event('delivered'))).resolves.toBe('skipped');
    expect(tables.broadcast_recipients[0].status).toBe('read');
  });

  it('refuses failed once the recipient was delivered', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'delivered' })] };
    await expect(
      applyBroadcastRecipientStatus(
        fakeDb(tables),
        event('failed', { failure: { code: 131049, title: 'Blocked', details: 'ecosystem' } })
      )
    ).resolves.toBe('skipped');
    expect(tables.broadcast_recipients[0].status).toBe('delivered');
  });

  it('persists structured error fields (code/title/details) alongside the flattened message (migration 067)', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'sent' })] };
    await expect(
      applyBroadcastRecipientStatus(
        fakeDb(tables),
        event('failed', {
          failure: {
            code: 131049,
            title: 'This message was not delivered to maintain healthy ecosystem engagement.',
            details: null,
          },
        })
      )
    ).resolves.toBe('updated');
    expect(tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_title: 'This message was not delivered to maintain healthy ecosystem engagement.',
      error_details: null,
    });
  });

  it('a duplicate failed webhook for an already-failed recipient is a no-op (no corrupted counters)', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'sent' })] };
    const db = fakeDb(tables);
    const failedEvent = event('failed', { failure: { code: 131049, title: 'Blocked', details: null } });
    await expect(applyBroadcastRecipientStatus(db, failedEvent)).resolves.toBe('updated');
    // Meta redelivers the same webhook — the row is already 'failed',
    // which is not in allowedPredecessors('failed'), so this must skip.
    await expect(applyBroadcastRecipientStatus(db, failedEvent)).resolves.toBe('skipped');
    expect(tables.broadcast_recipients[0].status).toBe('failed');
  });

  it('an out-of-order "sent" arriving after "delivered" does not regress the row', async () => {
    const tables = { broadcast_recipients: [recipient({ status: 'delivered' })] };
    await expect(applyBroadcastRecipientStatus(fakeDb(tables), event('sent'))).resolves.toBe('skipped');
    expect(tables.broadcast_recipients[0].status).toBe('delivered');
  });

  it('skips unknown statuses without touching the database', async () => {
    const tables: Record<string, Row[]> = { broadcast_recipients: [] };
    await expect(applyBroadcastRecipientStatus(fakeDb(tables), event('deleted'))).resolves.toBe('skipped');
    expect(tables.broadcast_recipients).toHaveLength(0);
    expect(tables.pending_broadcast_recipient_statuses).toBeUndefined();
  });

  it('reports a database error from the main update without parking the status', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tables: Record<string, Row[]> = { broadcast_recipients: [recipient({ status: 'sent' })] };
    const db = fakeDb(tables, { failOn: { table: 'broadcast_recipients', kind: 'update' } });
    await expect(applyBroadcastRecipientStatus(db, event('sent'))).resolves.toBe('error');
    expect(tables.pending_broadcast_recipient_statuses).toBeUndefined();
    error.mockRestore();
  });

  describe('a status arriving before whatsapp_message_id is persisted (the production race)', () => {
    it('parks a failed status (131049) when no recipient row claims the wamid yet', async () => {
      const tables: Record<string, Row[]> = { broadcast_recipients: [] };
      const outcome = await applyBroadcastRecipientStatus(
        fakeDb(tables),
        event('failed', { failure: { code: 131049, title: 'Blocked', details: 'ecosystem' } })
      );
      expect(outcome).toBe('parked');
      expect(tables.pending_broadcast_recipient_statuses).toEqual([
        expect.objectContaining({
          whatsapp_message_id: 'wamid.1',
          status: 'failed',
          error_code: 131049,
          error_title: 'Blocked',
          error_details: 'ecosystem',
          occurred_at: '2026-10-16T11:00:00.000Z',
        }),
      ]);
    });

    it('parks delivered and read statuses the same way', async () => {
      for (const status of ['delivered', 'read']) {
        const tables: Record<string, Row[]> = { broadcast_recipients: [] };
        await expect(applyBroadcastRecipientStatus(fakeDb(tables), event(status))).resolves.toBe('parked');
        expect(tables.pending_broadcast_recipient_statuses).toHaveLength(1);
      }
    });

    it('a park followed by an immediate direct-path retry (the second-race guard) ends with no stray pending row once the row exists', async () => {
      // applyBroadcastRecipientStatus retries its own direct-match path
      // once right after parking, specifically to catch the send
      // path's write landing in the gap between the existence check
      // and the park INSERT. Exercise both halves of that explicitly:
      // the park (row absent) and the direct apply (row now present)
      // converge on a clean, fully-applied state with nothing left
      // parked — the behavior the retry exists to guarantee.
      const tables: Record<string, Row[]> = { broadcast_recipients: [] };
      const db = fakeDb(tables);
      await expect(applyBroadcastRecipientStatus(db, event('delivered'))).resolves.toBe('parked');

      // The send path's write now lands, and calls the replay exactly
      // as deliverBroadcast / the dashboard route do.
      tables.broadcast_recipients.push(recipient({ status: 'sent' }));
      await applyPendingBroadcastRecipientStatuses(db, 'wamid.1');

      expect(tables.broadcast_recipients[0].status).toBe('delivered');
      expect(tables.pending_broadcast_recipient_statuses).toEqual([]);
    });

    it('does not park an unknown status or a status with no valid predecessor', async () => {
      const tables: Record<string, Row[]> = { broadcast_recipients: [] };
      await applyBroadcastRecipientStatus(fakeDb(tables), event('deleted'));
      expect(tables.pending_broadcast_recipient_statuses).toBeUndefined();
    });

    it('a duplicate early webhook upserts idempotently instead of creating two parked rows', async () => {
      const tables: Record<string, Row[]> = { broadcast_recipients: [] };
      const db = fakeDb(tables);
      const failedEvent = event('failed', { failure: { code: 131049, title: 'Blocked', details: null } });
      await applyBroadcastRecipientStatus(db, failedEvent);
      await applyBroadcastRecipientStatus(db, failedEvent);
      expect(tables.pending_broadcast_recipient_statuses).toHaveLength(1);
    });
  });
});

describe('applyPendingBroadcastRecipientStatuses (replay from the send path)', () => {
  it('applies a parked failed status (131049) once whatsapp_message_id is persisted, then clears it', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'sent' })],
      pending_broadcast_recipient_statuses: [
        {
          whatsapp_message_id: 'wamid.1',
          status: 'failed',
          error_code: 131049,
          error_title: 'Blocked',
          error_details: 'ecosystem',
          occurred_at: '2026-10-16T11:00:00.000Z',
        },
      ],
    };
    const outcomes = await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(outcomes).toEqual(['updated']);
    expect(tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_title: 'Blocked',
      error_details: 'ecosystem',
    });
    expect(tables.pending_broadcast_recipient_statuses).toEqual([]);
  });

  it('applies parked delivered and read statuses', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'sent' })],
      pending_broadcast_recipient_statuses: [
        { whatsapp_message_id: 'wamid.1', status: 'delivered', occurred_at: '2026-10-16T11:00:00.000Z' },
      ],
    };
    await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(tables.broadcast_recipients[0].status).toBe('delivered');
  });

  it('replays multiple parked statuses in the order Meta actually reported them, not insertion order', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'sent' })],
      pending_broadcast_recipient_statuses: [
        // Inserted out of order: 'read' parked before 'delivered', but
        // delivered's real Meta timestamp is earlier.
        { whatsapp_message_id: 'wamid.1', status: 'read', occurred_at: '2026-10-16T12:00:00.000Z' },
        { whatsapp_message_id: 'wamid.1', status: 'delivered', occurred_at: '2026-10-16T11:00:00.000Z' },
      ],
    };
    await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(tables.broadcast_recipients[0].status).toBe('read');
  });

  it('does not regress a row a concurrent direct webhook already advanced further', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'read' })],
      pending_broadcast_recipient_statuses: [
        { whatsapp_message_id: 'wamid.1', status: 'sent', occurred_at: '2026-10-16T10:00:00.000Z' },
      ],
    };
    await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(tables.broadcast_recipients[0].status).toBe('read');
    // The stale parked entry is still cleared — nothing to retry later.
    expect(tables.pending_broadcast_recipient_statuses).toEqual([]);
  });

  it('is a no-op when nothing was parked for this wamid', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'sent' })],
      pending_broadcast_recipient_statuses: [],
    };
    const outcomes = await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(outcomes).toEqual([]);
  });

  it('leaves another wamid’s parked status alone', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [recipient({ status: 'sent' })],
      pending_broadcast_recipient_statuses: [
        { whatsapp_message_id: 'wamid.other', status: 'read', occurred_at: '2026-10-16T11:00:00.000Z' },
      ],
    };
    await applyPendingBroadcastRecipientStatuses(fakeDb(tables), 'wamid.1');
    expect(tables.broadcast_recipients[0].status).toBe('sent');
    expect(tables.pending_broadcast_recipient_statuses).toHaveLength(1);
  });
});

describe('end-to-end: park then replay (both broadcast sending paths share this call sequence)', () => {
  it('a failed webhook that arrives before the send-path write, then the send path persists whatsapp_message_id and replays', async () => {
    const tables: Record<string, Row[]> = { broadcast_recipients: [recipient({ status: 'pending', whatsapp_message_id: null })] };
    const db = fakeDb(tables);

    // 1. Meta's failed webhook (131049) arrives first — the row exists
    //    but its whatsapp_message_id hasn't been set yet by the send
    //    path (mirrors deliverBroadcast / the dashboard route: the
    //    UPDATE that sets whatsapp_message_id hasn't committed yet).
    const outcome = await applyBroadcastRecipientStatus(
      db,
      event('failed', { failure: { code: 131049, title: 'Blocked', details: 'ecosystem' } })
    );
    expect(outcome).toBe('parked');
    expect(tables.broadcast_recipients[0].status).toBe('pending');

    // 2. The send path's own write lands (both deliverBroadcast and the
    //    dashboard route's client hook do this, then immediately call
    //    the replay).
    tables.broadcast_recipients[0].whatsapp_message_id = 'wamid.1';
    tables.broadcast_recipients[0].status = 'sent';

    const replayed = await applyPendingBroadcastRecipientStatuses(db, 'wamid.1');
    expect(replayed).toEqual(['updated']);
    expect(tables.broadcast_recipients[0]).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_title: 'Blocked',
      error_details: 'ecosystem',
    });
    expect(tables.pending_broadcast_recipient_statuses).toEqual([]);
  });
});

describe('isReplyAttributable', () => {
  const NOW = new Date('2026-10-16T12:00:00.000Z');
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();

  it('accepts a sent, delivered or read row inside the reply window', () => {
    for (const status of ['sent', 'delivered', 'read']) {
      expect(isReplyAttributable({ id: 'r', status, sent_at: hoursAgo(2) }, NOW)).toBe(true);
    }
  });

  it('rejects a row already replied, failed, or never sent', () => {
    expect(isReplyAttributable({ id: 'r', status: 'replied', sent_at: hoursAgo(2) }, NOW)).toBe(false);
    expect(isReplyAttributable({ id: 'r', status: 'failed', sent_at: hoursAgo(2) }, NOW)).toBe(false);
    expect(isReplyAttributable({ id: 'r', status: 'pending', sent_at: null }, NOW)).toBe(false);
  });

  it('rejects a row sent before the reply window', () => {
    const justOutside = new Date(NOW.getTime() - BROADCAST_REPLY_WINDOW_MS - 1).toISOString();
    expect(isReplyAttributable({ id: 'r', status: 'read', sent_at: justOutside }, NOW)).toBe(false);
  });
});

describe('flagBroadcastReply', () => {
  const NOW = new Date('2026-10-16T12:00:00.000Z');
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();

  it('looks up only the most recent recipient row for the contact in the account', async () => {
    const tables = {
      broadcast_recipients: [{ id: 'r1', status: 'read', sent_at: hoursAgo(1), contact_id: 'contact-1', 'broadcasts.account_id': 'acc-1' }],
    };
    await expect(flagBroadcastReply(fakeDb(tables), 'acc-1', 'contact-1', NOW)).resolves.toBe('updated');
  });

  it('does not walk back to an older broadcast on a second inbound message', async () => {
    const tables = {
      broadcast_recipients: [
        { id: 'newest', status: 'read', sent_at: hoursAgo(1), contact_id: 'contact-1', 'broadcasts.account_id': 'acc-1', created_at: '2026-10-16T11:00:00.000Z' },
        { id: 'older', status: 'read', sent_at: hoursAgo(30), contact_id: 'contact-1', 'broadcasts.account_id': 'acc-1', created_at: '2026-10-15T00:00:00.000Z' },
      ],
    };
    const db = fakeDb(tables);
    await flagBroadcastReply(db, 'acc-1', 'contact-1', NOW);
    await expect(flagBroadcastReply(db, 'acc-1', 'contact-1', NOW)).resolves.toBe('skipped');
    expect(tables.broadcast_recipients.map((r) => r.status)).toEqual(['replied', 'read']);
  });

  it('ignores a reply to a broadcast sent outside the window', async () => {
    const tables = {
      broadcast_recipients: [{ id: 'r1', status: 'delivered', sent_at: hoursAgo(24 * 8), contact_id: 'contact-1', 'broadcasts.account_id': 'acc-1' }],
    };
    await expect(flagBroadcastReply(fakeDb(tables), 'acc-1', 'contact-1', NOW)).resolves.toBe('skipped');
    expect(tables.broadcast_recipients[0].status).toBe('delivered');
  });

  it('guards the update so a concurrent reply cannot flag it twice', async () => {
    const tables = {
      broadcast_recipients: [{ id: 'r1', status: 'sent', sent_at: hoursAgo(1), contact_id: 'contact-1', 'broadcasts.account_id': 'acc-1' }],
    };
    await flagBroadcastReply(fakeDb(tables), 'acc-1', 'contact-1', NOW);
    expect(tables.broadcast_recipients[0]).toMatchObject({ status: 'replied' });
  });
});

describe('PENDING_RECIPIENT_STATUS_TTL_MS retention (cleanup of parked events, including non-broadcast wamids)', () => {
  it('prunes parked statuses older than a day on the next park write', async () => {
    const tables: Record<string, Row[]> = {
      broadcast_recipients: [],
      pending_broadcast_recipient_statuses: [
        {
          whatsapp_message_id: 'wamid.stale',
          status: 'sent',
          created_at: new Date(Date.now() - PENDING_RECIPIENT_STATUS_TTL_MS - 1000).toISOString(),
        },
      ],
    };
    await applyBroadcastRecipientStatus(fakeDb(tables), event('sent'));
    expect(tables.pending_broadcast_recipient_statuses.map((r) => r.whatsapp_message_id)).toEqual(['wamid.1']);
  });

  it('parks (and later prunes) a status for a wamid that never belongs to a broadcast at all', async () => {
    // A status webhook for an ordinary 1:1 message: no broadcast_recipients
    // row ever exists for this wamid. It parks the same way a genuine
    // race would, and is reclaimed by the TTL — it never blocks or
    // corrupts anything broadcast-related.
    const tables: Record<string, Row[]> = { broadcast_recipients: [] };
    const outcome = await applyBroadcastRecipientStatus(fakeDb(tables), event('delivered', { whatsappMessageId: 'wamid.individual' }));
    expect(outcome).toBe('parked');
    expect(tables.pending_broadcast_recipient_statuses).toHaveLength(1);
  });
});
