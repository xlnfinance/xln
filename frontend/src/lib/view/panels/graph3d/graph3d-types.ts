import type * as THREE from 'three';
import type { XLNModule } from '@xln/core/node/api/public/runtime-module';

export type GraphXLNRuntime = Pick<XLNModule, 'deriveDelta' | 'getTokenInfo' | 'getEntityShortId'>;

export type GraphRendererMode = 'webgl' | 'webgpu';

/** A bank on the table. */
export type GraphEntityData = {
  id: string;
  position: THREE.Vector3;
  profile: GraphEntityProfile;
  /** A hub is a dark piece; a crowd is a pile of them. Left out: a white one. */
  look?: 'hub' | 'crowd';
  /** A central bank stands on a plinth. */
  isFed: boolean;
  /** Set when a step moves this bank's money, for the activity ring that nothing draws yet. */
  lastActivity?: number;
  activityRing?: THREE.Mesh | null;
  isPinned?: boolean;
  isDragging?: boolean;
};

export type GraphEntityProfile = {
  entityId: string;
  metadata?: {
    name?: string;
    isHub?: boolean;
    position?: { x: number; y: number; z: number } | undefined;
    provenance?: string[];
    desynchronized?: boolean;
  };
};

export type GraphTransactionLike = {
  type?: string;
  kind?: string;
  entityId?: string;
  from?: string;
  to?: string;
  tokenId?: number;
  amount?: string | bigint | number;
  targetEntityId?: string;
  data?: {
    amount?: bigint | number | string;
    tokenId?: number;
    targetEntityId?: string;
    fromEntityId?: string;
    toEntityId?: string;
    accountTx?: GraphTransactionLike;
    batch?: {
      reserveToReserve?: unknown[];
      reserveToCollateral?: unknown[];
      settlements?: Array<{ diffs?: Array<{ collateralDiff: bigint | number }> }>;
    };
  };
};

export type GraphPaymentJob = {
  id: string;
  from: string;
  to: string;
  tokenId: number;
  amount: string;
  tps: number;
  sentCount: number;
  startedAt: number;
  intervalId?: number;
};
