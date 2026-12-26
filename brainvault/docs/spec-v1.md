# BrainVault V1 byte specification

Status: frozen. Changing any normative byte or parameter derives a different
wallet. Implementations may optimize scheduling and memory reuse, but they MUST
reproduce the reference vectors in `../tests/data/vectors-v1.json`.

The words MUST, MUST NOT, SHOULD, and MAY are normative.

## 1. Inputs

A derivation has these semantic inputs:

- `name`: non-empty string;
- `passphrase`: non-empty string;
- `shardCount`: integer in `1..4294967295`;
- `factor`: frozen V1 factor committed to the root;
- `multiplier`: positive integer, normally `1`.

Whitespace and case are significant. Implementations MUST NOT trim, case-fold,
or silently repair either string.

For both strings:

1. apply Unicode NFKD normalization;
2. encode the result as UTF-8;
3. replace any unpaired UTF-16 surrogate with U+FFFD before UTF-8 encoding.

The resulting byte strings are `nameBytes` and `passphraseBytes`.

## 2. Frozen constants

```text
canonicalAlgId   = "brainvault/argon2id-sharded/v1.0"
argonType       = Argon2id
argonVersion    = 0x13
baseMemoryKiB   = 262144
timeCost        = 1
parallelism     = 1
shardOutputLen  = 32 bytes
rootOutputLen   = 32 bytes
```

No implementation default is part of V1. Every value above MUST be supplied
explicitly to the KDF.

For multiplier `1`:

```text
algId       = canonicalAlgId
memoryKiB   = baseMemoryKiB
```

For multiplier greater than `1`:

```text
algId       = canonicalAlgId || "|custom"
memoryKiB   = baseMemoryKiB * multiplier
```

The multiplication MUST be exact and MUST fail on integer overflow.

## 3. User levels and frozen factor

Levels are creation UX only. They map to exact shard counts:

```text
level 1 / test     =         1 shard
level 2 / unsafe   =       100 shards
level 3 / quick    =     1,000 shards
level 4 / standard =    10,000 shards (default)
level 5 / hard     =   100,000 shards
level 6 / million  = 1,000,000 shards
```

Levels never enter the derivation. For an exact shard count, derive the frozen
factor as follows:

```text
factor(1) = 1
factor(n) = decimal_digit_count(n - 1) + 1, for n > 1
```

This is exactly `ceil(log10(n)) + 1` without floating-point arithmetic.
Therefore level 4 is 10,000 shards with frozen factor 5.

Legacy factor recovery remains normative:

```text
shardCount = 10^(factor - 1), factor in 1..9
```

Thus legacy factor 2 remains exactly 10 shards even though 10 is not offered as
a new-wallet level.

## 4. Shard salt

`U32BE(x)` is the four-byte unsigned big-endian representation of `x`.

For shard index `i`, where `0 <= i < shardCount`:

```text
saltInput = nameBytes
         || UTF8(algId)
         || U32BE(shardCount)
         || U32BE(i)

salt[i] = BLAKE3-256(saltInput)
```

The name is a public salt input, not secret entropy.

## 5. Shard KDF

For every shard index in `0..shardCount-1`:

```text
shard[i] = Argon2id(
  password      = passphraseBytes,
  salt          = salt[i],
  version       = 0x13,
  memoryKiB     = memoryKiB,
  timeCost      = 1,
  parallelism   = 1,
  outputLength  = 32
)
```

Shards MAY run in any order and with any worker count. Results MUST be restored
to ascending numeric index order before combination.

## 6. Root combination

Concatenate every 32-byte shard result in ascending numeric index order:

```text
shardBytes = shard[0] || shard[1] || ... || shard[shardCount - 1]
```

Construct this exact ASCII/UTF-8 domain string with base-10 integers and no
spaces or newline:

```text
domain = algId
      || "|mem="    || decimal(memoryKiB)
      || "|t=1"
      || "|p=1"
      || "|out=32"
      || "|shards=" || decimal(shardCount)
      || "|factor=" || decimal(factor)
```

The canonical 32-byte root is:

```text
root = BLAKE3-256(shardBytes || UTF8(domain))
```

Worker count, engine name, operating system, timing, and completion order MUST
NOT enter the salt, domain, or root.

## 7. Wallet, PQ, and site-password projections

The following deterministic projections are part of BrainVault V1:

