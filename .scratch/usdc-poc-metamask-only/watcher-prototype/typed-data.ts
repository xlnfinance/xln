import { strict as assert } from 'node:assert';
import { TypedDataEncoder, ZeroHash, type JsonRpcProvider } from 'ethers';
import { verifyAccountSignature } from '../../../core/account/crypto';
import type { prepareHostedJPrefix } from '../../../core/api/server/hosted-wallet/j-prefix/prepare';
import { readHostedWalletSignature } from '../../../core/api/server/hosted-wallet/command';
import { buildJEventRangeDigest } from '../../../core/jurisdiction/machine/history-consensus';
import { hashJPrefixAttestation } from '../../../core/jurisdiction/machine/history/j-prefix-consensus';
import { prepareMetaMask } from '../approve-prototype/metamask';
import { connect, serve, sign } from '../batch-prototype/browser';
import { makeVector } from '../signature-prototype/vectors';

type Pending = NonNullable<ReturnType<typeof prepareHostedJPrefix>['pending']>;
type Vector = ReturnType<typeof makeVector>;
type WalletFixture = { extension: string; profile: string; phrase: string; address: string };
export type FrameSigningRequest = { hash: string; typedData: Pending['signingRequests'][number]['typedData'] };

const schemas = [
  'JPrefixAttestation(bytes32 entityId,address validatorId,uint256 targetEntityHeight,uint256 baseHeight,uint256 scannedThroughHeight,bytes32 attestationHash)',
  'JEventRange(bytes32 entityId,address proposer,uint256 baseHeight,uint256 scannedThroughHeight,bytes32 rangeDigest)',
];

function walletVector(request: Pending['signingRequests'][number], label: string, schema: string) {
  const { primaryType, domain, types, message } = request.typedData;
  const fields = types[primaryType];
  assert(domain.name && domain.version && domain.verifyingContract && fields);
  const vector = makeVector(primaryType, label, primaryType, {
    name: domain.name, version: domain.version, chainId: Number(domain.chainId), verifyingContract: domain.verifyingContract,
  }, fields, message);
  assert.equal(TypedDataEncoder.from(vector.types).encodeType(primaryType), schema);
  assert.deepEqual(vector.payload, request.typedData);
  assert.equal(vector.digest, request.digest);
  return vector;
}

function checkSignature(
  vector: Vector, other: Vector, signature: string, address: string,
  fields: Record<string, Record<string, string | number>>,
) {
  const env = { runtimeSeed: null, quietRuntimeLogs: true };
  const normalized = readHostedWalletSignature(signature, 'UNEXPECTED_METAMASK_SIGNATURE');
  const valid = (digest: string) => verifyAccountSignature(env, address, digest, normalized);
  const { domain, types, message } = vector;
  const changes = {
    chain: TypedDataEncoder.hash({ ...domain, chainId: domain.chainId + 1 }, types, message),
    depository: TypedDataEncoder.hash({ ...domain, verifyingContract: '0x' + '99'.repeat(20) }, types, message),
    otherPurpose: other.digest,
    entity: TypedDataEncoder.hash(domain, types, { ...message, entityId: ZeroHash }),
    range: TypedDataEncoder.hash(domain, types, { ...message, scannedThroughHeight: Number(message.scannedThroughHeight) + 1 }),
    ...Object.fromEntries(Object.entries(fields).map(([field, patch]) => [
      field, TypedDataEncoder.hash(domain, types, { ...message, ...patch }),
    ])),
  };
  assert(valid(vector.digest), vector.id);
  for (const [field, digest] of Object.entries(changes)) assert(!valid(digest), `${vector.id} accepted changed ${field}`);
  return { type: vector.id, digest: vector.digest, signature, rejectedChanges: Object.keys(changes) };
}

