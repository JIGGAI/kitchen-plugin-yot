import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReportClient } from '../client';

afterEach(() => vi.unstubAllGlobals());

describe('YOT report request timeout', () => {
  it('aborts a half-open request so the payout reconciler can run again', async () => {
    const hangingFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason || new Error('aborted')), { once: true });
    }));
    vi.stubGlobal('fetch', hangingFetch);
    const client = createReportClient({} as any, { requestDelayMs: 0, requestTimeoutMs: 10 });
    await expect(client.getParameters('StaffCashoutReport', {})).rejects.toThrow(/timed out after 10ms/);
    expect(hangingFetch).toHaveBeenCalledTimes(1);
  });
});
