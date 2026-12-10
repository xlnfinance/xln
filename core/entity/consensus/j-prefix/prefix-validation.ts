import {
  FinancialDataCorruptionError,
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
  for (const key of [
    'jurisdictionRef',
    'tipBlockHash',
    'eventHistoryRoot',
    'rangeHash',
  ] as const) {
    validateString(claim[key], `${context}.${key}`);
  }
  const baseHeight = validateNumber(claim['baseHeight'], `${context}.baseHeight`);
  if (!Number.isSafeInteger(baseHeight) || baseHeight < 0) {
    throw new FinancialDataCorruptionError(
      `${context}.baseHeight must be a non-negative safe integer`,
    );
  }
  const scannedThroughHeight = validateNumber(
    claim['scannedThroughHeight'],
    `${context}.scannedThroughHeight`,
  );
  if (!Number.isSafeInteger(scannedThroughHeight) || scannedThroughHeight < 0) {
    throw new FinancialDataCorruptionError(
      `${context}.scannedThroughHeight must be a non-negative safe integer`,
    );
  }
  if (scannedThroughHeight < baseHeight) {
    throw new FinancialDataCorruptionError(
      `${context}.scannedThroughHeight must be >= ${context}.baseHeight`,
    );
  }
  validateArray(claim['blocks'], `${context}.blocks`);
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
      'headers',
      'signature',
    ],
    context,
  );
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
  const headers = validateArray<unknown>(
    attestation['headers'],
    `${context}.headers`,
  );
  for (let index = 0; index < headers.length; index += 1) {
    const item = `${context}.headers[${index}]`;
    if (!(index in headers)) {
      throw new FinancialDataCorruptionError(`${item} must not be a sparse array hole`);
    }
    const header = validateObject(headers[index], item);
    rejectUnexpectedKeys(header, ['jHeight', 'jBlockHash'], item);
    const jHeight = validateNumber(header['jHeight'], `${item}.jHeight`);
    if (!Number.isSafeInteger(jHeight) || jHeight < 0) {
      throw new FinancialDataCorruptionError(
        `${item}.jHeight must be a non-negative safe integer`,
      );
    }
    validateString(header['jBlockHash'], `${item}.jBlockHash`);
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
  if (certificate['version'] !== 1) {
    throw new FinancialDataCorruptionError(`${context}.version must be 1`);
  }
  for (const field of ['entityId', 'parentFrameHash', 'jurisdictionRef'] as const) {
    validateString(certificate[field], `${context}.${field}`);
  }
  const targetHeight = validateNumber(
    certificate['targetEntityHeight'],
    `${context}.targetEntityHeight`,
  );
  if (!Number.isSafeInteger(targetHeight) || targetHeight <= 0) {
    throw new FinancialDataCorruptionError(
      `${context}.targetEntityHeight must be a positive safe integer`,
    );
  }
  const baseHeight = validateNumber(
    certificate['baseHeight'],
    `${context}.baseHeight`,
  );
  if (!Number.isSafeInteger(baseHeight) || baseHeight < 0) {
    throw new FinancialDataCorruptionError(
      `${context}.baseHeight must be a non-negative safe integer`,
    );
  }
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
