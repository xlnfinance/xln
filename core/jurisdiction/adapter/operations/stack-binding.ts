import {
  assertJStackAddressMatch,
  canonicalJStackAddress,
} from '../../../protocol/wire/tron-transaction';

export { assertJStackAddressMatch };

type DepositoryEntityRegistryReader = {
  entityRegistry(): Promise<string>;
  getAddress(): Promise<string>;
};

type EntityRegistryShareDepositoryReader = {
  shareDepository(): Promise<string>;
};

/**
 * Proves the configured watcher carrier is the authority contract selected by
 * Depository itself. Merely finding bytecode at both addresses is insufficient:
 * an attacker can point replica metadata at a second live EntityRegistry and
 * make validators observe a registration history Depository never authorizes.
 */
export const assertDepositoryEntityRegistryBinding = async (
  context: string,
  depository: DepositoryEntityRegistryReader,
  configuredEntityRegistry: unknown,
  entityRegistry?: EntityRegistryShareDepositoryReader,
): Promise<void> => {
  const configured = canonicalJStackAddress(
    `${context}:configured_entity_registry`,
    configuredEntityRegistry,
  );
  const [addressResult, linkedResult, reverseResult] = await Promise.all([
    depository.getAddress().then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    ),
    depository.entityRegistry().then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    ),
    entityRegistry
      ? entityRegistry.shareDepository().then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        )
      : Promise.resolve(null),
  ]);
  // Every binding read is settled before throwing so destroy() sees zero pending RPC reads.
  if (!addressResult.ok) throw addressResult.error;
  if (!linkedResult.ok) throw linkedResult.error;
  const depositoryAddress = canonicalJStackAddress(`${context}:depository`, addressResult.value);
  const linked = canonicalJStackAddress(`${context}:linked_entity_registry`, linkedResult.value);
  if (linked !== configured) {
    throw new Error(
      `J_STACK_ENTITY_REGISTRY_MISMATCH:${context}` +
      `:depository=${depositoryAddress}:configured=${configured}:linked=${linked}`,
    );
  }
  if (reverseResult) {
    if (!reverseResult.ok) throw reverseResult.error;
    const reverseLinked = canonicalJStackAddress(
      `${context}:linked_share_depository`,
      reverseResult.value,
    );
    if (reverseLinked !== depositoryAddress) {
      throw new Error(
        `J_STACK_SHARE_DEPOSITORY_MISMATCH:${context}` +
        `:entityRegistry=${configured}:expected=${depositoryAddress}:actual=${reverseLinked}`,
      );
    }
  }
};
