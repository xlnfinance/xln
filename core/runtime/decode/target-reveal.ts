import { toEntityId, toSignerId } from '../../protocol/identity';
import {
  requireArray,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../protocol/boundary/boundary-primitives';

const MAX_HANKO_SIGNATURE_HEX_LENGTH = 524_290;

const word = (value: unknown, code: string): void => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requireString(value, code))) throw new Error(code);
};

const validateSubmitAttempt = (value: unknown, code: string): void => {
  const attempt = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    attempt,
    ['attemptId', 'attemptNumber', 'attemptedAt', 'eligibleAt'],
    [],
    `${code}_FIELDS`,
  );
  requireString(attempt['attemptId'], `${code}_ID`);
  requireBoundaryInteger(attempt['attemptNumber'], `${code}_NUMBER`, 1);
  requireBoundaryInteger(attempt['attemptedAt'], `${code}_AT`);
  requireBoundaryInteger(attempt['eligibleAt'], `${code}_ELIGIBLE_AT`);
};

/** Decode the current standalone beneficiary-authorized publication on restart. */
export const validateTargetRevealData = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['registration', 'revealHash', 'signerId'],
    ['hankoSignature', 'runtimeSubmitAttempt'], `${code}_FIELDS`);
  word(data['revealHash'], `${code}_HASH`);
  toSignerId(requireString(data['signerId'], `${code}_SIGNER`));
  if (data['hankoSignature'] !== undefined) {
    const hanko = requireString(data['hankoSignature'], `${code}_HANKO`);
    if (hanko.length > MAX_HANKO_SIGNATURE_HEX_LENGTH || !/^0x(?:[0-9a-fA-F]{2})+$/.test(hanko)) {
      throw new Error(`${code}_HANKO`);
    }
  }
  if (data['runtimeSubmitAttempt'] !== undefined) {
    validateSubmitAttempt(data['runtimeSubmitAttempt'], `${code}_ATTEMPT`);
  }
  const registration = requireBoundaryRecord(data['registration'], `${code}_REGISTRATION`);
  requireExactBoundaryKeys(registration,
    ['counterpartyEntity', 'targetRole', 'fullHash', 'partialRoot', 'witness'], [], `${code}_REGISTRATION_FIELDS`);
  toEntityId(requireString(registration['counterpartyEntity'], `${code}_COUNTERPARTY`));
  if (registration['targetRole'] !== true) throw new Error(`${code}_TARGET_ROLE`);
  word(registration['fullHash'], `${code}_FULL_HASH`);
  word(registration['partialRoot'], `${code}_PARTIAL_ROOT`);
  const witness = requireBoundaryRecord(registration['witness'], `${code}_WITNESS`);
  requireExactBoundaryKeys(witness, ['fillRatio', 'fullSecret', 'reveals'], [], `${code}_WITNESS_FIELDS`);
  const ratio = requireBoundaryInteger(witness['fillRatio'], `${code}_RATIO`, 1);
  if (ratio > 65535) throw new Error(`${code}_RATIO`);
  word(witness['fullSecret'], `${code}_SECRET`);
  const reveals = requireArray(witness['reveals'], `${code}_REVEALS`);
  if (reveals.length !== 4) throw new Error(`${code}_REVEALS_LENGTH`);
  for (let index = 0; index < reveals.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(reveals, index)) {
      throw new Error(`${code}_REVEAL`);
    }
    word(reveals[index], `${code}_REVEAL`);
  }
};