```text
entropy24 = BLAKE3(root || UTF8("bip39/entropy/v1.0"), outputLength=32)
```

Convert `entropy24` to the canonical 24-word (256-bit) BIP-39 English mnemonic
using the exact 2,048-word list whose newline-terminated SHA-256 is:

```text
2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda
```

Use the standard BIP-39 checksum and an empty BIP-39 mnemonic passphrase.

Ethereum address discovery paths are:

```text
standard[i]   = m/44'/60'/0'/0/i
ledgerLive[i] = m/44'/60'/i'/0/0
```

Only the 24-word (256-bit) wallet is supported. The 256-bit V1 root is
PQ-seed-ready; effective resistance to brute-force or Grover search is bounded
by passphrase entropy, and the classical `secp256k1` Ethereum address is not
post-quantum once its public key is revealed on chain.

Post-quantum keygen seeds derive directly from the frozen 32-byte `root` via
standard BLAKE3 `derive_key` mode with closed NIST FIPS 203 / 204 / 205
parameter-set suites and fixed-width `U32BE` account/epoch indices:

```text
context  = UTF8("brainvault/pq/v1.0|" || suite || "|len=" || decimal(seedLen))
material = root || U32BE(account) || U32BE(epoch)
pqSeed   = BLAKE3-derive_key(context, material, outputLength=seedLen)
```

Supported suites and exact seed lengths:

```text
ml-kem-768, ml-kem-1024                           -> 64 bytes (d || z)
ml-dsa-44, ml-dsa-65, ml-dsa-87                   -> 32 bytes (xi)
slh-dsa-{sha2,shake}-128{s,f}                     -> 48 bytes (3 * 16: SK.seed || SK.prf || PK.seed)
slh-dsa-{sha2,shake}-192{s,f}                     -> 72 bytes (3 * 24: SK.seed || SK.prf || PK.seed)
slh-dsa-{sha2,shake}-256{s,f}                     -> 96 bytes (3 * 32: SK.seed || SK.prf || PK.seed)
```

FN-DSA is intentionally deferred until NIST FIPS 206 finalizes. PQ seeds are raw
bytes (32–96 bytes) intended solely as deterministic keygen inputs for PQ
libraries and future XLN PQ signers — users never print or back them up
separately. Because PQ seeds and site passwords derive from `root` rather than
`entropy24`, exporting the 24-word mnemonic to a classical third-party wallet
never exposes PQ identities or site passwords; full BrainVault recovery
reproduces all of them.

Site passwords derive from `root` via BLAKE3 `derive_key` mode with canonical
lowercased/trimmed domain, explicit `length` (`4..256`), and rotation `counter`
(`0..4294967295`), using unbiased rejection sampling (`byte < 255`, alphabet of
85 ASCII characters) over attempts `root || U32BE(attempt)` until all four
character classes (lowercase, uppercase, digit, symbol) appear:

```text
context  = UTF8("brainvault/site-password/v1.0|len=" || decimal(length)
        || "|counter=" || decimal(counter) || "|domain=" || canonicalDomain)
```

## 8. Failure behavior

An implementation MUST fail rather than derive when:

- name or passphrase is empty;
- an integer is non-integral, out of range, or overflows;
- a shard is missing, duplicated, malformed, or returned for another spec;
- a native engine returns a non-zero status or an unexpected byte count;
- requested memory or engine constraints cannot be honored exactly.

An implementation MUST NOT silently substitute multiplier `1`, change a shard
count, reorder results, or fall back after an explicitly selected engine fails.
Automatic engine selection MAY fall back only to another engine that has proven
byte parity for the same complete parameter set.

## 9. Security boundary

BrainVault does not create entropy. It makes each password candidate pay the
configured Argon2id memory work for every shard. The name is public. A weak or
reused passphrase remains weak regardless of waiting time.

V1 intentionally defines no recovery receipt, seed file, QR backup, network
service, clock input, or randomness inside derivation. Remembering the exact
inputs and work settings is the recovery mechanism.

CLI implementations SHOULD print only a short root fingerprint and the first
public address after derivation. Mnemonics and private material SHOULD require
exact interactive password confirmation; input SHOULD be hidden by default and
MAY be visible only through explicit opt-in. Empty confirmation SHOULD exit
without reveal.
Passphrases MUST NOT be accepted through command-line arguments because shell
history and process listings commonly retain argv. These are disclosure rules;
they do not alter any V1 derivation byte.

