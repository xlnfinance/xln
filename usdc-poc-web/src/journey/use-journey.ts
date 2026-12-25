import { useEffect, useRef, useState } from 'react';
import { commitAccountFrame, prepareAccountAck, prepareOpenAccount, publishAccountRoute, signFrame } from './account';
import type { AccountFrameDraft } from './account';
import {
  crossClosed,
  nextCrossFrame,
  prepareCross,
  prepareCrossAccounts,
  progressCrossCommand,
  progressCrossFrame,
} from './cross-j';
import type { CrossDraft } from './cross-j';
import { CrossJRouteExpired } from './signing/cross-j-deadline';
import { HostedError, sessionRequired } from '../hosted';
import type { HostedSession } from '../hosted';
import { authorizeJourney, readOffer, verifyJourneyWire } from './terms';
import type { Offer, Targets } from './terms';
import { switchChain } from '../metamask';
import type { Wallet, WalletTransaction } from '../metamask';
import { useSourceSpend } from '../use-e2r';
import { baseAction, frameActionLabel } from './actions';
import type { JourneyAction } from './actions';
import { assertProgressOrder, readJourneyProgress } from './status';
import type { JourneyProgress } from './status';
import { usePayout } from './use-payout';
import { useR2CRequest } from './use-r2c-request';

const openingDraft = (draft: CrossDraft | null | void) =>
  Boolean(draft && (draft.kind === 'commands' || draft.expiresAt !== null));

