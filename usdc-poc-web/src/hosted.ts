import type { TypedDataDomain, TypedDataField } from 'ethers';
import { deserializeTaggedJson } from '../../core/protocol/serialization';

export type Binding = {
  entityId: string;
  chainId: number;
  depositoryAddress: string;
  entityProviderAddress: string;
  boardWeight: bigint;
};

export type HostedSession = {
  runId: string;
  runtimeId: string;
  walletAddress: string;
  entities: Binding[];
  crossJ?: boolean;
};

export type TypedData = {
  domain: TypedDataDomain;
  types: Record<string, TypedDataField[]>;
  primaryType: string;
  message: Record<string, string>;
};
export type SigningRequest = { digest: string; typedData: TypedData };

export type PendingJEvent = {
  targetEntityHeight: number;
  parentFrameHash: string;
  scannedThroughHeight: number;
  signingRequest: SigningRequest;
};

export type DepositView = Binding & {
  runId: string;
  runtimeId: string;
  scannedThroughHeight: number;
  certifiedThroughHeight: number;
  pending: { signingRequests: SigningRequest[] } | null;
  pendingJEvent: PendingJEvent | null;
  base?: SigningRequest | null;
};

export type PreparedFrame = {
  digest: string;
  status: 'awaitingFrameSignatures' | 'frameSigningUnavailable';
  frame: { hash: string; height: number };
  manifest: { hash: string; type: string; typedData: TypedData | null }[];
  encodedBatch?: string;
};

export type FrameSubmission = { entityId: string; digest: string; frameHash: string; signatures: string[] };
export type Receipt = {
  status: 'committed';
  digest: string;
  frameHash: string;
  entityHeight: number;
  runtimeHeight: number;
};

export class HostedError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function sessionRequired(reason: unknown) {
  return reason instanceof HostedError && reason.status === 401 && reason.code === 'HOSTED_WALLET_SESSION_REQUIRED';
}

export async function hosted<T>(route: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/hosted-wallet/${route}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: signal ?? null,
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const body = await response.text();
    const code: unknown = response.headers.get('content-type')?.includes('application/json')
      ? JSON.parse(body).error
      : undefined;
    if (typeof code === 'string') throw new HostedError(response.status, code, code);
    throw new HostedError(response.status, `Hosted Runtime HTTP ${response.status}`);
  }
  return deserializeTaggedJson(await response.text()) as T;
}

export function localBinding(session: HostedSession): Binding {
  const [binding] = session.entities;
  if (session.entities.length === 1 && binding) return binding;
  const source = session.entities.find(entity => entity.boardWeight === 1n);
  const target = session.entities.find(entity => entity.boardWeight === 2n);
  if (session.entities.length === 2 && source && target && source.chainId !== target.chainId) return source;
  throw new Error('Expected the source and target hosted Entities on distinct stacks.');
}

export function bindDepositView(session: HostedSession, binding: Binding, view: DepositView): DepositView {
  const { entityId, chainId, depositoryAddress, entityProviderAddress, boardWeight } = binding;
  if (
    view.runId !== session.runId ||
    view.runtimeId !== session.runtimeId ||
    view.entityId !== entityId ||
    view.chainId !== chainId ||
    view.depositoryAddress !== depositoryAddress ||
    view.entityProviderAddress !== entityProviderAddress
  ) {
    throw new Error('The hosted deposit belongs to a different run or Entity.');
  }
  return { ...view, boardWeight };
}

export async function readDeposit(session: HostedSession, signal?: AbortSignal, binding = localBinding(session)) {
  return bindDepositView(
    session,
    binding,
    await hosted<DepositView>('j-prefix/prepare', { entityId: binding.entityId }, signal),
  );
}

export function commitDeposit(packet: FrameSubmission): Promise<Receipt> {
  return hosted<Receipt>('j-prefix/j-event/commit', packet);
}
