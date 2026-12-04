import { JsonRpcProvider, id, keccak256, toUtf8Bytes } from 'ethers';

const GOVERNANCE_DOMAINS = {
  BOARD_PROPOSAL_DOMAIN: 'XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1',
  BOARD_PROPOSAL_CANCEL_DOMAIN: 'XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1',
} as const;

export type EntityRegistryGovernanceDomains = Readonly<Record<keyof typeof GOVERNANCE_DOMAINS, string>>;

export const expectedEntityRegistryGovernanceDomains = (): EntityRegistryGovernanceDomains =>
  Object.fromEntries(Object.entries(GOVERNANCE_DOMAINS).map(([name, domain]) => [
    name,
    keccak256(toUtf8Bytes(domain)).toLowerCase(),
  ])) as EntityRegistryGovernanceDomains;

export const assertEntityRegistryGovernanceDomains = (
  actual: EntityRegistryGovernanceDomains,
): void => {
  const expected = expectedEntityRegistryGovernanceDomains();
  for (const name of Object.keys(GOVERNANCE_DOMAINS) as Array<keyof typeof GOVERNANCE_DOMAINS>) {
    const received = String(actual[name] || '').toLowerCase();
    if (received !== expected[name]) {
      throw new Error(`ENTITY_REGISTRY_GOVERNANCE_DOMAIN_MISMATCH:${name}:${expected[name]}:${received}`);
    }
  }
};

export const readEntityRegistryGovernanceDomains = async (
  rpcUrl: string,
  entityRegistry: string,
): Promise<EntityRegistryGovernanceDomains> => {
  const provider = new JsonRpcProvider(rpcUrl);
  const read = async (name: keyof typeof GOVERNANCE_DOMAINS): Promise<string> =>
    provider.call({ to: entityRegistry, data: id(`${name}()`).slice(0, 10) });
  return {
    BOARD_PROPOSAL_DOMAIN: await read('BOARD_PROPOSAL_DOMAIN'),
    BOARD_PROPOSAL_CANCEL_DOMAIN: await read('BOARD_PROPOSAL_CANCEL_DOMAIN'),
  };
};

export const verifyEntityRegistryGovernanceDomains = async (
  rpcUrl: string,
  entityRegistry: string,
): Promise<void> => {
  assertEntityRegistryGovernanceDomains(
    await readEntityRegistryGovernanceDomains(rpcUrl, entityRegistry),
  );
};