## 10. Canonical cross-implementation vectors

For all 7 frozen vectors in `tests/data/vectors-v1.json`, `tests/native-hybrid.test.ts`
verifies `shard0` bit-for-bit across every listed implementation (all 8 Apple Silicon
prebuilds are required when running on `darwin-arm64`):

1. TS / WASM (`hash-wasm`) via `deriveShard`;
2. Rust N-API (`@node-rs/argon2`);
3. Native C prebuilds (`brainvault-argon2`, `brainvault-argon2-m3`);
4. Native Rust prebuilds (`brainvault-argon2-rust`, `-m3`, `-no-wipe`, `-no-wipe-m3`);
5. macOS arm64 GPU prebuilds (`brainvault-argon2-metal`, `brainvault-argon2-opencl`).

For single-shard vectors, `root`, `mnemonic24`, `ethereumAddress0`, and `pqSeeds`
(where present) are verified against the canonical `hash-wasm` root (`tests/core.test.ts`
and `tests/native-hybrid.test.ts`). For multi-shard vectors (`benchmark-smoke-2`
and `legacy-factor-2-ten-shards`), full `root` folds are verified across
`hash-wasm`, `@node-rs/argon2`, `brainvault-argon2`, and `brainvault-argon2-rust`
(Metal/OpenCL multi-shard parity is additionally covered in `tests/native-hybrid.test.ts`).

| Vector ID | Shards / Factor | `shard0` (Argon2id-256) | `root` (BLAKE3-256) | Ethereum Address #0 |
|---|---:|---|---|---|
| `ascii-alice-1` | `1 / 1` | `d7057a04c5441e8246db71a98c94148b6306d810c5a5382ee5d3fd15655927b4` | `52b33367533012c26bf4660339e9373dca2adc2d4051dbbfff51566aa55f37cf` | `0x93bAb14eD871462D414a7c0357BF1a76DE741397` |
| `ascii-bob-1` | `1 / 1` | `7c4bcabead8a1094589bd59fa445285b81aee55d9d49a652a348adbcd325accf` | `297e86a9fd23b0fd2e59d9111ad666cf82da377730d5326076f20b215a023104` | `0x4A699A1F4061ceEbC83b9dC14d6A0c33eC3E2327` |
| `significant-whitespace-1` | `1 / 1` | `b38a177e90e56a5d9e7848a3aef3d76a560c8040d0ce2b257792b84a63236318` | `6156efee5df98ec0f761e31ea389ca91e9fafbfa02da01e84f5b7bb0a8f16616` | `0x04F873D11CceAafbe2Aa5B04C8537A7484966507` |
| `legacy-factor-2-ten-shards` | `10 / 2` | `1c2b3e5bc7647e48477cfaf2b64693e9c5b86bd33835c9d3400f8ef47eddc2fe` | `2179a82fef1320e04025d0a82fb62ca47f528bda5b707edb6e25cf680d9ae94f` | `0x0b3C4712A9838cB306357c12C12991F9aF83DCD1` |
| `unicode-nfkd-composed-1` | `1 / 1` | `6b024d1f4fa1d9dc7f6f2aebf9a3e1ec2d98d33e9560996aa2bcfbcb8b877fc3` | `5dc635bcdfcf51f322ce5a033de0d266fea7fd3fe8d3f07b801a89bae54a0a6a` | `0xA77b07939e37113b82c6139335FA09e3e0d6C8c5` |
| `unicode-emoji-nul-1` | `1 / 1` | `74317e0ff346276a751bcd9982791aadf719f2a8cdc6f1ce38d6ab61655f7536` | `b3c78a0b09aeea8720f3a4cdd293f1d7408fc150d0c5a16a6ac285c9cebe347f` | `0x73a06bf1ed5066dc3a319975EE19D60cc2eeCD3c` |
| `benchmark-smoke-2` | `2 / 2` | `ce9930300ad7c907558a612d83edbb10138338c3abb2a3899ef82da6bcd4a6ca` | `706332288bd9586f7a91447d08159ea3ce400e6f94dfc28cf7a65ca9572fb1ac` | `0xa46391688D1baC88367Fd80DaC5A02eA60DE893E` |

Output parity does not prove source-to-binary equality. `tests/native-build.test.ts`
checks that separately and requires equality with every shipped prebuild. A mismatch,
including one from a different compiler version, is a failed check until reproduced
with the recorded release toolchain.
