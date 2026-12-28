/**
 * Bilateral Consensus State Classification
 * Determines visual state of account for rendering uncommitted frames
 *
 * KISS principle: 3 states (mempool, proposed, committed)
 * Left-wins rule: On simultaneous proposals, RIGHT rolls back
 */

type AccountConsensusView = {
  currentFrame?: { height?: number };
  pendingFrame?: { height?: number };
  mempool?: readonly unknown[];
};

type BilateralState =
  | 'committed'    // Both sides synced
  | 'mempool'      // Local transactions not yet proposed
  | 'proposed'     // Frame sent to peer, awaiting ACK
  | 'conflict';    // Simultaneous proposals detected

interface BilateralVisualizationState {
  state: BilateralState;
  isLeftEntity: boolean;
  shouldRollback: boolean;  // True if this side should rollback in conflict
  pendingHeight: number | null;
  mempoolCount: number;
}

/**
 * Classify bilateral consensus state for ONE side of the account
 * @param myAccount - My view of the bilateral account
 * @param peerCurrentHeight - Peer's committed frame height (from their replica)
 * @param isLeft - Am I the left entity? (for conflict resolution)
 */
export function classifyBilateralState(
  myAccount: AccountConsensusView | undefined,
  peerCurrentHeight: number | undefined,
  isLeft: boolean
): BilateralVisualizationState {
  const myHeight = myAccount?.currentFrame?.height ?? 0;
  const pendingHeight = myAccount?.pendingFrame?.height ?? null;
  const peerHeight = peerCurrentHeight ?? 0;
  const mempoolCount = myAccount?.mempool?.length ?? 0;

  const view = (state: BilateralState): BilateralVisualizationState => ({
    state,
    isLeftEntity: isLeft,
    shouldRollback: state === 'conflict' && !isLeft, // RIGHT rolls back, LEFT wins
    pendingHeight: state === 'conflict' || state === 'proposed' ? pendingHeight : null,
    mempoolCount: state === 'committed' ? 0 : mempoolCount,
  });
  if (pendingHeight === null) return view(mempoolCount > 0 ? 'mempool' : 'committed');
  // Both sides proposed the same height: a deterministic tie-breaker decides.
  if (peerHeight > myHeight && peerHeight === pendingHeight) return view('conflict');
  return view(peerHeight < pendingHeight ? 'proposed' : 'committed');
}

/**
 * Get visual properties for account bar rendering
 */
interface AccountBarVisual {
  glowColor: 'yellow' | 'blue' | 'red' | null;
  glowSide: 'left' | 'right' | 'both' | null;
  glowIntensity: number; // 0.0 to 1.0
  isDashed: boolean;     // True for uncommitted state
  pulseSpeed: number;    // ms per pulse cycle (0 = no pulse)
}

type BarStyle = Omit<AccountBarVisual, 'glowSide'>;
const CONFLICT_BAR: BarStyle = { glowColor: 'red', glowIntensity: 0.8, isDashed: true, pulseSpeed: 500 };
const PROPOSED_BAR: BarStyle = { glowColor: 'yellow', glowIntensity: 0.6, isDashed: true, pulseSpeed: 1000 };
const MEMPOOL_BAR: BarStyle = { glowColor: 'yellow', glowIntensity: 0.2, isDashed: false, pulseSpeed: 2000 };
const COMMITTED_BAR: BarStyle = { glowColor: null, glowIntensity: 0, isDashed: false, pulseSpeed: 0 };

export function getAccountBarVisual(
  leftState: BilateralVisualizationState,
  rightState: BilateralVisualizationState
): AccountBarVisual {
  const left = leftState.state;
  const right = rightState.state;
  if (left === 'conflict' || right === 'conflict') return { ...CONFLICT_BAR, glowSide: 'both' };
  if (left === 'proposed') return { ...PROPOSED_BAR, glowSide: 'left' };
  if (right === 'proposed') return { ...PROPOSED_BAR, glowSide: 'right' };
  if (left === 'mempool') return { ...MEMPOOL_BAR, glowSide: 'left' };
  if (right === 'mempool') return { ...MEMPOOL_BAR, glowSide: 'right' };
  return { ...COMMITTED_BAR, glowSide: null };
}
