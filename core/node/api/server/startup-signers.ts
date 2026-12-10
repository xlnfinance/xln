/** Decode the private signer inventory delivered over the managed-child secret pipe. */

import {
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import type { RuntimeLocalSigner } from '../../../runtime/replica/bootstrap';

const MAX_STARTUP_SIGNERS = 256;
const MAX_STARTUP_SIGNERS_RAW_BYTES = 256 * 1024;
const MAX_STARTUP_SIGNER_SEED_BYTES = 4096;
const MAX_STARTUP_SIGNER_LABEL_BYTES = 256;
const hasOwn = Object.prototype.hasOwnProperty;

const hasControlChars = (value: string): boolean => /[\x00-\x1f\x7f]/.test(value);

const requireNonBlankString = (value: unknown, maxBytes: number, code: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(code);
  if (value.includes('\0') || Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new Error(code);
  }
  return value;
};

export const decodeStartupSigners = (raw: string | undefined): readonly RuntimeLocalSigner[] => {
  if (raw === undefined) return Object.freeze([]);
  if (typeof raw !== 'string') {
    throw new Error('STARTUP_SIGNERS_JSON_INVALID');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_STARTUP_SIGNERS_RAW_BYTES) {
    throw new Error('STARTUP_SIGNERS_PAYLOAD_TOO_LARGE');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('STARTUP_SIGNERS_JSON_INVALID');
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_STARTUP_SIGNERS) {
    throw new Error('STARTUP_SIGNERS_ARRAY_INVALID');
  }
  const labels = new Set<string>();
  const signers: RuntimeLocalSigner[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    if (!hasOwn.call(parsed, index)) {
      throw new Error(`STARTUP_SIGNER_INVALID:${index}`);
    }
    const record = requireBoundaryRecord(parsed[index], `STARTUP_SIGNER_INVALID:${index}`);
    requireExactBoundaryKeys(
      record,
      ['seed', 'label'],
      [],
      `STARTUP_SIGNER_FIELDS_INVALID:${index}`,
    );
    const seed = requireNonBlankString(
      hasOwn.call(record, 'seed') ? record['seed'] : undefined,
      MAX_STARTUP_SIGNER_SEED_BYTES,
      `STARTUP_SIGNER_SEED_INVALID:${index}`,
    );
    const rawLabel = requireNonBlankString(
      hasOwn.call(record, 'label') ? record['label'] : undefined,
      MAX_STARTUP_SIGNER_LABEL_BYTES,
      `STARTUP_SIGNER_LABEL_INVALID:${index}`,
    );
    if (hasControlChars(rawLabel)) {
      throw new Error(`STARTUP_SIGNER_LABEL_INVALID:${index}`);
    }
    const label = rawLabel.trim();
    if (labels.has(label)) throw new Error(`STARTUP_SIGNER_LABEL_DUPLICATE:${label}`);
    labels.add(label);
    signers.push(Object.freeze({ seed, label }));
  }
  return Object.freeze(signers);
};
