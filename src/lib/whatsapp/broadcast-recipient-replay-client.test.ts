import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayRecipientStatus } from './broadcast-recipient-replay-client';

describe('replayRecipientStatus (dashboard wizard client-side replay trigger)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts recipientId and whatsappMessageId to the replay endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok' }) });
    vi.stubGlobal('fetch', fetchMock);

    await replayRecipientStatus({ recipientId: 'r-1', whatsappMessageId: 'wamid.1' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/whatsapp/broadcast/replay-recipient-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipientId: 'r-1', whatsappMessageId: 'wamid.1' }),
    });
  });

  it('never throws when the network request fails (best-effort)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    await expect(
      replayRecipientStatus({ recipientId: 'r-1', whatsappMessageId: 'wamid.1' })
    ).resolves.toBeUndefined();
  });

  it('never throws when the endpoint responds with an error status', async () => {
    // fetch() itself only rejects on a network-level failure — a 403/404
    // response still resolves normally. This call must stay a no-op
    // either way: the send loop it's called from must never see a
    // rejected promise or a thrown error from this helper.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'Recipient not found' }) })
    );

    await expect(
      replayRecipientStatus({ recipientId: 'wrong-account-recipient', whatsappMessageId: 'wamid.1' })
    ).resolves.toBeUndefined();
  });
});
