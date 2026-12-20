import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { exactKeys, record } from '../../../core/support/boundary-guards';
import { BLOCK_PERIOD_SECONDS } from '../network';
import { requireFact } from '../sync/catch-up-proof';

const DOMAIN_FIELDS = ['chainId', 'genesisHash', 'governance', 'registry'];
const DELAY_SECONDS = 48 * 60 * 60;
const HASH = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;

export function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function integer(value: unknown, minimum = 1) {
  requireFact(typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum, 'RELEASE_INTEGER');
  return value;
}

function hex(value: unknown, pattern: RegExp) {
  requireFact(typeof value === 'string' && pattern.test(value), 'RELEASE_HEX');
  return value;
}

function base64(value: unknown) {
  requireFact(typeof value === 'string' && value.length > 0, 'RELEASE_BASE64');
  const bytes = Buffer.from(value, 'base64');
  requireFact(bytes.toString('base64') === value, 'RELEASE_BASE64');
  return bytes;
}

function domain(input: Record<string, unknown>) {
  const chainId = integer(input['chainId']);
  const genesisHash = hex(input['genesisHash'], HASH);
  const governance = hex(input['governance'], ADDRESS);
  const registry = hex(input['registry'], ADDRESS);
  requireFact(governance !== registry, 'RELEASE_GOVERNANCE');
  return { chainId, genesisHash, governance, registry };
}

export function loopbackPort(raw: unknown) {
  const port = integer(raw);
  requireFact(port <= 65535, 'RELEASE_PORT');
  return port;
}

// Local pins must come from the installed verifier's trust store, never the release directory.
export function readPolicy(raw: unknown) {
  const input = record(raw, 'RELEASE_POLICY');
  exactKeys(input, [...DOMAIN_FIELDS, 'rpcPort', 'installedSequence', 'mode', 'keys', 'threshold'], 'RELEASE_POLICY');
  const rpcPort = loopbackPort(input['rpcPort']);
  const installedSequence = integer(input['installedSequence'], 0);
  const mode = input['mode'];
  requireFact(mode === 'auto' || mode === 'hold' || mode === 'ignore', 'RELEASE_MODE');
  const threshold = integer(input['threshold'], 2);
  const keys = input['keys'];
  requireFact(Array.isArray(keys) && threshold <= keys.length && keys.length <= 16, 'RELEASE_THRESHOLD');
  const pins = new Map<string, KeyObject>();
  for (const encoded of keys) {
    const spki = base64(encoded);
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    requireFact(
      key.asymmetricKeyType === 'ml-dsa-65' && key.export({ format: 'der', type: 'spki' }).equals(spki),
      'RELEASE_KEY',
    );
    const id = sha256(spki);
    requireFact(!pins.has(id), 'RELEASE_DUPLICATE_PIN');
    pins.set(id, key);
  }
  return { ...domain(input), rpcPort, installedSequence, mode, threshold, pins };
}

export type Policy = ReturnType<typeof readPolicy>;

/**
 * Trusted input from a local finality reader. It must authenticate the canonical
 * head and read governance.registry() and governance.release() at that same hash,
 * including the current cancellation flag. An announcement is never this input.
 */
export function readPublication(policy: Policy, raw: unknown, nowSeconds: number) {
  const input = record(raw, 'RELEASE_STATE');
  exactKeys(
    input,
    [
      ...DOMAIN_FIELDS,
      'headHeight',
      'headHash',
      'headTime',
      'sequence',
      'manifestSha256',
      'publishedHeight',
      'publishedAt',
      'cancelled',
    ],
    'RELEASE_STATE',
  );
  const network = domain(input);
  requireFact(
    network.chainId === policy.chainId &&
      network.genesisHash === policy.genesisHash &&
      network.governance === policy.governance &&
      network.registry === policy.registry,
    'RELEASE_DOMAIN',
  );
  const headHash = hex(input['headHash'], HASH);
  const headHeight = integer(input['headHeight']);
  const headTime = integer(input['headTime']);
  const age = integer(nowSeconds) - headTime;
  requireFact(age >= 0 && age <= 2 * BLOCK_PERIOD_SECONDS, 'RELEASE_HEAD_TIME');
  const publishedHeight = integer(input['publishedHeight']);
  const publishedAt = integer(input['publishedAt']);
  const elapsed = headTime - publishedAt;
  const blocks = headHeight - publishedHeight;
  requireFact(
    blocks >= 0 && elapsed >= blocks * BLOCK_PERIOD_SECONDS && (blocks > 0 || elapsed === 0),
    'RELEASE_INCLUSION',
  );
  requireFact(input['cancelled'] === false, 'RELEASE_CANCELLED');
  const sequence = integer(input['sequence']);
  requireFact(sequence > policy.installedSequence, 'RELEASE_ROLLBACK');
  const manifestSha256 = hex(input['manifestSha256'], HASH);
  return {
    sequence,
    manifestSha256,
    headHash,
    headHeight,
    headTime,
    publishedAt,
    publishedHeight,
    ready: elapsed >= DELAY_SECONDS,
  };
}

// All fields have a single ASCII representation. Include a final LF in the signed bytes.
export function signingInput(policy: Policy, sequence: number, manifestSha256: string) {
  requireFact(integer(sequence) > policy.installedSequence, 'RELEASE_ROLLBACK');
  return Buffer.from(
    [
      'XLNC release ML-DSA-65',
      policy.chainId,
      policy.genesisHash,
      policy.governance,
      policy.registry,
      sequence,
      hex(manifestSha256, HASH),
      '',
    ].join('\n'),
    'ascii',
  );
}

export function checkSignatures(policy: Policy, input: Buffer, raw: unknown) {
  const signatures = Object.entries(record(raw, 'RELEASE_SIGNATURES'));
  requireFact(signatures.length >= policy.threshold && signatures.length <= policy.pins.size, 'RELEASE_QUORUM');
  for (const [id, value] of signatures) {
    const key = policy.pins.get(id);
    requireFact(key, 'RELEASE_SIGNER');
    requireFact(verify(null, input, key, base64(value)), 'RELEASE_SIGNATURE');
  }
}
