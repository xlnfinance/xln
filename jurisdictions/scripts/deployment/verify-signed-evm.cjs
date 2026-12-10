const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');
const { Transaction, getAddress, getCreateAddress, getUint, isHexString, keccak256 } = require('ethers');

const requireFields = (record, fields, code) => {
  if (!record || typeof record !== 'object' || Object.keys(record).length !== fields.length ||
      !fields.every(field => Object.hasOwn(record, field))) throw new Error(code);
};

const approvedFees = quote => {
  const fields = ['gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas'];
  requireFields(quote, fields, 'EVM_APPROVED_FEES_REQUIRED');
  if (!fields.every(field => typeof quote[field] === 'string')) throw new Error('EVM_APPROVED_FEES_REQUIRED');
  const [gasLimit, maxFeePerGas, maxPriorityFeePerGas] = fields.map(field => getUint(quote[field]));
  if (!gasLimit || !maxFeePerGas || maxPriorityFeePerGas > maxFeePerGas) throw new Error('EVM_APPROVED_FEES_INVALID');
  return { gasLimit, maxFeePerGas, maxPriorityFeePerGas };
};

const executableDrafts = packet => {
  const { drafts, listings, scope } = packet;
  if (scope === undefined && drafts === undefined && listings === undefined &&
      packet.contract === 'solidity/Court.sol:Court' && packet.transaction) {
    return { drafts: [packet], pendingListings: 0 };
  }
  if (!Array.isArray(drafts)) throw new Error('EVM_DRAFT_SCOPE_INVALID');
  if (scope === 'first_three_evm_creates' && drafts.length === 3 && listings === undefined) return { drafts, pendingListings: 0 };
  if (scope !== 'evm_stack_and_binding' || ![9, 10].includes(drafts.length) || !Array.isArray(listings) ||
      !listings.length || !listings.every(entry => entry.status === 'foundation_hanko_required')) {
    throw new Error('EVM_DRAFT_SCOPE_INVALID');
  }
  return { drafts, pendingListings: listings.length };
};

const verifyWire = (draft, wire, index) => {
  const envelope = draft.transaction;
  requireFields(envelope, ['type', 'chainId', 'nonce', 'from', 'to', 'value', 'data'], 'EVM_DRAFT_ENVELOPE_INVALID');
  const { from, ...unsigned } = envelope;
  if (envelope.type !== '0x2' || getUint(envelope.chainId) === 0n || getUint(envelope.value) !== 0n ||
      !isHexString(envelope.data, true) || envelope.data === '0x') throw new Error('EVM_DRAFT_ENVELOPE_INVALID');
  const sender = getAddress(from);
  const expected = Transaction.from({ ...unsigned, type: 2, accessList: [], ...approvedFees(draft.gasQuote) });
  const digest = keccak256(expected.data);
  if (expected.to === null) {
    const address = getCreateAddress({ from: sender, nonce: expected.nonce });
    if (draft.initCodeKeccak256 !== digest || draft.predictedAddress !== address) throw new Error('EVM_DRAFT_METADATA_MISMATCH');
  } else if (draft.method !== 'bindShareDepository' || draft.calldataKeccak256 !== digest) {
    throw new Error('EVM_DRAFT_METADATA_MISMATCH');
  }
  if (!isHexString(wire, true)) throw new Error('EVM_SIGNED_BYTES_REQUIRED:' + index);
  const signed = Transaction.from(wire);
  if (!signed.isSigned() || signed.serialized !== wire.toLowerCase() ||
      signed.unsignedSerialized !== expected.unsignedSerialized || signed.from !== sender) {
    throw new Error('EVM_SIGNED_DRAFT_MISMATCH:' + index);
  }
  return signed.hash;
};

const verifySignedEvm = (packetBytes, approvedSha256, wires) => {
  const packetSha256 = createHash('sha256').update(packetBytes).digest('hex');
  if (approvedSha256 !== packetSha256) throw new Error('EVM_APPROVED_PACKET_DIGEST_MISMATCH');
  const { drafts, pendingListings } = executableDrafts(JSON.parse(packetBytes));
  if (!Array.isArray(wires) || wires.length !== drafts.length) throw new Error('EVM_SIGNED_DRAFT_COUNT_MISMATCH');
  const transactionHashes = drafts.map((draft, index) => verifyWire(draft, wires[index], index));
  return { packetSha256, transactionHashes, pendingFoundationListings: pendingListings };
};

module.exports = { verifySignedEvm };

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: {
      packet: { type: 'string' }, 'approved-sha256': { type: 'string' }, signed: { type: 'string' },
    } });
    const result = verifySignedEvm(readFileSync(values.packet), values['approved-sha256'], JSON.parse(readFileSync(values.signed)));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    // Parser and ethers errors may contain the raw signed transaction. Keep it offline.
    console.error(/^EVM_[A-Z_]+(?::[0-9]+)?$/.test(error.message) ? error.message : 'EVM_VERIFICATION_INPUT_INVALID');
    process.exitCode = 1;
  }
}
