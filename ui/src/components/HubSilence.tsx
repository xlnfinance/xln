import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { switchActiveEntity } from '../runtime/entities';

/** A hub answers in seconds. After this long the person must know the way out. */
const HUB_SILENT_MS = 3 * 60_000;

/** Renders again when the silence becomes too long, also when nothing else happens. */
export function useHubSilent(since: number | null): boolean {
  const [, render] = useState(0);
  useEffect(() => {
    const left = since === null ? 0 : since + HUB_SILENT_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => render(count => count + 1), left);
    return () => clearTimeout(timer);
  }, [since]);
  return since !== null && Date.now() - since >= HUB_SILENT_MS;
}

/** `entityId` owns the Account with this hub; it may live on the other network. */
export function HubSilence({ entityId, hubId, hub }: { entityId: string; hubId: string; hub: string }) {
  return (
    <>
      {' '}{hub} does not answer.{' '}
      <Link to={`/accounts/${hubId}?close=1`} onClick={() => switchActiveEntity(entityId)} data-testid="order-dispute">
        A dispute returns your money without it
      </Link>.
    </>
  );
}
