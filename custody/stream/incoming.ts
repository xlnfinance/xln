import type { CustodyStore, SessionRecord } from '../store';

/** The per-owner sequence is assigned in the same transaction as available balance. */
export function incomingStream(req: Request, store: CustodyStore, session: SessionRecord): Response {
  const cursor = req.headers.get('Last-Event-ID') ?? new URL(req.url).searchParams.get('after') ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
    return new Response('INVALID_DEPOSIT_CURSOR', { status: 400 });
  let after = Number(cursor);
  // A saved position above this owner's highest credit comes from a reset or wiped ledger;
  // silently streaming from `after` would skip the first credits.
  if (after > store.maxCreditSeq(session.userId)) return new Response('STALE_DEPOSIT_CURSOR', { status: 409 });
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (req.signal.aborted || store.getSessionByToken(session.token)?.userId !== session.userId)
        return controller.close();
      const deposits = store.incoming(session.userId, after);
      for (const row of deposits) {
        if (!row.credited || row.creditSeq === null || row.creditSeq <= after) throw new Error('INVALID_DEPOSIT_ORDER');
        after = row.creditSeq;
        const data = JSON.stringify({
          id: row.eventKey,
          rail: row.rail,
          tokenId: row.tokenId,
          amountMinor: row.amountMinor.toString(),
          fromEntityId: row.fromEntityId,
          createdAt: row.createdAt,
        });
        controller.enqueue(encoder.encode(`id: ${after}\nevent: deposit\ndata: ${data}\n\n`));
      }
      if (!deposits.length) {
        controller.enqueue(encoder.encode(': live\n\n'));
        await Bun.sleep(3000);
      }
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
  });
}
