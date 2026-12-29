/**
 * xln system constants
 *
 * All magic numbers, limits, and tuneable parameters in one place.
 * These values are chosen for production safety - adjust for testnets.
 *
 * @license AGPL-3.0
 * Copyright (C) 2025 XLN Finance
 */

import { readPositiveIntegerEnv } from './environment';
import { DEV_CHAIN_IDS, VALUELESS_CHAIN_IDS } from '../jurisdiction/adapter/chain-ids';
import { MAX_TOKEN_ID } from '../protocol/units';

// ═══════════════════════════════════════════════════════════════
// SYSTEM LIMITS
// ═══════════════════════════════════════════════════════════════

/** Maximum unsigned 16-bit value. Domain-specific ratio code should expose a named alias. */
export const UINT16_MAX = 0xffff;

export const LIMITS = {
  /**
   * Maximum queued Entity transactions. Throughput pressure is drained by the
   * Runtime FIFO; 10k is headroom for one 1000-user HLT cadence plus backlog,
   * never permission to drop a valid input at this boundary.
   */
  MEMPOOL_SIZE: 10_000,

  /** Maximum pending transactions in one bilateral Account mempool/frame. */
  ACCOUNT_MEMPOOL_SIZE: 10_000,

  /**
   * Trusted payments that a hub holds for one payee at a time. They wait in the Account queue, so the bound keeps
   * nine tenths of that queue free for the other work of the Account. Shared with rscore.
   */
  MAX_HELD_TRUSTED_PAYMENTS: 1_000,

  /**
   * Maximum canonical bytes of one Entity frame (txs + events + context);
   * consensus bound shared with rscore. 10 KB per tx for a MAX_ENTITY_FRAME_TXS frame.
   */
  MAX_FRAME_SIZE_BYTES: 100_000_000,

  /**
   * Maximum txs in one Entity frame. Cut deterministically before apply from
   * the FIFO head (live and replay alike, TS and rscore alike); a frame that
   * still outgrows a byte bound after apply is a halt, never a retry.
   */
  MAX_ENTITY_FRAME_TXS: 10_000,

  /** Maximum canonical bytes in one signed gossip Profile (aggregate frame budget remains separate). */
  MAX_PROFILE_BYTES: 1024 * 1024,

  /** Profiles of other Runtimes that a relay or a Runtime keeps, and how many of them one Runtime may bring. */
  MAX_GOSSIP_PROFILES: 50_000,
  MAX_GOSSIP_PROFILES_PER_RUNTIME: 1_000,

  /**
   * The same two limits in canonical bytes, for a Runtime. In memory a large profile takes about six times as much.
   * An ordinary wallet's profile has one or two thousand bytes, so only unusually large ones meet these first.
   */
  MAX_GOSSIP_PROFILE_BYTES: 256 * 1024 * 1024,
  MAX_GOSSIP_PROFILE_BYTES_PER_RUNTIME: 16 * 1024 * 1024,

  /** Strict exclusive limit for every physical mutable-storage value. */
  MAX_STORAGE_VALUE_BYTES: 10_000,

  /** Maximum number of accounts per entity (prevents state bloat) */

  /** Maximum live proposals per entity; at most one pending per board signer. */
  MAX_PENDING_PROPOSALS_PER_ENTITY: 100,

  /** Maximum validators per entity (BFT performance limit) */
  MAX_VALIDATORS: 100,

  /** Maximum observers per entity: each one gets every frame. */
  MAX_OBSERVERS: 16,

  /** Maximum active HTLC locks per bilateral account; 16-bit hashledger cross-j swaps need 16 live legs. */
  MAX_ACCOUNT_HTLC_LOCKS: 32,

  /**
   * Maximum token-indexed Delta rows in one bilateral Account.
   * Account.sol accepts at most 128 tokens in a dispute ProofBody; allowing a
   * larger off-chain state would create a signed Account that cannot be
   * enforced on-chain and would amplify clone/root/replay cost.
   */
  MAX_ACCOUNT_TOKEN_ROWS: 128,

  /**
   * Same-j offers become one signed ClauseEvaluator program. Thirty-two offers
   * preserve a full price ladder on both sides while leaving storage-proof headroom.
   * More market depth belongs in additional maker Entity Accounts.
   */
  MAX_ACCOUNT_SAME_J_SWAP_OFFERS: 32,

  /**
   * Cross-j live Pulls in one bilateral Account. Bounded to 18 so committed
   * registry witnesses and dispute ingress stay comfortably inside Depository's
   * batch gas and witness envelope (leaving headroom below the 32-item cap).
   */
  MAX_ACCOUNT_CROSS_J_SWAP_OFFERS: 18,

  /** Maximum canonical swap offer identifier length. */
  MAX_SWAP_OFFER_ID_LENGTH: 256,

  /** Two lookup keys for every live HTLC across every allowed Entity account. */

  /** Payment descriptions are UI metadata, never an unbounded storage blob. */
  MAX_ENTITY_HTLC_NOTE_LENGTH: 256,

  /** Maximum resting orders per pair book */
  MAX_ORDERBOOK_ORDERS_PER_PAIR: 10_000,

  /**
   * Process-local Runtime ingress bounds. Every individual lane admits at
   * least one complete 10k-item load batch. The aggregate is the sum of its
   * three independently bounded lanes, so one busy lane cannot steal another.
   */
  MAX_RUNTIME_MEMPOOL_RUNTIME_TXS: 10_000,
  MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS: 10_000,
  MAX_RUNTIME_MEMPOOL_J_INPUTS: 10_000,
  MAX_RUNTIME_MEMPOOL_TOTAL_ITEMS: 30_000,
  /** Wire bytes of inputs from peers in the queue and the current frame, or behind the fence. One larger input still enters when none are. */
  MAX_RUNTIME_MEMPOOL_PEER_BYTES: 256 * 1024 * 1024,

  /** One externally submitted RuntimeInput before it joins the Runtime FIFO. */
  MAX_RUNTIME_INPUT_RUNTIME_TXS: 10_000,
  MAX_RUNTIME_INPUT_ENTITY_INPUTS: 10_000,

  /** Pending post-WAL network outputs. Reaching this is fatal, never eviction. */
  MAX_PENDING_NETWORK_OUTPUTS: 10_000,

  /** EntityInputs carried by one authenticated P2P envelope. Byte caps still dominate. */
  MAX_P2P_ENTITY_INPUTS_PER_ENVELOPE: 10_000,

  /** Market-maker planning work admitted by one deterministic Runtime tick. */
  MAX_MARKET_MAKER_NEW_OFFERS_PER_TICK: 10_000,
  MAX_MARKET_MAKER_CROSS_ROUTE_JOBS_PER_TICK: 10_000,
  MAX_MARKET_MAKER_CONNECTIVITY_TXS_PER_TICK: 10_000,

  /** Binary transport/control ceilings; a certified frame (MessagePack + signatures) must fit one WS message. */
  MAX_RUNTIME_WS_MESSAGE_BYTES: 256 * 1024 * 1024,
  /**
   * Until a socket's hello is verified it may only carry the handshake
   * (hello_challenge / hello / hello_ack); an unauthenticated peer never gets
   * a frame-sized message decoded. rscore inbound uses the same bound.
   */
  MAX_RUNTIME_WS_PREAUTH_MESSAGE_BYTES: 64 * 1024,
  MAX_RUNTIME_ADAPTER_MESSAGE_BYTES: 16 * 1024 * 1024,
  MAX_HLT_HOST_BATCH_BODY_BYTES: 32 * 1024 * 1024,
} as const;

