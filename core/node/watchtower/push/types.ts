/**
 * xln push-wake module types.
 *
 * Push-wake data contract. Registration message builders are shared by the
 * wallet client and watchtower server; storage/sending/watch loops stay
 * server-only and outside the RJEA consensus path.
 *
 * It holds NO keys and NO spend authority. It stores only a registry mapping an
 * entity to opaque device push tokens plus a pluggable notification transport.
 * On-chain disputes are already public, so the only new metadata the tower
 * learns is the entity -> device-token linkage.
 */

export type PushPlatformV1 = 'ios' | 'android' | 'web' | 'desktop';

export type PushRegistrationRequestV1 = {
  type: 'push_registration';
  version: 1;
  runtimeId: string;
  entityId: string;
  token: string;
  platform: PushPlatformV1;
  chainId: number;
  depositoryAddress: string;
  rpcUrl: string;
  signedAt: number;
  ownerSignature: string;
};

export type PushUnregisterRequestV1 = {
  type: 'push_unregister';
  version: 1;
  runtimeId: string;
  token?: string;
  tokenHash?: string;
  signedAt: number;
  ownerSignature: string;
};

export type StoredPushRegistration = {
  runtimeId: string;
  entityId: string;
  tokenHash: string;
  token: string;
  platform: PushPlatformV1;
  chainId: number;
  depositoryAddress: string;
  rpcUrl: string;
  signedAt: number;
  updatedAt: number;
};

export type DisputeWakeEvent = {
  kind?: 'dispute_started' | 'board_activated';
  chainId: number;
  depositoryAddress: string;
  entityRegistryAddress?: string;
  sender: string; // dispute starter entityId (or rotated entityId for board_activated)
  counterentity: string; // victim entityId (or '*' for board_activated)
  nonce: number; // dispute nonce (or boardEpoch for board_activated)
  blockNumber: number;
  txHash?: string;
};

/** A wake whose delivery failed; retried by later sweeps up to a bound. */
export type PendingDisputeWake = {
  dedupKey: string;
  tokenHash: string;
  event: DisputeWakeEvent;
  attempts: number;
  firstFailedAt: number;
};

export type DisputeWakeTarget = {
  registration: StoredPushRegistration;
  event: DisputeWakeEvent;
};

export type PushNotificationV1 = {
  token: string;
  platform: PushPlatformV1;
  title: string;
  body: string;
  data: Record<string, string>;
  collapseKey: string;
};

export type PushSendResult = {
  ok: boolean;
  error?: string;
};

export interface PushSender {
  readonly kind: string;
  send(notification: PushNotificationV1): Promise<PushSendResult>;
}
