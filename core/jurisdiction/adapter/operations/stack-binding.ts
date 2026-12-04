import { ethers } from 'ethers';

type DepositoryEntityRegistryReader = {
  entityRegistry(): Promise<string>;
  getAddress(): Promise<string>;
};

type EntityRegistryShareDepositoryReader = {
  shareDepository(): Promise<string>;
};

export const canonicalJStackAddress = (label: string, value: unknown): string => {
  const raw = String(value ?? '').trim();
  if (!ethers.isAddress(raw) || raw === ethers.ZeroAddress) {
    throw new Error(`J_STACK_ADDRESS_INVALID:${label}:${raw || 'missing'}`);
  }
  return ethers.getAddress(raw);
};

export const assertJStackAddressMatch = (
  context: string,
  expected: unknown,
  actual: unknown,
): void => {
  const canonicalExpected = canonicalJStackAddress(`${context}:expected`, expected);
  const canonicalActual = canonicalJStackAddress(`${context}:actual`, actual);
  if (canonicalExpected !== canonicalActual) {
    throw new Error(
      `J_STACK_CONNECTED_ADDRESS_MISMATCH:${context}` +
      `:expected=${canonicalExpected}:actual=${canonicalActual}`,
    );
  }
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
  const [rawDepositoryAddress, rawLinked, reverseResult] = await Promise.all([
    depository.getAddress(),
    depository.entityRegistry(),
    entityRegistry
      ? entityRegistry.shareDepository().then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        )
      : Promise.resolve(null),
  ]);
  const depositoryAddress = canonicalJStackAddress(`${context}:depository`, rawDepositoryAddress);
  const linked = canonicalJStackAddress(`${context}:linked_entity_registry`, rawLinked);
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
