import { deepEqual, equal, throws } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transaction, Wallet, ZeroAddress, keccak256 } from 'ethers';
import deployment from '../../scripts/deployment/prepare-court-deployment.cjs';
import verifier from '../../scripts/deployment/verify-signed-evm.cjs';

const operator = Wallet.createRandom();
const inputs = { chainId: 31337, from: operator.address, nonce: 6, foundation: operator.address };
const quote = { gasLimit: '6000000', maxFeePerGas: '5000000000', maxPriorityFeePerGas: '1000000000' };
const encode = packet => Buffer.from(JSON.stringify(packet));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const toSign = draft => {
  const { from, ...transaction } = draft.transaction;
  return { ...transaction, type: 2, ...draft.gasQuote };
};
const cli = fileURLToPath(new URL('../../scripts/deployment/verify-signed-evm.cjs', import.meta.url));

describe('offline owner-signed EVM deployment packet', function () {
  it('verifies every CREATE and the binding from the full generator through the operator CLI', async () => {
    const packet = await deployment.prepareStackDeployment({ ...inputs, tokens: [
      { symbol: 'USDT', decimals: 6, address: '0x1000000000000000000000000000000000000001' },
    ] });
    packet.drafts = packet.drafts.map(draft => ({ ...draft, gasQuote: quote }));
    const wires = await Promise.all(packet.drafts.map(draft => operator.signTransaction(toSign(draft))));
    const bytes = encode(packet);
    const dir = mkdtempSync(join(tmpdir(), 'xln-evm-verify-'));
    const file = join(dir, 'packet.json');
    const signed = join(dir, 'signed.json');
    const run = () => spawnSync(process.execPath, [cli, '--packet', file, '--approved-sha256', digest(bytes), '--signed', signed],
      { env: {}, encoding: 'utf8' });
    try {
      writeFileSync(file, bytes);
      writeFileSync(signed, JSON.stringify(wires));
      const ok = run();
      equal(ok.status, 0, ok.stderr);
      deepEqual(JSON.parse(ok.stdout), {
        packetSha256: digest(bytes), transactionHashes: wires.map(keccak256), pendingFoundationListings: 1,
      });
      const redirected = await operator.signTransaction({ ...toSign(packet.drafts.at(-1)), to: ZeroAddress });
      for (const invalid of [wires.slice(1), [...wires, wires.at(-1)], wires.toReversed(), [...wires.slice(0, -1), redirected]]) {
        writeFileSync(signed, JSON.stringify(invalid));
        const result = run();
        equal(result.status, 1);
        equal(result.stdout, '');
      }
      writeFileSync(signed, JSON.stringify(wires));
      writeFileSync(file, Buffer.concat([bytes, Buffer.from('\n')]));
      equal(run().stderr.trim(), 'EVM_APPROVED_PACKET_DIGEST_MISMATCH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies the first-three Foundation packet independently of the full stack', async () => {
    const packet = await deployment.prepareFoundationDeployments(inputs);
    packet.drafts = packet.drafts.map(draft => ({ ...draft, gasQuote: quote }));
    const wires = await Promise.all(packet.drafts.map(draft => operator.signTransaction(toSign(draft))));
    const bytes = encode(packet);
    deepEqual(verifier.verifySignedEvm(bytes, digest(bytes), wires), {
      packetSha256: digest(bytes), transactionHashes: wires.map(keccak256), pendingFoundationListings: 0,
    });
  });

  it('rejects unchecked fees, unsupported envelopes, different recovered signers and all changed signed fields', async () => {
    const draft = await deployment.prepareCourtDeployment(inputs);
    const packet = { ...draft, gasQuote: quote };
    const tx = toSign(packet);
    const signed = await operator.signTransaction(tx);
    const verify = (packet, wire) => {
      const bytes = encode(packet);
      return verifier.verifySignedEvm(bytes, digest(bytes), [wire]);
    };
    equal(verify(packet, signed).transactionHashes[0], keccak256(signed));
    for (const mutation of [
      { chainId: 1 }, { nonce: 7 }, { to: ZeroAddress }, { data: '0x6000' }, { value: 1 },
      { gasLimit: 5999999 }, { maxFeePerGas: 5000000001 }, { maxPriorityFeePerGas: 1000000001 },
      { accessList: [{ address: ZeroAddress, storageKeys: [] }] },
      { type: 1, maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: 5000000000 },
    ]) {
      const altered = await operator.signTransaction({ ...tx, ...mutation });
      throws(() => verify(packet, altered), /EVM_SIGNED_DRAFT_MISMATCH/);
    }
    const wrongSigner = await Wallet.createRandom().signTransaction(tx);
    throws(() => verify(packet, wrongSigner), /EVM_SIGNED_DRAFT_MISMATCH/);
    throws(() => verify(packet, Transaction.from(tx).unsignedSerialized), /EVM_SIGNED_DRAFT_MISMATCH/);
    for (const gasQuote of [null, {}, { ...quote, gasLimit: '0' }, { ...quote, maxFeePerGas: '1' }]) {
      throws(() => verify({ ...packet, gasQuote }, signed), /EVM_APPROVED_FEES/);
    }
    throws(() => verify({ ...packet, predictedAddress: ZeroAddress }, signed), /EVM_DRAFT_METADATA_MISMATCH/);
  });
});
