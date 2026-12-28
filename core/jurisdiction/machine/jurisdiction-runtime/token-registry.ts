import { ethers } from 'ethers';

import type { JReplica } from '../../../types/jurisdiction-runtime';

type JurisdictionTokenEntry = NonNullable<JReplica['tokenRegistry']>[number];

const ZERO_ADDRESS = ethers.ZeroAddress.toLowerCase();

const normalizeTokenAddress = (value: unknown, label: string): string => {
  let normalized: string;
  try {
    normalized = ethers.getAddress(String(value ?? '')).toLowerCase();
  } catch {
    throw new Error(`IMPORT_J_${label}_ADDRESS_INVALID:${String(value ?? '')}`);
  }
  if (normalized === ZERO_ADDRESS) throw new Error(`IMPORT_J_${label}_ADDRESS_ZERO`);
  return normalized;
};

/** Validate, canonicalize, and sort a jurisdiction Depository token registry by tokenId. */
export const normalizeJurisdictionTokenRegistry = (
  tokens: readonly JurisdictionTokenEntry[],
): JurisdictionTokenEntry[] => {
  const tokenIds = new Set<number>();
  const tokenReferences = new Set<string>();
  const normalized = tokens.map((token, index) => {
    const prefix = `IMPORT_J_RESULT_TOKEN_${index}`;
    if (!Number.isSafeInteger(token.tokenId) || token.tokenId < 1 || tokenIds.has(token.tokenId)) {
      throw new Error(`${prefix}_ID_INVALID:${String(token.tokenId)}`);
    }
    if (![0, 1, 2].includes(token.tokenType)) throw new Error(`${prefix}_TYPE_INVALID:${String(token.tokenType)}`);
    if (!Number.isSafeInteger(token.decimals) || token.decimals < 0 || token.decimals > 255) {
      throw new Error(`${prefix}_DECIMALS_INVALID:${String(token.decimals)}`);
    }
    const address = normalizeTokenAddress(token.address, `${prefix}_ADDRESS`);
    if (typeof token.symbol !== 'string' || typeof token.name !== 'string' || token.externalTokenId < 0n) {
      throw new Error(`${prefix}_METADATA_INVALID`);
    }
    tokenIds.add(token.tokenId);
    // Depository._packTokenReference identifies a listed asset by type, contract and external id.
    // CONTROL and DIVIDEND legitimately share their EP address; only the exact triple is a duplicate.
    const reference = `${token.tokenType}:${address}:${token.externalTokenId}`;
    if (tokenReferences.has(reference)) throw new Error(`${prefix}_REFERENCE_DUPLICATE:${reference}`);
    tokenReferences.add(reference);
    return { ...token, address };
  });
  return normalized.sort((left, right) => left.tokenId - right.tokenId);
};

/** Deterministically merge newly observed Depository tokens into a JReplica registry. */
export const mergeJurisdictionTokenRegistry = (
  existing: readonly JurisdictionTokenEntry[],
  added: readonly JurisdictionTokenEntry[],
): JurisdictionTokenEntry[] => {
  const base = normalizeJurisdictionTokenRegistry(existing);
  const incoming = normalizeJurisdictionTokenRegistry(added);
  const byId = new Map(base.map(token => [token.tokenId, token]));
  for (const token of incoming) {
    const current = byId.get(token.tokenId);
    if (current) {
      // Compare structural asset identity (tokenId, tokenType, address, externalTokenId, decimals);
      // preserve committed symbol/name so issuer metadata renames never halt historical rescans.
      if (
        current.tokenId !== token.tokenId
        || current.tokenType !== token.tokenType
        || current.address !== token.address
        || current.externalTokenId !== token.externalTokenId
        || current.decimals !== token.decimals
      ) {
        throw new Error(`J_TOKEN_REGISTRY_CONFLICT:${token.tokenId}`);
      }
      continue;
    }
    byId.set(token.tokenId, token);
  }
  return normalizeJurisdictionTokenRegistry([...byId.values()]);
};