// ═══════════════════════════════════════════════════════════════
// FINANCIAL ADMISSION
// ═══════════════════════════════════════════════════════════════

export const FINANCIAL = {
  /** Minimum payment amount (prevents dust spam) */
  MIN_PAYMENT_AMOUNT: 1n, // Smallest unit - actual dust prevention is per-token

  /** Maximum route length for multi-hop payments */
  MAX_ROUTE_HOPS: 100,
} as const;

// ═══════════════════════════════════════════════════════════════
// HTLC (Hash Time-Locked Contracts)
// ═══════════════════════════════════════════════════════════════

export const HTLC_ENFORCEMENT_RESERVE_MS = 30_000;
export const MAINNET_HTLC_ENFORCEMENT_RESERVE_MS = 600_000;

export const HTLC = {
  /** Minimum timelock delta per hop (simnet-optimized for speed) */
  MIN_TIMELOCK_DELTA_MS: 10_000, // 10 seconds per hop

  /** Minimum timelock delta per hop on public / mainnet jurisdictions */
  MAINNET_MIN_TIMELOCK_DELTA_MS: 300_000, // 5 minutes per hop

  /** Maximum hops for HTLC routing (prevents loops) */
  MAX_HOPS: 100,

} as const;

export type HtlcTimingProfile = Readonly<{
  minTimelockDeltaMs: number;
  enforcementReserveMs: number;
}>;

/**
 * Resolves canonical deterministic HTLC timing margins by jurisdiction chainId.
 * Local dev chains (31337/31338) and unit fixtures without chainId keep fast
 * 10s/30s simnet bounds; public/mainnet jurisdictions enforce 300s/600s so
 * watch/reveal margins clear L1/Polygon finality and clock drift.
 */
