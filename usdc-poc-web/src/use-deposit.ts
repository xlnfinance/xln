import { useEffect, useRef, useState } from 'react';
import { commitDeposit, hosted, HostedError, readDeposit, sessionRequired } from './hosted';
import type { DepositView, FrameSubmission, HostedSession, Receipt } from './hosted';
import { connectMetaMask, restoreMetaMask, signTyped, switchChain } from './metamask';
import type { Wallet } from './metamask';
import { assertCurrentRequest, assertDepositRequest, beginFrame, currentRequest, login, sameEvent } from './signing';
import type { FrameDraft } from './signing';
import { useSourceSpend } from './use-e2r';
import { useJourney } from './journey/use-journey';
import { withdrawalProof } from './journey/payout';
import { useInitialAnchors } from './use-initial-anchors';

type Submission = {
  runId: string;
  packet: FrameSubmission;
  receipt?: Receipt;
};

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error && 'message' in error && typeof error.message === 'string')
    return error.message;
  return String(error);
}

function certificationView(progress: NonNullable<ReturnType<typeof useJourney>['snapshot']>, closed: boolean) {
  return progress.prefixes[closed && progress.nextAction === 'certify-target' ? 1 : 0];
}

export function useDeposit() {
  const [session, setSession] = useState<HostedSession | null>(null);
  const [depositView, setView] = useState<DepositView | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [draft, setDraft] = useState<FrameDraft | null>(null);
  const [submission, setSubmission] = useState<Submission | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const polling = useRef<AbortController | null>(null);
  const acting = useRef(false);
  const currentSubmission = submission?.runId === session?.runId ? submission : null;
  const anchors = useInitialAnchors(session, wallet, busy);
  const anchoredSession = anchors.ready ? session : null;
  const e2r = useSourceSpend(anchoredSession, wallet);
  const journey = useJourney(anchoredSession, wallet, busy);
  const progress = journey.snapshot;
  const view =
    anchoredSession?.crossJ && progress ? certificationView(progress, journey.closed) : anchoredSession && depositView;
  const targetRecovery = Boolean(view && progress && view.entityId === progress.targets.target.entityId);

  function applyView(next: DepositView) {
    setView(next);
    setDraft(current =>
      current?.entityId === next.entityId && sameEvent(current.event, next.pendingJEvent) ? current : null,
    );
  }

  function forgetSession() {
    journey.forgetSessionDrafts();
    setSession(null);
    setView(null);
    setDraft(null);
  }

  function showError(reason: unknown) {
    if (sessionRequired(reason)) {
      forgetSession();
      setNotice('Sign in with Ethereum to resume the hosted run.');
    } else {
      setError(messageOf(reason));
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void hosted<HostedSession>('session', undefined, controller.signal)
      .then(result => {
        setSession(result);
      })
      .catch(reason => {
        if (!controller.signal.aborted && !sessionRequired(reason)) showError(reason);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!session || wallet) return;
    let active = true;
    void restoreMetaMask(session.walletAddress)
      .then(connected => {
        if (active && connected) setWallet(current => current ?? connected);
      })
      .catch(reason => {
        if (active) setError(messageOf(reason));
      });
    return () => { active = false; };
  }, [session, wallet]);

  useEffect(() => {
    if (journey.sessionExpired || sessionRequired(anchors.error)) {
      forgetSession();
      setNotice('Sign in with Ethereum to resume the hosted run.');
    }
  }, [journey.sessionExpired, anchors.error]);

  useEffect(() => {
    if (!anchoredSession || anchoredSession.crossJ || busy) return;
    const active = anchoredSession;
    const controller = new AbortController();
    polling.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await readDeposit(active, controller.signal);
        if (!controller.signal.aborted) applyView(next);
      } catch (reason) {
        if (!controller.signal.aborted) showError(reason);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 1_000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [anchoredSession, busy]);

  async function refreshView(active: HostedSession) {
    if (!anchors.ready) {
      await anchors.refresh(active);
      return null;
    }
    if (active.crossJ) {
      const progress = await journey.refresh();
      const next = certificationView(progress, journey.closed);
      setDraft(current =>
        current?.entityId === next.entityId && sameEvent(current.event, next.pendingJEvent) ? current : null,
      );
      return next;
    }
    const next = await readDeposit(active);
    applyView(next);
    return next;
  }

  async function act(operation: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    polling.current?.abort();
    setBusy(true);
    setNotice('');
    setError('');
    try {
      await operation();
    } catch (reason) {
      if (reason instanceof HostedError && reason.status === 409 && session) {
        e2r.clearDraft();
        setDraft(null);
        setSubmission(current => (current?.receipt ? current : null));
        try {
          await refreshView(session);
          if (session.crossJ && reason.code === 'HOSTED_JOURNEY_AUTHORITY_EXPIRED')
            setNotice('The grant expired. Review the remaining operations before signing.');
          else if (session.crossJ) showError(reason);
          else setNotice('Signing request changed. Hosted state refreshed.');
        } catch (refreshError) {
          setView(null);
          if (session.crossJ && sessionRequired(refreshError) && reason.code !== 'HOSTED_JOURNEY_AUTHORITY_EXPIRED')
            showError(reason);
          showError(refreshError);
        }
      } else {
        showError(reason);
      }
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  async function submit(active: HostedSession, packet: FrameSubmission) {
    const result = await commitDeposit(packet);
    if (result.status !== 'committed' || result.digest !== packet.digest || result.frameHash !== packet.frameHash) {
      throw new Error('The Runtime returned a receipt for a different frame.');
    }
    setSubmission({ runId: active.runId, packet, receipt: result });
    setDraft(null);
    await refreshView(active);
  }

  async function sign(active: HostedSession, shown: DepositView, signer: Wallet) {
    const next = await refreshView(active);
    if (!next) throw new HostedError(409, 'Wait for the initial J anchor.');
    assertCurrentRequest(shown, next, draft);
    const request = currentRequest(next, draft);
    if (!request || signer.address !== active.walletAddress) throw new Error('Connect the wallet bound to this run.');
    assertDepositRequest(request, next, signer);
    const signature = await signTyped(signer, next, request.proof, draft?.counterpartyId);
    const { entityId } = next;
    if (request.kind === 'J-prefix') {
      await hosted('j-prefix/attest', { entityId, digest: request.proof.digest, signature });
    } else if (request.kind === 'J-event' && next.pendingJEvent) {
      const binding = targetRecovery ? progress?.targets.target : progress?.targets.source;
      const validateBatch =
        targetRecovery && binding ? withdrawalProof(binding, progress?.payoutPlan ?? null) : undefined;
      setDraft(await beginFrame(next, next.pendingJEvent, signature, binding, validateBatch));
    } else if (draft) {
      const signatures = [...draft.signatures, signature];
      setDraft({ ...draft, signatures });
      if (signatures.length < draft.manifest.length) return;
      const packet = { entityId, digest: draft.event.signingRequest.digest, frameHash: draft.frameHash, signatures };
      setSubmission({ runId: active.runId, packet });
      await submit(active, packet);
    }
  }

  return {
    session,
    view,
    targetRecovery,
    wallet,
    receipt: currentSubmission?.receipt,
    targetReceipt: Boolean(
      currentSubmission && progress && currentSubmission.packet.entityId === progress.targets.target.entityId,
    ),
    approvalHash: session?.crossJ ? journey.approvalHash : e2r.approvalHash,
    depositHash: session?.crossJ ? journey.depositHash : e2r.transactionHash,
    spendAction: currentSubmission || session?.crossJ ? null : e2r.action,
    spend: () => act(e2r.advance),
    error,
    notice,
    busy,
    initialAnchors: session && !anchors.ready ? anchors : null,
    advanceAnchor: () =>
      act(async () => {
        await anchors.action?.run();
      }),
    journey: session?.crossJ ? journey : null,
    advanceJourney: () => act(journey.advance),
    switchJourneyChain: (chainId: number) =>
      act(async () => {
        if (wallet) await switchChain(wallet, chainId);
      }),
    request: view && currentRequest(view, draft),
    connect: () =>
      act(async () => {
        setWallet(await connectMetaMask());
      }),
    signIn:
      wallet &&
      (() =>
        act(async () => {
          setSession(await login(wallet));
        })),
    refresh:
      session &&
      (() =>
        act(async () => {
          await refreshView(session);
        })),
    sign:
      session &&
      view &&
      wallet &&
      (!session.crossJ || (progress && !journey.statusError)) &&
      (!currentSubmission || currentSubmission.receipt) &&
      (() => act(() => sign(session, view, wallet))),
    retry:
      session &&
      currentSubmission &&
      (() =>
        act(async () => {
          await submit(session, currentSubmission.packet);
          setNotice('Original commit receipt returned.');
        })),
  };
}
