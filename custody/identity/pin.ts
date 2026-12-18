/** The ledger row that names the entity; the orchestrator's claim writes it and the Custody service requires it. */
export const CUSTODY_ENTITY_PIN_KEY = 'custody_entity';

/** Three public ids. A stored value of any other shape may be a secret written there by mistake. */
export const PUBLIC_PIN = /^[^:\s]+:0x[0-9a-f]{64}:0x[0-9a-f]{40}$/;

export const custodyEntityPin = (jurisdictionId: string, entityId: string, ownerRuntimeId: string): string =>
  [jurisdictionId, entityId, ownerRuntimeId].join(':');