export const resolveHtlcTimingProfile = (chainId?: number): HtlcTimingProfile => {
  const profile =
    chainId === undefined || DEV_CHAIN_IDS.has(chainId)
      ? {
          minTimelockDeltaMs: HTLC.MIN_TIMELOCK_DELTA_MS,
          enforcementReserveMs: HTLC_ENFORCEMENT_RESERVE_MS,
        }
      : {
          minTimelockDeltaMs: HTLC.MAINNET_MIN_TIMELOCK_DELTA_MS,
          enforcementReserveMs: MAINNET_HTLC_ENFORCEMENT_RESERVE_MS,
        };
  if (chainId !== undefined) {
    assertSafeMainnetHtlcTiming(chainId, profile.minTimelockDeltaMs, profile.enforcementReserveMs);
  }
  return profile;
};

export const assertSafeMainnetHtlcTiming = (
  chainId: number,
  minTimelockDeltaMs: number,
  enforcementReserveMs: number,
): void => {
  if (
    !VALUELESS_CHAIN_IDS.has(chainId)
    && (minTimelockDeltaMs < 120_000 || enforcementReserveMs < 300_000)
  ) {
    throw new Error(
      `HTLC_MAINNET_TIMING_UNSAFE:chainId=${chainId}:delta=${minTimelockDeltaMs}:reserve=${enforcementReserveMs}`,
    );
  }
};

// ═══════════════════════════════════════════════════════════════
// SWAP / ORDERBOOK
// ═══════════════════════════════════════════════════════════════

export const SWAP_CONSTANTS = {
  /** Soft warning: limit price deviates >10% from best available */
  PRICE_WARN_BPS: 1000, // 10%

  /** Hard reject: limit price deviates >30% from current market anchor */
  PRICE_REJECT_BPS: 3000, // 30%

  /** BPS base (10000 = 100%) */
  BPS_BASE: 10000,
} as const;

// ═══════════════════════════════════════════════════════════════
// TIMING & SYNCHRONIZATION
// ═══════════════════════════════════════════════════════════════

export const TIMING = {
  /** Maximum allowed clock drift between entities (30 seconds) */
  TIMESTAMP_DRIFT_MS: 30_000,

  /** Crontab execution interval */
  CRONTAB_INTERVAL_MS: 1000, // 1 second
} as const;

// ═══════════════════════════════════════════════════════════════
// JURISDICTION INTEGRATION (J-Machine)
// ═══════════════════════════════════════════════════════════════

export const JURISDICTION = {
  /** Gas one signed Account body may cost at finalization; bounds Account admission. */
  PROCESS_BATCH_GAS_LIMIT: 5_000_000,

  /** Block confirmations before trusting J-event */
  CONFIRMATION_BLOCKS: 12, // ~3 minutes on Ethereum

  /** Blocks per eth_getLogs call; public Base Sepolia refuses more than 200. */
  LOG_PAGE_BLOCKS: 200,

  /** J-watcher polling interval (milliseconds) */
  // Idle RPC runtimes share the same chain, so a 1s poll per runtime amplifies
  // into dozens of identical eth_blockNumber calls. Local submissions invoke
  // pollNow() at the durability boundary and an imported Entity wakes its
  // watcher; the interval is only the external chain failover and therefore
  // may stay deliberately cold.
  J_WATCHER_POLL_INTERVAL_MS: 5_000,

  /** A step asks for the whole gap up to the safe head: quiet blocks cost nothing, so its price is the pages of
   * eth_getLogs (receipt/log-pages.ts) and the blocks with events, and both are bounded there. RPC and mempool pressure
   * still halve the window.
   */
  J_WATCHER_MAX_BLOCKS_PER_POLL: Number.MAX_SAFE_INTEGER,
  /** A step of a watcher that reads every block. TRON sends three requests for each of them. */
  J_WATCHER_EVERY_BLOCK_MAX_BLOCKS_PER_POLL: 255,

  /** Header-only authenticated scan progress commits its own Runtime frame at
   * most once per this many blocks past the replica's recorded contiguous scan.
   * Between checkpoints it rides the next Runtime frame with an Entity input
   * for that replica (runtime/mempool/j-scan-carry.ts).
   * Rust `JBLOCK_LIVENESS_INTERVAL` (rscore processor/live.rs) uses the same value.
   */
  JBLOCK_LIVENESS_INTERVAL: 100,

} as const;

// ═══════════════════════════════════════════════════════════════
// TOKEN SYSTEM
// ═══════════════════════════════════════════════════════════════

export const TOKENS = {
  /** Maximum token ID (65535 = uint16 max) */
  MAX_TOKEN_ID,

} as const;

