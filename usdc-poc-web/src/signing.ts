import { hosted, HostedError } from './hosted';
import type { DepositView, PendingJEvent, PreparedFrame, SigningRequest } from './hosted';
import { connectedChain, signLogin } from './metamask';
import type { Wallet } from './metamask';
import type { HostedSession } from './hosted';
import { readFrameDraft } from './journey/account';
import type { AccountBinding, ValidateBatch } from './journey/account';

export type FrameDraft = {
  entityId: string;
  event: PendingJEvent;
  frameHash: string;
  manifest: SigningRequest[];
  signatures: string[];
  counterpartyId?: string;
};

export type DepositRequest = {
  kind:
    | 'J-prefix'
    | 'J-event'
    | 'Entity frame'
    | 'Account frame'
    | 'Account dispute'
    | 'Entity profile'
    | 'withdrawal batch';
  proof: SigningRequest;
};

const frameProofKinds = {
  EntityFrameCertificate: 'Entity frame',
  AccountFrameCertificate: 'Account frame',
  AccountDisputeProof: 'Account dispute',
  EntityProfileCertificate: 'Entity profile',
  DepositoryBatch: 'withdrawal batch',
} as const;

export function sameEvent(left: PendingJEvent, right: PendingJEvent | null): boolean {
  return (
    right !== null &&
    left.signingRequest.digest === right.signingRequest.digest &&
    left.targetEntityHeight === right.targetEntityHeight &&
    left.parentFrameHash === right.parentFrameHash
  );
}

export function currentRequest(view: DepositView, draft: FrameDraft | null): DepositRequest | null {
  const event = view.pendingJEvent;
  if (event) {
    const proof =
      draft?.entityId === view.entityId && sameEvent(draft.event, event)
        ? draft.manifest[draft.signatures.length]
        : undefined;
    if (!proof) return { kind: 'J-event', proof: event.signingRequest };
    const kind = frameProofKinds[proof.typedData.primaryType as keyof typeof frameProofKinds];
    if (!kind) throw new Error('Unsupported signature in the certification manifest.');
    return { kind, proof };
  }
  const prefix = view.pending?.signingRequests[0];
  return prefix ? { kind: 'J-prefix', proof: prefix } : null;
}

export function assertCurrentRequest(previous: DepositView, next: DepositView, draft: FrameDraft | null): void {
  const oldRequest = currentRequest(previous, draft);
  const newRequest = currentRequest(next, draft);
  if (
    !oldRequest ||
    oldRequest.kind !== newRequest?.kind ||
    oldRequest.proof.digest !== newRequest.proof.digest ||
    next.certifiedThroughHeight < previous.certifiedThroughHeight ||
    next.scannedThroughHeight < previous.scannedThroughHeight ||
    (previous.pendingJEvent && !sameEvent(previous.pendingJEvent, next.pendingJEvent))
  ) {
    throw new HostedError(409, 'The signing request has changed.');
  }
}

export function assertDepositRequest(request: DepositRequest, view: DepositView, wallet: Wallet): void {
  const { primaryType, message } = request.proof.typedData;
  if (frameProofKinds[primaryType as keyof typeof frameProofKinds] === request.kind) return;
  if (
    (request.kind === 'J-prefix' &&
      primaryType === 'JPrefixAttestation' &&
      message.validatorId?.toLowerCase() === wallet.address) ||
    (request.kind === 'J-event' && primaryType === 'JEventRange' && message.proposer?.toLowerCase() === wallet.address)
  ) {
    const throughHeight = Number(message.scannedThroughHeight);
    if (
      Number(message.baseHeight) === view.certifiedThroughHeight &&
      throughHeight > view.certifiedThroughHeight &&
      throughHeight <= view.scannedThroughHeight
    )
      return;
  }
  throw new Error('The signing request does not match the deposit recovery operation.');
}

export async function beginFrame(
  view: DepositView,
  event: PendingJEvent,
  signature: string,
  account?: AccountBinding,
  validateBatch?: ValidateBatch,
): Promise<FrameDraft> {
  const {
    targetEntityHeight,
    parentFrameHash,
    signingRequest: { digest },
  } = event;
  const prepared = await hosted<PreparedFrame>('j-prefix/j-event/verify', {
    entityId: view.entityId,
    digest,
    signature,
    targetEntityHeight,
    parentFrameHash,
  });
  if (
    prepared.digest !== digest ||
    prepared.status !== 'awaitingFrameSignatures' ||
    prepared.frame.height !== targetEntityHeight ||
    prepared.manifest.length === 0
  ) {
    throw new Error('The hosted Runtime did not return a signable Entity frame for this round.');
  }
  if (account) {
    const draft = readFrameDraft(prepared, account, validateBatch);
    return {
      entityId: view.entityId,
      event,
      frameHash: prepared.frame.hash,
      manifest: draft.proofs,
      signatures: [],
      counterpartyId: account.hubEntityId,
    };
  }
  const manifest = prepared.manifest.map(({ type, hash, typedData }) => {
    if (
      type !== 'entityFrame' ||
      typedData?.primaryType !== 'EntityFrameCertificate' ||
      typedData.message.frameHash !== prepared.frame.hash ||
      Number(typedData.message.height) !== targetEntityHeight
    ) {
      throw new Error('The Entity manifest contains a proof outside deposit recovery.');
    }
    return { digest: hash, typedData };
  });
  return { entityId: view.entityId, event, frameHash: prepared.frame.hash, manifest, signatures: [] };
}

export async function login(wallet: Wallet): Promise<HostedSession> {
  const chainId = await connectedChain(wallet);
  const { nonce, message } = await hosted<{ nonce: string; message: string }>('challenge', { chainId });
  const lines = message.split('\n');
  if (
    lines[0] !== `${location.origin} wants you to sign in with your Ethereum account:` ||
    lines[1]?.toLowerCase() !== wallet.address ||
    !lines.includes(`URI: ${location.origin}/api/hosted-wallet/session`) ||
    !lines.includes(`Chain ID: ${chainId}`) ||
    !lines.includes(`Nonce: ${nonce}`)
  ) {
    throw new Error('The SIWE challenge does not match this site or MetaMask account.');
  }
  const signature = await signLogin(wallet, chainId, message);
  const session = await hosted<HostedSession>('login', { nonce, signature });
  if (session.walletAddress !== wallet.address || !lines.includes(`Request ID: ${session.runId}`)) {
    throw new Error('SIWE returned a different wallet or run.');
  }
  return session;
}
