import {
  FinancialDataCorruptionError,
  rejectUndefinedValues,
  rejectUnexpectedKeys,
  validateArray,
  validateMapInstance,
  validateNumber,
  validateObject,
  validateString,
} from '../../../protocol/boundary/validation-primitives';

const CLAIM_KEYS = [
  'jurisdictionRef',
  'baseHeight',
  'scannedThroughHeight',
  'tipBlockHash',
  'eventHistoryRoot',
  'rangeHash',
  'blocks',
] as const;

const validateClaim = (
  value: unknown,
  context: string,
): Record<string, unknown> => {
  const claim = validateObject(value, context);
  rejectUndefinedValues(claim, context);
  for (const key of [
    'jurisdictionRef',
    'tipBlockHash',
    'eventHistoryRoot',
    'rangeHash',
  ] as const) {
    validateString(claim[key], `${context}.${key}`);
  }
  for (const key of ['baseHeight', 'scannedThroughHeight'] as const) {
    const height = validateNumber(claim[key], `${context}.${key}`);
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new FinancialDataCorruptionError(
        `${context}.${key} must be a non-negative safe integer`,
      );
    }
  }
  // Input cloning and hashing walk both lists of every block before the round
  // verifies the claim.
  validateArray(claim['blocks'], `${context}.blocks`).forEach((value, index) => {
    const item = `${context}.blocks[${index}]`;
    const block = validateObject(value, item);
    rejectUnexpectedKeys(
      block,
      ['blockNumber', 'blockHash', 'eventsHash', 'events', 'disputeFinalizationEvidence', 'disputeFinalizationEvidenceHash'],
      item,
    );
    rejectUndefinedValues(block, item);
    validateArray(block['events'], `${item}.events`);
    if (block['disputeFinalizationEvidence'] !== undefined) {
      validateArray(block['disputeFinalizationEvidence'], `${item}.disputeFinalizationEvidence`);
    }
  });
  return claim;
};

export const validateJPrefixAttestation = (
  value: unknown,
  context: string,
): void => {
  const attestation = validateClaim(value, context);
  rejectUnexpectedKeys(
    attestation,
    [
      ...CLAIM_KEYS,
      'version',
      'entityId',
      'targetEntityHeight',
      'parentFrameHash',
      'validatorId',
      'firstHash', 'successorHash', 'heartbeatHash', 'checkpointHash',
      'signature',
    ],
    context,
  );
  rejectUndefinedValues(attestation, context);
  if (attestation['version'] !== 1) {
    throw new FinancialDataCorruptionError(`${context}.version must be 1`);
  }
  for (const field of [
    'entityId',
    'parentFrameHash',
    'validatorId',
    'signature',
  ] as const) {
    validateString(attestation[field], `${context}.${field}`);
  }
  const targetHeight = validateNumber(
    attestation['targetEntityHeight'],
    `${context}.targetEntityHeight`,
  );
  if (!Number.isSafeInteger(targetHeight) || targetHeight <= 0) {
    throw new FinancialDataCorruptionError(
      `${context}.targetEntityHeight must be a positive safe integer`,
    );
  }
  for (const key of ['firstHash', 'successorHash', 'heartbeatHash', 'checkpointHash']) {
    if (attestation[key] !== undefined) validateString(attestation[key], `${context}.${key}`);
  }
};

export const validateJPrefixCertificate = (
  value: unknown,
  context: string,
): void => {
  const certificate = validateObject(value, context);
  rejectUnexpectedKeys(
    certificate,
    [
      'version',
      'entityId',
      'targetEntityHeight',
      'parentFrameHash',
      'jurisdictionRef',
      'baseHeight',
      'selected',
      'attestations',
    ],
    context,
  );
  rejectUndefinedValues(certificate, context);
  if (certificate['version'] !== 1) {
    throw new FinancialDataCorruptionError(`${context}.version must be 1`);
  }
  for (const field of ['entityId', 'parentFrameHash', 'jurisdictionRef'] as const) {
    validateString(certificate[field], `${context}.${field}`);
  }
  validateNumber(certificate['targetEntityHeight'], `${context}.targetEntityHeight`);
  validateNumber(certificate['baseHeight'], `${context}.baseHeight`);
  const selected = validateClaim(certificate['selected'], `${context}.selected`);
  rejectUnexpectedKeys(selected, [...CLAIM_KEYS], `${context}.selected`);
  const attestations = validateMapInstance(
    certificate['attestations'],
    `${context}.attestations`,
  );
  if (attestations.size === 0) {
    throw new FinancialDataCorruptionError(
      `${context}.attestations cannot be empty`,
    );
  }
  for (const [signerId, attestation] of attestations) {
    validateString(signerId, `${context}.attestations.signerId`);
    validateJPrefixAttestation(
      attestation,
      `${context}.attestations[${String(signerId)}]`,
    );
  }
};
