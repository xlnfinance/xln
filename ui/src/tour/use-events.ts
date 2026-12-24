import { useEffect, useRef, useState } from 'react';
import type { RuntimeAdapter, RuntimeAdapterFrameReceiptResponse } from '@xln/core/node/api/runtime-adapter/types';
import { getAdapter } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import type { TourEvent } from './step';

const NAMES = ['HtlcFinalized', 'HtlcReceived', 'SwapFilled'];

/** Every record of the wallet in these heights. The journal answers in pages. */
export async function readTourEvents(adapter: Pick<RuntimeAdapter, 'read'>, entityId: string, from: number, to: number): Promise<TourEvent[]> {
  const events: TourEvent[] = [];
  for (let next = from; next <= to;) {
    const page = await adapter.read<RuntimeAdapterFrameReceiptResponse>('frame-receipts', { fromHeight: next, toHeight: to, limit: 500, entityId, eventNames: NAMES });
    if (page.fromHeight !== next || page.toHeight < next || page.toHeight > to) throw new Error('TUTORIAL_RECEIPT_RANGE_INVALID');
    for (const { height, logs } of page.receipts) for (const { message, data } of logs) if (data) events.push({ height, name: message, data });
    next = page.toHeight + 1;
  }
  return events;
}

const NONE = { key: '', upTo: 0, events: [] as TourEvent[] };

/** What the wallet has committed since the step was opened. Steps end on these records, never on a press. */
export function useTourEvents(entityId: string, stepId: string, since: number | null): { events: readonly TourEvent[]; error: string } {
  const height = useApp(s => s.height);
  const connected = useApp(s => s.adapterStatus === 'connected');
  const key = `${entityId} ${stepId} ${since}`;
  const [read, setRead] = useState(NONE);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const known = read.key === key ? read : { key, upTo: since ?? 0, events: [] };
  useEffect(() => {
    const adapter = getAdapter();
    if (!adapter || !connected || since === null || busy.current || known.upTo >= height) return;
    busy.current = true;
    readTourEvents(adapter, entityId, known.upTo + 1, height).then(
      events => { setRead({ key, upTo: height, events: [...known.events, ...events] }); setError(''); },
      failure => setError(failure instanceof Error ? failure.message : String(failure)),
    ).finally(() => { busy.current = false; });
  });
  return { events: known.events, error };
}
