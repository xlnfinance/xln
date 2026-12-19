import { useEffect, useState } from 'react';
import { hosted, HostedError, localBinding } from './hosted';
import type { Binding, FrameSubmission, HostedSession, PreparedFrame, Receipt, SigningRequest } from './hosted';
import { signTyped } from './metamask';
import type { Wallet } from './metamask';

type PendingAnchor = {
  status: 'awaitingAnchorSignature';
  targetEntityHeight: number;
  parentFrameHash: string;
  anchorHeight: number;
  signingRequest: SigningRequest;
};
export type AnchorStatus = PendingAnchor | { status: 'anchored' | 'waitingForProof' };
type BoundAnchor = { role: 'source' | 'target'; binding: Binding; status: AnchorStatus };
type AnchorDraft = {
  session: HostedSession;
  proofs: SigningRequest[];
  submission: FrameSubmission;
  height: number;
};

const readAnchor = (binding: Binding, signal?: AbortSignal) =>
  hosted<AnchorStatus>('j-anchor/prepare', { entityId: binding.entityId }, signal);

async function readAnchors(session: HostedSession, signal?: AbortSignal): Promise<BoundAnchor[]> {
  const source = localBinding(session);
  const target = session.crossJ ? session.entities.find(binding => binding.entityId !== source.entityId) : undefined;
  const read = async (role: BoundAnchor['role'], binding: Binding) => ({
    role,
    binding,
    status: await readAnchor(binding, signal),
  });
  return Promise.all([read('source', source), ...(target ? [read('target', target)] : [])]);
}

const hash = /^0x[0-9a-f]{64}$/i;

async function signAnchor(session: HostedSession, wallet: Wallet, binding: Binding, pending: PendingAnchor) {
  const { signingRequest, targetEntityHeight, parentFrameHash, anchorHeight } = pending;
  const { primaryType, message } = signingRequest.typedData;
  const baseHeight = Number(message['baseHeight']);
  if (
    primaryType !== 'JHistoryAnchorClaim' ||
    message['proposerSignerId'] !== wallet.address ||
    !hash.test(message['claimDigest'] ?? '') ||
    !Number.isSafeInteger(baseHeight) ||
    baseHeight < 0 ||
    !Number.isSafeInteger(anchorHeight) ||
    anchorHeight <= baseHeight ||
    Number(message['anchorHeight']) !== anchorHeight ||
    !Number.isSafeInteger(targetEntityHeight) ||
    targetEntityHeight < 1 ||
    (parentFrameHash !== 'genesis' && !hash.test(parentFrameHash))
  )
    throw new Error('The signing request does not match the initial J anchor.');
  const { digest } = signingRequest;
  const signature = await signTyped(wallet, binding, signingRequest);
  const prepared = await hosted<PreparedFrame>('j-anchor/verify', {
    entityId: binding.entityId,
    digest,
    signature,
    targetEntityHeight,
    parentFrameHash,
  });
  return readAnchorFrame(session, binding, pending, prepared);
}

function readAnchorFrame(
  session: HostedSession,
  binding: Binding,
  pending: PendingAnchor,
  prepared: PreparedFrame,
): AnchorDraft {
  const { digest, frame, manifest, status } = prepared;
  const [proof, profile] = manifest;
  const typedData = proof?.typedData;
  if (
    digest !== pending.signingRequest.digest ||
    status !== 'awaitingFrameSignatures' ||
    frame.height !== pending.targetEntityHeight ||
    !hash.test(frame.hash) ||
    manifest.length > 2 ||
    proof?.type !== 'entityFrame' ||
    typedData?.primaryType !== 'EntityFrameCertificate' ||
    typedData.message['entityId'] !== binding.entityId ||
    typedData.message['frameHash'] !== frame.hash ||
    Number(typedData.message['height']) !== frame.height
  )
    throw new Error('The Runtime did not return the signable initial anchor frame.');
  const proofs = [{ digest: proof.hash, typedData }];
  if (profile) {
    const certificate = profile.typedData;
    if (
      profile.type !== 'profile' ||
      certificate?.primaryType !== 'EntityProfileCertificate' ||
      certificate.message['entityId'] !== binding.entityId ||
      !hash.test(certificate.message['descriptorHash'] ?? '')
    )
      throw new Error('The Runtime returned a profile certificate outside the anchored Entity.');
    proofs.push({ digest: profile.hash, typedData: certificate });
  } else if (frame.height === 1) {
    throw new Error('The initial Entity frame is missing its profile certificate.');
  }
  return {
    session,
    height: frame.height,
    proofs,
    submission: { entityId: binding.entityId, digest, frameHash: frame.hash, signatures: [] },
  };
}

