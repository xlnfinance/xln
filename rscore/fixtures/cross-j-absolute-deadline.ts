import { writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { safeStringify } from '../../core/protocol/serialization';
import { BATCH_ABI } from '../../core/protocol/dispute/proof-body';
import { encodeSignedAmount } from '../../core/protocol/crypto/abi-money';

// Independent expected ratios; TS and Rust consume identical signed ABI bytes.
// `registry` is the highest ratio in the slot of this ladder and deadline.
const vectors = [
  { start: 110, deadline: 120, claimed: 0, registry: 65535, expected: 65535 },
  { start: 200, deadline: 353, claimed: 0, registry: 1, expected: 1 },
  { start: 100, deadline: 353, claimed: 17, registry: 0, expected: 17 },
  { start: 100, deadline: 353, claimed: 17, registry: 16, expected: 17 },
  { start: 100, deadline: 353, claimed: 17, registry: 18, expected: 18 },
  { start: 100, deadline: 353, claimed: 65535, registry: 65534, expected: 65535 },
].map(vector => ({
  ...vector,
  encodedBatch: ethers.AbiCoder.defaultAbiCoder().encode(
    [ethers.ParamType.from(BATCH_ABI)],
    [
      {
        payment: [],
        swap: [],
        loans: [],
        pull: [
          {
            deltaIndex: 0,
            amount: encodeSignedAmount(100n),
            claimedRatio: vector.claimed,
            deadline: vector.deadline,
            fullHash: `0x${'41'.repeat(32)}`,
            partialRoot: `0x${'42'.repeat(32)}`,
          },
        ],
      },
    ],
  ),
}));
writeFileSync(new URL('./cross-j-absolute-deadline.json', import.meta.url), `${safeStringify(vectors, 2)}\n`);
