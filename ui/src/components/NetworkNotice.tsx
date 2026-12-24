import { useEffect, useState } from 'react';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import './runtime-command-gate.css';

const POLL_MS = 1_000;
const BACK_ONLINE_MS = 8_000;

const TEXT = {
  offline: {
    title: 'The wallet is offline',
    detail:
      'It lost the connection to the network and is trying to connect again by itself. Your money is safe. Keep this page open: a payment that is not finished continues when the connection is back.',
  },
  'older-session': {
    title: 'The wallet is offline',
    detail:
      'The network still holds an earlier session of this wallet. This page connects by itself when that session ends. If the wallet is open on another device, close it there. Your money is safe.',
  },
  back: { title: 'The wallet is back online', detail: 'Payments continue.' },
} as const;

/** Null while no wallet is open on this page. */
const readConnection = (): 'online' | 'offline' | 'older-session' | null => {
  const env = getEmbeddedEnv();
  if (!env) return null;
  const retry = env.infrastructure?.p2p?.getReconnectState();
  if (!retry) return 'online';
  return retry.olderSessionOpen ? 'older-session' : 'offline';
};

/** Says that the connection is lost and that it is back. A stopped Runtime has its own notice. */
export function NetworkNotice() {
  const ready = useApp(s => s.commandReady);
  const [state, setState] = useState<'online' | keyof typeof TEXT>('online');
  useEffect(() => {
    const timer = setInterval(() => {
      const next = readConnection();
      setState(previous => {
        if (next === null) return 'online';
        if (next !== 'online') return next;
        return previous === 'online' ? 'online' : 'back';
      });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (state !== 'back') return undefined;
    const timer = setTimeout(() => setState('online'), BACK_ONLINE_MS);
    return () => clearTimeout(timer);
  }, [state]);
  if (state === 'online' || !ready) return null;
  return (
    <aside className="notice runtime-command-gate" data-testid="network-notice" data-state={state} role="status">
      <strong>{TEXT[state].title}</strong>
      <span>{TEXT[state].detail}</span>
    </aside>
  );
}