export function useJourney(session: HostedSession | null, wallet: Wallet | null, busy: boolean) {
  const [waiting, setWaiting] = useState<HostedSession | null>(null);
  const [progress, setProgress] = useState<JourneyProgress | null>(null);
  const lastProgress = useRef<JourneyProgress | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [statusFailure, setStatusFailure] = useState<{ session: HostedSession; error: Error } | null>(null);
  const [accountDraft, setAccountDraft] = useState<{ lane: 'command' | 'ack'; draft: AccountFrameDraft } | null>(null);
  const [crossDraft, setCrossDraft] = useState<CrossDraft | null>(null);
  const active = session?.crossJ && progress?.runId === session.runId ? progress : null;
  const statusError = statusFailure?.session === session ? statusFailure.error : null;
  const currentOffer = offer?.terms.runId === session?.runId ? offer : null;
  const payout = usePayout(session, wallet, active, currentOffer, setOffer);
  const verifyWire = (step: 'approval' | 'e2r' | 'r2c', tx: WalletTransaction) => {
    if (!currentOffer) throw new Error('Authorize the run terms before sending.');
    verifyJourneyWire(currentOffer, step, tx);
  };
  const e2r = useSourceSpend(session, wallet, {
    resumedE2RToken: currentOffer?.stage === 'e2r' ? active?.targets.source.tokenAddress : undefined,
    verifyWire,
  });
  const r2c = useSourceSpend(session, wallet, { r2cCounterparty: active?.targets.source.hubEntityId, verifyWire });
  const r2cNeedsRequest = r2c.commandPending && active?.r2c.status === 'awaitingR2C' && active.r2c.depositCertified;
  const r2cRequest = useR2CRequest(
    session,
    wallet,
    r2cNeedsRequest && !statusError && !active.prefixes[0].pending && !active.prefixes[0].pendingJEvent ? active : null,
    busy,
    setOffer,
  );
  const failure = statusError ?? r2cRequest?.error;
  const visibleError = sessionRequired(failure) ? null : failure;
  const signingOpening = openingDraft(crossDraft);

  useEffect(() => {
    if (!session?.crossJ || busy) return;
    const activeSession = session;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const snapshot = await readJourneyProgress(activeSession, controller.signal);
        if (!controller.signal.aborted) {
          if ('status' in snapshot) {
            if (lastProgress.current?.runId === activeSession.runId) throw new Error('Hosted market is no longer ready.');
            setWaiting(activeSession);
          } else applyProgress(snapshot);
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setStatusFailure({
            session: activeSession,
            error: reason instanceof Error ? reason : new Error(String(reason)),
          });
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 1200);
      }
    }
    // Let the next proof proceed. An idle wallet still sees changes and expiry.
    if (signingOpening) timer = setTimeout(poll, 1200);
    else void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [session, busy, signingOpening]);

  function applyProgress(next: JourneyProgress) {
    assertProgressOrder(lastProgress.current, next);
    lastProgress.current = next;
    if (next.cross.accountPairExpired) setCrossDraft(null);
    setWaiting(null);
    setProgress(next);
    setStatusFailure(null);
    return next;
  }

  async function refresh() {
    if (!session) throw new Error('Sign in to resume the hosted run.');
    const snapshot = await readJourneyProgress(session);
    if ('status' in snapshot) throw new Error('Hosted market is no longer ready.');
    return applyProgress(snapshot);
  }

  async function requireOffer(session: HostedSession, targets: Targets, visible: Offer) {
    try {
      const next = await readOffer(session, targets);
      setOffer(next);
      if (next.status !== 'authorized' || next.digest !== visible.digest || next.terms.expiresAt <= Date.now()) {
        throw new HostedError(409, 'Review and authorize the updated run terms.');
      }
      return next;
    } catch (reason) {
      if (reason instanceof HostedError && reason.status === 409) {
        setCrossDraft(current => (current?.kind === 'frames' && current.lane === 'accounts' ? current : null));
        e2r.clearDraft();
        r2c.clearDraft();
      }
      throw reason;
    }
  }

  function getAction(): JourneyAction<void | CrossDraft | null> | null {
    if (!session || !wallet || wallet.address !== session.walletAddress || !active || statusError) return null;
    const {
      targets,
      cross,
      prefixes: [sourcePrefix, targetPrefix],
    } = active;
    if (crossClosed(cross)) return payout.action;
    if (cross.accountPairExpired) return null;
    if (sourcePrefix.pending || sourcePrefix.pendingJEvent || active.r2c.status === 'awaitingCertification')
      return null;

    if (crossDraft) {
      if (crossDraft.kind === 'commands') {
        const role = crossDraft.signatures.length === 0 ? 'target' : 'source';
        return {
          label: `Sign Cross-J ${role} command`,
          run: async () => {
            if (!currentOffer) throw new Error('Review the authorized terms.');
            await requireOffer(session, targets, currentOffer);
            return progressCrossCommand(wallet, targets, crossDraft);
          },
        };
      }
      const next = nextCrossFrame(crossDraft);
      const label = next
        ? frameActionLabel(next, next.binding.entityId === targets.source.entityId ? 'source' : 'target')
        : crossDraft.lane === 'intent'
          ? 'Commit Cross-J intent'
          : 'Commit Cross-J Account frames';
      return {
        label,
        run: async () => {
          if (crossDraft.lane === 'intent' && currentOffer) await requireOffer(session, targets, currentOffer);
          return progressCrossFrame(wallet, targets, crossDraft);
        },
      };
    }

    if (cross.status !== 'notSubmitted') {
      return cross.accountPairReady
        ? (baseAction(wallet, sourcePrefix, 'source') ??
            baseAction(wallet, targetPrefix, 'target') ?? {
              label: 'Prepare Cross-J Account frames',
              run: () => prepareCrossAccounts(targets),
            })
        : null;
    }

    if (accountDraft) {
      const role = accountDraft.draft.binding.entityId === targets.source.entityId ? 'source' : 'target';
      const prefix = `${role} Account ${accountDraft.lane === 'ack' ? 'ACK' : 'proposal'}`;
      return {
        label: frameActionLabel(accountDraft.draft, prefix),
        run: async () => {
          if (accountDraft.draft.submission.signatures.length === accountDraft.draft.proofs.length) {
            await commitAccountFrame(accountDraft.lane, accountDraft.draft);
            setAccountDraft(null);
          } else {
            setAccountDraft({ ...accountDraft, draft: await signFrame(wallet, accountDraft.draft) });
          }
        },
      };
    }

    for (const role of ['source', 'target'] as const) {
      const binding = targets[role];
      const state = targets.accounts[role];
      const base = baseAction(wallet, role === 'source' ? sourcePrefix : targetPrefix, role);
      if (state.status === 'open') {
        const credit = role === 'source' ? 0n : targets.targetCredit;
        if (credit === null) return null;
        return (
          base ?? {
            label: `Open ${role} Hub Account`,
            run: async () => {
              setAccountDraft({ lane: 'command', draft: await prepareOpenAccount(wallet, binding, credit) });
            },
          }
        );
      }
      if (state.routeReady === false)
        return { label: `Publish ${role} route`, run: () => publishAccountRoute(session, wallet, binding) };
      if (state.ackPending)
        return (
          base ?? {
            label: `Prepare ${role} Account ACK`,
            run: async () => {
              setAccountDraft({ lane: 'ack', draft: await prepareAccountAck(binding) });
            },
          }
        );
      if (state.status === 'opening') return null;
    }

    if (!currentOffer) {
      if (r2cNeedsRequest && active.authorization.status === 'authorized' && !r2cRequest?.error) return null;
      return { label: 'Review run terms', run: async () => setOffer(await readOffer(session, targets)) };
    }
    if (currentOffer.status === 'awaitingAuthorization')
      return {
        label: 'Authorize this run',
        run: async () => {
          const accepted = await authorizeJourney(wallet, targets, currentOffer);
          if (accepted.status !== 'authorized' || accepted.digest !== currentOffer.digest) {
            throw new Error('The Runtime did not accept the displayed terms.');
          }
          setOffer(accepted);
        },
      };
    if (currentOffer.terms.expiresAt <= Date.now()) {
      return { label: 'Review updated run terms', run: async () => {
        const next = await readOffer(session, targets);
        // A new grant cannot authenticate a draft that names the old digest.
        // Preserve transaction attempts. Source commands check the WAL before signing.
        if (next.digest !== currentOffer.digest) {
          e2r.clearDraft();
          r2c.clearDraft();
        }
        setOffer(next);
      } };
    }
    if (active.r2c.status === 'certified')
      return (
        baseAction(wallet, sourcePrefix, 'source') ??
        baseAction(wallet, targetPrefix, 'target') ?? {
          label: 'Prepare Cross-J intent',
          run: async () => prepareCross(targets, await requireOffer(session, targets, currentOffer)),
        }
      );
    if (active.r2c.status === 'reverted') return null;
    if (active.r2c.depositCertified) {
      if (!r2c.action || active.r2c.receipt) return null;
      const prepared = r2cRequest?.prepared;
      const request = prepared?.offerDigest === currentOffer.digest ? prepared.request : undefined;
      if (r2cNeedsRequest && !request) return null;
      return {
        label: r2c.action,
        ...(request && { requestDigest: request.digest }),
        run: async () => {
          if (!request) await requireOffer(session, targets, currentOffer);
          await r2c.advance(request);
        },
      };
    }
    if (currentOffer.stage === 'r2c' || currentOffer.stage === 'cross-j' || !e2r.action) return null;
    return {
      label: e2r.action,
      run: async () => {
        await requireOffer(session, targets, currentOffer);
        await e2r.advance();
      },
    };
  }

  return {
    action: getAction(),
    // ACK and command drafts belong to one Hosted session. A new SIWE
    // for the same run must read committed progress before preparing again.
    // Keep lastProgress for the monotonicity check and all submitted hashes.
    forgetSessionDrafts() {
      setProgress(null);
      setAccountDraft(null);
      setCrossDraft(null);
      setOffer(null);
      payout.clearDraft();
      e2r.clearDraft();
      r2c.clearDraft();
    },
    async advance() {
      const current = getAction();
      if (!current || !session) return;
      try {
        // A prepared draft changes no committed state. A commit returns null
        // and must refresh before the next step can use its receipts.
        const draft = await current.run();
        if (draft !== undefined) setCrossDraft(draft);
        if (!openingDraft(draft)) await refresh();
      } catch (error) {
        if (error instanceof CrossJRouteExpired) setCrossDraft(null);
        if (error instanceof HostedError && error.status === 409) payout.clearDraft();
        throw error;
      }
    },
    offer: currentOffer,
    preparing: waiting !== null && waiting === session && !visibleError,
    statusError: visibleError?.message,
    sessionExpired: sessionRequired(failure),
    refresh,
    snapshot: active,
    approvalHash: active?.receipts.approval?.hash ?? e2r.approvalHash,
    depositHash: active?.receipts.deposit?.hash ?? e2r.transactionHash,
    r2cHash: active?.receipts.r2c?.hash ?? active?.r2c.receipt?.hash ?? r2c.transactionHash,
    closed: crossClosed(active?.cross ?? null),
    selectChain: wallet && ((chainId: number) => switchChain(wallet, chainId)),
  };
}
