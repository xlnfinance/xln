import { encodeHankoEnvelope } from '../../../hanko/codec';
import type { HankoString } from '../../../types/hanko';

/** A well-formed envelope that no board signed: enough wherever a Hanko is decoded but not verified. */
export const hankoEnvelope = (byte: string): HankoString => encodeHankoEnvelope({
  placeholders: [`0x${byte.repeat(32)}`],
  packedSignatures: '0x',
  claims: [{
    entityId: `0x${byte.repeat(32)}`, entityIndexes: [0n], weights: [1n], threshold: 1n,
    boardChangeDelay: 0n, controlChangeDelay: 0n, dividendChangeDelay: 0n,
  }],
});
