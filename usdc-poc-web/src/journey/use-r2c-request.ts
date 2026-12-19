import { useEffect, useEffectEvent, useState } from 'react';
import { prepareBatchCommand, type BatchSigningRequest } from '../e2r';
import type { HostedSession } from '../hosted';
import { checkWallet } from '../metamask';
import type { Wallet } from '../metamask';
import type { JourneyProgress } from './status';
import { bindOffer } from './terms';
import type { Offer } from './terms';

type Prepared = { offerDigest: string; request: BatchSigningRequest };

export function useR2CRequest(
  session: HostedSession | null,
  wallet: Wallet | null,
  progress: JourneyProgress | null,
  busy: boolean,
  setOffer: (offer: Offer) => void,
) {
  const [result, setResult] = useState<{
    session: HostedSession;
    wallet: Wallet;
    expiresAt: number;
    prepared?: Prepared;
    error?: Error;
  } | null>(null);
  const expiry = progress?.authorization.status === 'authorized' ? progress.authorization.expiresAt : null;
  const hub = progress?.targets.source.hubEntityId;
  const prepare = useEffectEvent(async (active: HostedSession, signer: Wallet, signal: AbortSignal) => {
    if (!progress) return;
    const { targets } = progress;
    await checkWallet(signer, targets.source.chainId);
    signal.throwIfAborted();
    const request = await prepareBatchCommand(active, signer, { kind: 'r2c', counterpartyId: targets.source.hubEntityId }, signal);
    signal.throwIfAborted();
    if (!request.authorization) throw new Error('The Runtime did not return the R2C authorization.');
    const offer = bindOffer(active, targets, request.authorization);
    if (offer.status !== 'authorized' || offer.stage !== 'r2c' || offer.terms.expiresAt <= Date.now()) return;
    setOffer(offer);
    return { offerDigest: offer.digest, request };
  });

  useEffect(() => {
    if (busy || !session || !wallet || wallet.address !== session.walletAddress || !expiry || expiry <= Date.now()) return;
    const controller = new AbortController();
    const scope = { session, wallet, expiresAt: expiry };
    setResult(null);
    void prepare(session, wallet, controller.signal).then(prepared => {
      if (prepared && !controller.signal.aborted) setResult({ ...scope, prepared });
    }).catch(reason => {
      if (!controller.signal.aborted) setResult({ ...scope, error: reason instanceof Error ? reason : new Error(String(reason)) });
    });
    return () => controller.abort();
  }, [session, wallet, busy, expiry, hub]);

  return result?.session === session && result.wallet === wallet && result.expiresAt === expiry ? result : null;
}
