# Consensus And Hanko Production Scan

## Manual review for authorized reviewers

Use the clean candidate from the [audit brief](external-audit-brief.md).
Record the SHA, exact command, result and evidence for each row. The source
check verifies selected code paths. A reviewer must also trace a signed frame
and explain why a retry or a rejected input cannot change a balance twice.

| Boundary | Check on the candidate | Evidence to retain |
| --- | --- | --- |
| [Account receive](../../core/account/consensus/incoming/preflight.ts) | Account frame receive keeps `jHeight=0` valid. Check the signer, frame hash, deadline and parent before accepting a proposal. Replay a duplicate at height H while H+1 is pending. | Frame hash, height and byte-identical H ACK. No second commit or new signature. |
| [Account publication](../../core/account/consensus/index.ts) | Receiver validation runs on a clone before committing the validated overlay. Compare its root and reconstructed dispute body with the signed data. Check the [ACK path](../../core/account/consensus/incoming/ack-commit.ts) separately. | Before/after root, proof hash, proposer side and proof nonce. A rejected input leaves the committed state intact. |
| [Entity admission](../../core/entity/consensus/input/admission.ts) and [frame](../../core/entity/consensus/frame.ts) | Entity mempool admission is checked before cloning. Trace the ordered binary transaction digest, context digest, state root and authority root into the header. Verify the signed proposal before replay. | Proposal hash, parent, leader, authenticated precommits and final quorum. Invalid votes must preserve honest work. |
| [Hanko claims](../../core/hanko/claims.ts) and [quorum](../../core/hanko/signing.ts) | Resolve each child against its certified board, count each signer once and bind the final claim to the target. Compare reordered signatures, duplicates and threshold edges. | Board hash, signer indices, weight sum and threshold. Include the typed rejection for invalid material. |
| [Batch authorization](../../core/hanko/onchain-domain.ts) | Batch Hanko domain is bound to `XLN_DEPOSITORY_HANKO_V1`, chain ID, Depository address, entity ID, encoded batch and nonce. Compare the exact bytes with [HankoEncoding](../../jurisdictions/solidity/HankoEncoding.sol) through [DepositoryOps](../../jurisdictions/solidity/DepositoryOps.sol). | Domain, digest, entity and nonce before/after. The verifier must use the committed stack identity. |

From the repository root, run the source check and the local regression cases.

```sh
bun run security:consensus-hanko
bun test core/__tests__/account/consensus/account-duplicate-ack-reuse.test.ts \
  core/__tests__/account/consensus/account-hanko-domain-trust.test.ts \
  core/__tests__/entity/consensus/leadership/entity-proposal-preauthentication.test.ts \
  core/__tests__/security/hanko/hanko-quorum-canonical.test.ts \
  core/__tests__/security/hanko/hanko-recursive-claims.test.ts \
  core/__tests__/security/hanko/onchain/domain-vectors.test.ts
```

For handoff, compare the signed proof with the corresponding receipt using the
[contract governance packet](contract-governance-scan.md). Flag missing
evidence, a divergent root or an unexplained signature as unresolved. Report
the first affected height and whether later committed work was preserved.