function verifyPreparedVectors(pending: Pending, address: string, depositoryAddress: string) {
  const [prefixRequest, rangeRequest] = pending.signingRequests;
  assert(prefixRequest && rangeRequest && pending.signingRequests.length === 2);
  const prefix = walletVector(prefixRequest, 'Sign J-prefix attestation', schemas[0]!);
  const range = walletVector(rangeRequest, 'Sign J-event range', schemas[1]!);
  const { attestation } = pending;
  const rangeInput = { ...attestation, signerId: address.toLowerCase() };
  for (const vector of [prefix, range]) {
    assert.deepEqual(vector.domain, { name: 'XLN', version: '1', chainId: 31337, verifyingContract: depositoryAddress.toLowerCase() });
    assert.equal(vector.message.entityId, attestation.entityId);
    assert.equal(vector.message.baseHeight, String(attestation.baseHeight));
    assert.equal(vector.message.scannedThroughHeight, String(attestation.scannedThroughHeight));
  }
  assert.equal(prefix.message.validatorId, rangeInput.signerId);
  assert.equal(range.message.proposer, rangeInput.signerId);
  assert.equal(prefix.message.attestationHash, pending.attestationHash);
  assert.equal(range.message.rangeDigest, buildJEventRangeDigest(rangeInput));
  assert.equal(prefix.message.targetEntityHeight, String(attestation.targetEntityHeight));
  return { prefix, range, rangeInput };
}

export async function signRestoredJPrefix(
  fixture: WalletFixture, provider: JsonRpcProvider, pending: Pending, depositoryAddress: string,
) {
  const { prefix, range, rangeInput } = verifyPreparedVectors(pending, fixture.address, depositoryAddress);
  const { attestation } = pending;
  const { server, published } = serve(provider, fixture.address, [prefix, range]);
  try {
    const wallet = await prepareMetaMask(fixture.extension, fixture.profile, fixture.phrase);
    try {
      const page = await connect(wallet);
      const prefixProof = checkSignature(prefix, range, await sign(wallet, page, prefix, fixture.address), fixture.address, {
        validator: { validatorId: '0x' + '99'.repeat(20) },
        round: { targetEntityHeight: attestation.targetEntityHeight + 1 },
        parent: { attestationHash: hashJPrefixAttestation({ ...attestation, parentFrameHash: ZeroHash }) },
      });
      const rangeProof = checkSignature(range, prefix, await sign(wallet, page, range, fixture.address), fixture.address, {
        proposer: { proposer: '0x' + '99'.repeat(20) },
        blockHash: { rangeDigest: buildJEventRangeDigest({ ...rangeInput, tipBlockHash: ZeroHash }) },
      });
      assert.deepEqual(published, []);
      return { metaMaskVersion: wallet.version, signatures: [prefixProof, rangeProof], publishedTransactions: published.length };
    } finally {
      await wallet.context.close();
    }
  } finally {
    server.stop(true);
  }
}

export async function signRestoredEntityFrame(
  fixture: WalletFixture, provider: JsonRpcProvider, request: FrameSigningRequest,
  entityId: string, height: number, frameHash: string,
) {
  const { primaryType, domain, types, message } = request.typedData;
  assert.equal(primaryType, 'EntityFrameCertificate');
  assert.deepEqual(domain, { name: 'XLN', version: '1' });
  assert.deepEqual(message, { entityId, height: String(height), frameHash });
  const vector = makeVector(primaryType, 'Sign Entity frame certificate', primaryType, domain, types[primaryType], message);
  assert.equal(TypedDataEncoder.from(vector.types).encodeType(primaryType),
    'EntityFrameCertificate(bytes32 entityId,uint256 height,bytes32 frameHash)');
  assert.deepEqual(vector.payload, request.typedData);
  assert.equal(vector.digest, request.hash);
  const { server, published } = serve(provider, fixture.address, [vector]);
  try {
    const wallet = await prepareMetaMask(fixture.extension, fixture.profile, fixture.phrase);
    try {
      const signature = await sign(wallet, await connect(wallet), vector, fixture.address);
      assert.deepEqual(published, []);
      return { digest: vector.digest, signature, metaMaskVersion: wallet.version, publishedTransactions: published.length };
    } finally { await wallet.context.close(); }
  } finally { server.stop(true); }
}