async function commitAnchor(draft: AnchorDraft) {
  const { submission } = draft;
  const receipt = await hosted<Receipt>('j-anchor/commit', submission);
  if (
    receipt.status !== 'committed' ||
    receipt.digest !== submission.digest ||
    receipt.frameHash !== submission.frameHash ||
    receipt.entityHeight !== draft.height
  )
    throw new Error('The Runtime returned a receipt for a different anchor frame.');
}

export function useInitialAnchors(session: HostedSession | null, wallet: Wallet | null, busy: boolean) {
  const [state, setState] = useState<{ session: HostedSession; anchors: BoundAnchor[] } | null>(null);
  const [failure, setFailure] = useState<{ session: HostedSession; error: Error } | null>(null);
  const [draft, setDraft] = useState<AnchorDraft | null>(null);
  const anchors = state?.session === session ? state?.anchors : undefined;
  const next = anchors?.find(anchor => anchor.status.status !== 'anchored');
  const ready = Boolean(anchors && !next);
  const error = failure?.session === session ? failure?.error : undefined;

  function apply(active: HostedSession, updated: BoundAnchor[]) {
    setState({ session: active, anchors: updated });
    setFailure(null);
  }

  useEffect(() => {
    if (!session || ready || busy) return;
    const active = session;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const updated = await readAnchors(active, controller.signal);
        if (!controller.signal.aborted) apply(active, updated);
      } catch (reason) {
        if (!controller.signal.aborted)
          setFailure({ session: active, error: reason instanceof Error ? reason : new Error(String(reason)) });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 1200);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [session, ready, busy]);

  async function refresh(active: HostedSession) {
    apply(active, await readAnchors(active));
  }

  function getAction() {
    if (!session || !wallet || wallet.address !== session.walletAddress || error || !next) return null;
    const { role, binding, status } = next;
    if (status.status !== 'awaitingAnchorSignature') return null;
    const current =
      draft?.session === session && draft.submission.digest === status.signingRequest.digest ? draft : null;
    const retry = current && current.submission.signatures.length === current.proofs.length;
    const nextProof = current?.proofs[current.submission.signatures.length];
    const certificate =
      nextProof?.typedData.primaryType === 'EntityProfileCertificate' ? ' Entity profile' : ' Entity frame';
    return {
      label: retry ? `Retry ${role} J-anchor commit` : `Sign ${role} J-anchor${nextProof ? certificate : ''}`,
      run: async () => {
        try {
          if (current && retry) {
            await commitAnchor(current);
            setDraft(null);
          } else await collectAnchorSignature(session, wallet, binding, status, current);
          await refresh(session);
        } catch (reason) {
          if (reason instanceof HostedError && reason.status === 409) setDraft(null);
          throw reason;
        }
      },
    };
  }

  async function collectAnchorSignature(
    active: HostedSession,
    signer: Wallet,
    binding: Binding,
    shown: PendingAnchor,
    current: AnchorDraft | null,
  ) {
    const fresh = await readAnchor(binding);
    if (
      fresh.status !== 'awaitingAnchorSignature' ||
      fresh.signingRequest.digest !== shown.signingRequest.digest ||
      fresh.targetEntityHeight !== shown.targetEntityHeight ||
      fresh.parentFrameHash !== shown.parentFrameHash ||
      fresh.anchorHeight !== shown.anchorHeight
    )
      throw new HostedError(409, 'The initial J-anchor signing request has changed.');
    if (!current) {
      setDraft(await signAnchor(active, signer, binding, fresh));
      return;
    }
    const { signatures } = current.submission;
    const proof = current.proofs[signatures.length];
    if (!proof) throw new Error('The initial anchor signatures are already collected.');
    const signature = await signTyped(signer, binding, proof);
    const signed = { ...current, submission: { ...current.submission, signatures: [...signatures, signature] } };
    setDraft(signed);
    if (signed.submission.signatures.length < signed.proofs.length) return;
    await commitAnchor(signed);
    setDraft(null);
  }

  return { ready, next, error, action: getAction(), refresh };
}
