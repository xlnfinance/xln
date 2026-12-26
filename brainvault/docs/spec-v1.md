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
