export type CertifiedBoardSource =
  | 'FoundationBootstrapped'
  | 'EntityRegistered'
  | 'BoardActivated';

/**
 * The only board authority committed by Entity consensus. The registry root is
 * scoped to the exact chain + Depository + EntityRegistry stack by every key.
 * Patricia nodes are immutable core/node/storage objects and are deliberately not
 * duplicated inside each Entity state.
 */
export type CertifiedBoardRegistryState = {
  stackKey: string;
  boardRegistryRoot: string;
  finalizedJHeight: number;
  finalizedJBlockHash: string;
  eventHistoryRoot: string;
};

export type CertifiedBoardRecord = {
  stackKey: string;
  entityId: string;
  boardHash: string;
  /** Monotonic activation epoch; registrations start at zero. */
  boardEpoch: number;
  previousBoardHash: string;
  /** Exclusive Unix-second validity boundary; zero means no previous board. */
  previousBoardValidUntil: number;
  previousBoardHash2: string;
  /** Second retired board slot matching EntityRegistry.previousBoardValidUntil2. */
  previousBoardValidUntil2: number;
  source: CertifiedBoardSource;
};

type CertifiedBoardLeafNode = {
  version: 1;
  type: 'leaf';
  key: string;
  record: CertifiedBoardRecord;
};

type CertifiedBoardBranchNode = {
  version: 1;
  type: 'branch';
  /** Most-significant-bit index in [0, 255]. Child branch bits strictly rise. */
  bit: number;
  left: string;
  right: string;
};

export type CertifiedBoardPatriciaNode = CertifiedBoardLeafNode | CertifiedBoardBranchNode;
export type CertifiedBoardNodeStore = Map<string, CertifiedBoardPatriciaNode>;

/** Root-to-leaf proof. A divergent terminal leaf is an authenticated absence. */
export type CertifiedBoardProof = {
  version: 1;
  stackKey: string;
  entityId: string;
  nodes: CertifiedBoardPatriciaNode[];
};
