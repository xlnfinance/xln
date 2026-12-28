export interface MarginNote {
  tag: string;
  title: string;
  body: string;
}

const GLOSSARY_TERMS: Readonly<Record<string, { title: string; body: string }>> = {
  proofbody: {
    title: 'ProofBody (≤ 176 KiB)',
    body: 'Account data presented to the Court, including token amounts, conditions and each party’s response time. InitialDisputeProof carries the nonce separately.',
  },
  r2c: {
    title: 'ReserveToCollateral (R2C)',
    body: 'Unilateral Depository operation moving free Entity reserve into an Account’s 2-of-2 collateral C (increasing C and ondelta on the right side without peer signature).',
  },
  c2r: {
    title: 'CollateralToReserve (C2R)',
    body: 'Co-signed settlement diff releasing 2-of-2 Account collateral back into an Entity’s unencumbered Depository reserve.',
  },
  batchscratch: {
    title: 'BatchScratch Intra-Batch Netting',
    body: 'Allows temporary intra-batch reserve deficits across ≤ 50 operations when initial token debt is 0, reverting unless every deficit closes at >= 0.',
  },
  hanko: {
    title: 'Hanko Recursive Witness',
    body: 'Compact hierarchical signature proof verifying weighted EOA, ERC-1271, and subsidiary Entity Board quorums in one witness.',
  },
  hashladder: {
    title: 'HashLadder Cross-J Settlement',
    body: 'Step-indexed hash-chain registry enabling atomic partial-fill settlement across independent Jurisdictions (Ethereum ↔ native TRON).',
  },
  'widemath.fill': {
    title: 'WideMath.fill(V, ρ)',
    body: 'Exact unsigned-magnitude quantizer ⌊|V| · ρ / 65535⌋ with sign restored post-floor so Maker and Taker legs agree to the wei.',
  },
  clauseevaluator: {
    title: 'ClauseEvaluator.sol',
    body: 'Stateless on-chain evaluator invoked only during disputed exit to compute Payment, Pull, Swap, and TermLoan shifts inside Allowance bounds.',
  },
  depository: {
    title: 'Depository.sol (J Custody)',
    body: 'Holds Entity reserves, dedicated 2-of-2 Account collateral C, and per-token createdSeq FIFO shortfall queues (_debts).',
  },
  court: {
    title: 'Court.sol (J Dispute Engine)',
    body: 'Verifies Hanko signatures, enforces monotonic (nonce, isLeft) precedence across W_L + W_R, and clamps Clause outputs in Int768.',
  },
  derivedelta: {
    title: 'deriveDelta(delta, isLeft)',
    body: 'Canonical viewer projection splitting raw (collateral, ondelta, offdelta, L_left, L_right) into secured collateral vs unsecured credit slices.',
  },
  _debts: {
    title: 'FIFO Shortfall Queue (_debts)',
    body: 'Per-debtor, per-token on-chain debt queue swept automatically (32 entries/chunk) before any future outbound reserve spend.',
  },
  paybook: {
    title: 'Paybook (Entity Engine)',
    body: 'Coordinates onion-encrypted multi-hop HTLC Payment Clauses across adjacent bilateral Accounts at 0 marginal gas.',
  },
  orderbook: {
    title: 'Orderbook (Entity Engine)',
    body: 'Price-time matching engine coordinating stateless Swap Clauses (same-J) and Pull/HashLadder Clauses (cross-J).',
  },
  lendbook: {
    title: 'Lendbook (Entity Engine)',
    body: 'Coordinates isolated TermLoan Clauses with millisecond integer coupon accrual frozen deterministically at dispute start.',
  },
};

function normalizeTerm(raw: string): string {
  return raw.trim().replace(/\(\)$/, '').replace(/^Depository\./i, '').toLowerCase();
}

export function bindMarginNotes(
  root: HTMLElement,
  onSelect: (note: MarginNote | null) => void,
): () => void {
  const cleanups: Array<() => void> = [];

  for (const code of [...root.querySelectorAll('code')]) {
    if (code.closest('pre')) continue;
    const key = normalizeTerm(code.textContent ?? '');
    const entry = GLOSSARY_TERMS[key];
    if (!entry) continue;
    code.classList.add('has-margin-gloss');
    const show = (): void => onSelect({ tag: 'GLOSSARY', title: entry.title, body: entry.body });
    code.addEventListener('mouseenter', show);
    code.addEventListener('focus', show);
    cleanups.push(() => {
      code.removeEventListener('mouseenter', show);
      code.removeEventListener('focus', show);
    });
  }

  for (const supLink of [...root.querySelectorAll('sup a[href^="#fn-note-"]')]) {
    const href = supLink.getAttribute('href') ?? '';
    const targetId = href.slice(1);
    const targetLi = targetId ? root.querySelector(`#${CSS.escape(targetId)}`) : null;
    if (!targetLi) continue;
    const body = (targetLi.textContent ?? '').replace(/\s*↩\s*$/, '').trim();
    const num = (supLink.textContent ?? '').trim();
    const show = (): void => onSelect({ tag: `SOURCE ${num}`, title: `Reference ${num}`, body });
    supLink.addEventListener('mouseenter', show);
    supLink.addEventListener('focus', show);
    cleanups.push(() => {
      supLink.removeEventListener('mouseenter', show);
      supLink.removeEventListener('focus', show);
    });
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
