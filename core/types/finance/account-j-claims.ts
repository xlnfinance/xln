/**
 * What one side saw at a jurisdiction height, keyed by that height in
 * `AccountState.pendingJClaims` until the other side claims the same.
 */
export type PendingAccountJClaim = Readonly<{
  claimedByLeft: boolean;
  jBlockHash: string;
  eventsHash: string;
}>;