// ═══════════════════════════════════════════════════════════════
// PERFORMANCE & OPTIMIZATION
// ═══════════════════════════════════════════════════════════════

export const PERFORMANCE = {
  /** Enable debug logging (disable in production) */
  DEBUG_LOGGING: false,

  /** Enable consensus debug logs */
  DEBUG_CONSENSUS: false,

  /** Enable account debug logs */
  DEBUG_ACCOUNTS: false,

  /** Enable routing debug logs */
  DEBUG_ROUTING: false,

  /** Always log jurisdiction errors */
  LOG_JURISDICTION_ERRORS: true,

} as const;

// ═══════════════════════════════════════════════════════════════
// OPERATOR UI / DEBUG DISPLAY
// ═══════════════════════════════════════════════════════════════

export const DISPLAY = {
  /** Default compact hash width: first 4 bytes = 8 hex chars, matching Git-style short fingerprints. */
  SHORT_HASH_BYTES: 4,
  SHORT_HASH_HEX_CHARS: 8,

  /** Keep endpoint labels compact while still showing both ends of long values. */
  ENDPOINT_PREFIX_CHARS: 8,
  ENDPOINT_SUFFIX_CHARS: 4,

  /** Health flow graph preview size. */
  HEALTH_FLOW_EDGE_LIMIT: 12,
} as const;

// ═══════════════════════════════════════════════════════════════
// REMOTE RUNTIME / R-ADAPTER
// ═══════════════════════════════════════════════════════════════

export const REMOTE_RUNTIME = {
  DEFAULT_ADAPTER_PATH: '/rpc',

  /** Default page size for aggregate-first remote runtime views. */
  VIEW_PAGE_SIZE: 10,

  /** Number of recent frames requested for the live remote history tail. */
  HISTORY_FRAME_LIMIT: 12,

  /** Per-frame page size for history tail reads; live view pages stay larger. */
  HISTORY_VIEW_PAGE_SIZE: 1,

  /** Browser-side cap for scanned historical remote frames. */
  HISTORY_SCAN_CACHE_LIMIT: 24,

  IMPORT_HASH_PARAM: 'runtime-import',
  IMPORT_SOURCE_HASH_PARAM: 'runtime-import-src',
  IMPORT_STORAGE_KEY: 'xln-remote-runtime-imports',
  IMPORT_RESULT_STORAGE_KEY: 'xln-remote-runtime-import-last-result',
  MAX_IMPORTS: 100,

  /** Default lifetime for one-click dev import capability tokens. */
  IMPORT_TOKEN_TTL_MS: 60 * 60 * 1000,

  /** Re-issue the dev import manifest before one-click tokens expire. */
  IMPORT_TOKEN_REFRESH_MARGIN_MS: 5 * 60 * 1000,
} as const;

export const TIME_MACHINE = {
  HASH_HEIGHT_PARAM: 'tmHeight',
  HASH_ENTITY_PARAM: 'tmEntity',
  HASH_RUNTIME_PARAM: 'tmRuntime',
} as const;

// ═══════════════════════════════════════════════════════════════
// HEALTH PAGE
// ═══════════════════════════════════════════════════════════════

export const QA = {
  BOOTSTRAP_PAIR_PREVIEW_LIMIT: 6,
  BOOTSTRAP_CROSS_ROUTE_PREVIEW_LIMIT: 8,
} as const;

// ═══════════════════════════════════════════════════════════════
// TESTNET OVERRIDES (Uncomment for faster testing)
// ═══════════════════════════════════════════════════════════════

// export const TESTNET_OVERRIDES = {
//   TICK_INTERVAL_MS: 10,              // 10ms ticks for fast testing
//   PROPOSAL_TIMEOUT_MS: 1_000,        // 1 second timeout
//   CONFIRMATION_BLOCKS: 1,            // Instant confirmations
//   DEBUG_LOGGING: true,               // Enable all logs
//   DEBUG_CONSENSUS: true,
//   DEBUG_ACCOUNTS: true,
//   DEBUG_ROUTING: true,
// } as const;

/**
 * The hub mesh is a full mesh of `H1..HN`. Three is what production runs and
 * what every fixture expects; a larger count exists so a sharding stand can
 * put one hub on each core and see whether the curve is linear. Kept here
 * rather than in orchestrator-config because the hub child process needs it
 * too, and that module parses the orchestrator's own argv when it loads.
 */
export const HUB_COUNT = readPositiveIntegerEnv('XLN_HUB_COUNT', 3);
export const HUB_NAMES: readonly string[] = Array.from({ length: HUB_COUNT }, (_unused, index) => `H${index + 1}`);
/** Assets a development chain must list before its hubs start. */
export const HUB_REQUIRED_TOKEN_COUNT = 3;
