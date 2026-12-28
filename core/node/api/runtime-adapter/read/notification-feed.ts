import type { RuntimeAdapterFrameReceiptResponse } from '../types';

export type RuntimeNotificationPage = RuntimeAdapterFrameReceiptResponse & {
  incoming: { height: number; count: number }[];
};

// One committed read supplies the selected wallet's receipts and the Runtime's
// incoming feed. Never copy another Entity's payment details into a notification.
export function projectNotifications(
  page: RuntimeAdapterFrameReceiptResponse,
  selected: string,
  ownsWallet: (entityId: string) => boolean,
): RuntimeNotificationPage {
  const incoming: RuntimeNotificationPage['incoming'] = [];
  const receipts: RuntimeNotificationPage['receipts'] = [];
  for (const receipt of page.receipts) {
    const seen = new Set<string>();
    const logs = receipt.logs.filter(log => {
      const owner = String(log.entityId ?? log.data?.['entityId'] ?? '').toLowerCase();
      if (log.message === 'HtlcReceived' && ownsWallet(owner)) {
        const hashlock = log.data?.['hashlock'];
        if (typeof hashlock !== 'string' || !hashlock) throw new Error('RECEIPT_HASHLOCK_MISSING');
        seen.add(owner + ':' + hashlock.toLowerCase());
      }
      if (log.message === 'DirectPaymentReceived' && ownsWallet(owner)) {
        const paymentId = log.data?.['paymentId'];
        if (typeof paymentId !== 'string' || !paymentId) throw new Error('RECEIPT_PAYMENT_ID_MISSING');
        seen.add(`${owner}:direct:${paymentId}`);
      }
      return owner === selected;
    });
    if (seen.size) incoming.push({ height: receipt.height, count: seen.size });
    if (logs.length) receipts.push({ ...receipt, logs });
  }
  return { ...page, incoming, receipts, returned: receipts.length };
}

// Read state is local to this Runtime subscription. It never changes the WAL
// or the financial state. Only unread heights need to survive a rewind.
export class RuntimeNotificationFeed {
  private readonly pending = new Map<number, number>();
  private count = 0;
  constructor(public through: number) {}

  advance(through: number, incoming: RuntimeNotificationPage['incoming']): number {
    if (through < this.through) {
      for (const [height, count] of this.pending) {
        if (height <= through) continue;
        this.pending.delete(height);
        this.count -= count;
      }
    }
    for (const { height, count } of incoming) {
      if (height <= this.through || height > through || this.pending.has(height)) continue;
      this.pending.set(height, count);
      this.count += count;
    }
    this.through = through;
    return this.count;
  }

  markRead(): number {
    this.pending.clear();
    this.count = 0;
    return this.count;
  }
}
