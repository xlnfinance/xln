import { concat, keccak256, TypedDataEncoder } from 'ethers';
import { xlnDepositoryTypedDataDomain } from '../../../hanko/onchain-domain';
import type { AccountInput, AccountStateDomain } from '../../../types/account';

const certificateEncoder = TypedDataEncoder.from({
  AccountFrameCertificate: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'counterpartyEntityId', type: 'bytes32' },
    { name: 'height', type: 'uint256' },
    { name: 'frameHash', type: 'bytes32' },
  ],
});

const accountFrameCertificateMessage = (entityId: string, counterpartyEntityId: string, height: number, frameHash: string) =>
  ({ entityId, counterpartyEntityId, height, frameHash });

export const getAccountFrameCertificateTypedData = (
  domain: AccountStateDomain,
  entityId: string,
  counterpartyEntityId: string,
  height: number,
  frameHash: string,
) => ({
  domain: xlnDepositoryTypedDataDomain(domain),
  types: certificateEncoder.types,
  message: accountFrameCertificateMessage(entityId, counterpartyEntityId, height, frameHash),
});

/** Callers supply the validated stack and the signing side of the exact frame. */
export const hashAccountFrameCertificate = (
  domain: AccountStateDomain,
  entityId: string,
  counterpartyEntityId: string,
  height: number,
  frameHash: string,
): string => keccak256(concat([
  '0x1901',
  TypedDataEncoder.hashDomain(xlnDepositoryTypedDataDomain(domain)),
  certificateEncoder.hash(accountFrameCertificateMessage(entityId, counterpartyEntityId, height, frameHash)),
]));

export const hashAccountInputFrameCertificate = (
  input: Pick<AccountInput, 'domain' | 'fromEntityId' | 'toEntityId'>,
  height: number,
  frameHash: string,
): string => hashAccountFrameCertificate(input.domain, input.fromEntityId, input.toEntityId, height, frameHash);
