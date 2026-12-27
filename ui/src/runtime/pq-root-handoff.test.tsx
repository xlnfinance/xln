import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { prepareDom } from '../testing/dom';
import { useApp } from './store';
import type { RuntimeRecoveryCandidate } from './restore';

function makeCandidate(
  id: string,
  runtimeHeight: number,
  accounts: ReadonlyArray<readonly [string, number]>,
  source: 'tower' | 'file' = 'tower',
): RuntimeRecoveryCandidate {
  const tipBundle = {
    checkpoint: {
      eReplicas: [
        [
          '0x01',
          {
            state: {
              core: { height: 1, config: { validators: ['0x01', '0x02'] } },
              accounts: accounts.map(([cp, h]) => [cp, { currentHeight: h }]),
            },
          },
        ],
      ],
    },
  };
  return {
    id,
    source,
    runtimeHeight,
    createdAt: 1_700_000_000_000 + runtimeHeight,
    runtimeId: '0x01',
    tipBundle,
    bundles: [tipBundle],
    metadataBundle: { signers: ['0x01'] },
  } as unknown as RuntimeRecoveryCandidate;
}

test('setSessionPqRoot rejects 32 zero bytes and stores non-zero root copy', () => {
  prepareDom();
  const zeros = new Uint8Array(32);
  expect(() => useApp.getState().setSessionPqRoot('vault-zero', zeros)).toThrow('SESSION_PQ_ROOT_ZERO');

  const root = new Uint8Array(32);
  root[0] = 7;
  root[31] = 42;
  useApp.getState().setSessionPqRoot('vault-ok', root);
  root.fill(0);
  const stored = useApp.getState().sessionPqRoots['vault-ok'];
  expect(stored?.[0]).toBe(7);
  expect(stored?.[31]).toBe(42);
  useApp.getState().clearSessionPqRoot('vault-ok');
});

test('runWithIsolatedPqRoot preserves boot copy across Gate unmount and keeps source across retryable failure', async () => {
  prepareDom();
  const { runWithIsolatedPqRoot } = await import('../screens/Gate');

  // Counterexample A: unmount zeros sourcePqRoot before async boot returns.
  const sourceA = new Uint8Array(32).fill(9);
  let attemptRefA: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  await runWithIsolatedPqRoot(sourceA, true, async (attemptPqRoot, markCommitted) => {
    if (attemptPqRoot) attemptRefA = attemptPqRoot;
    await Promise.resolve();
    sourceA.fill(0); // Simulates React unmount cleanup on setBooting(false)
    markCommitted();
    if (attemptPqRoot) useApp.getState().setSessionPqRoot('vault-a', attemptPqRoot);
  });
  expect(useApp.getState().sessionPqRoots['vault-a']?.[0]).toBe(9);
  expect(attemptRefA.length).toBe(32);
  expect(attemptRefA.every(b => b === 0)).toBe(true);
  expect(sourceA.every(b => b === 0)).toBe(true);
  useApp.getState().clearSessionPqRoot('vault-a');

  // Counterexample B: first attempt fails before commit (e.g. tower unreachable), second retry succeeds.
  const sourceB = new Uint8Array(32).fill(5);
  let firstAttemptRef: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  await runWithIsolatedPqRoot(sourceB, true, async attemptPqRoot => {
    if (attemptPqRoot) firstAttemptRef = attemptPqRoot;
    // Early return before markCommitted
  });
  expect(firstAttemptRef.length).toBe(32);
  expect(firstAttemptRef.every(b => b === 0)).toBe(true);
  expect(sourceB.every(b => b === 5)).toBe(true);

  await runWithIsolatedPqRoot(sourceB, true, async (attemptPqRoot, markCommitted) => {
    markCommitted();
    if (attemptPqRoot) useApp.getState().setSessionPqRoot('vault-b', attemptPqRoot);
  });
  expect(useApp.getState().sessionPqRoots['vault-b']?.[0]).toBe(5);
  expect(sourceB.every(b => b === 0)).toBe(true);
  useApp.getState().clearSessionPqRoot('vault-b');
});

test('CopyChoice drops strictly covered copies even at higher runtimeHeight and uses neutral labels when split', async () => {
  prepareDom();
  const { CopyChoice, rankCopyChoices } = await import('../components/gate/CopyChoice');
  const newerLowHeight = makeCandidate('x', 1, [['a', 10]]);
  const coveredHighHeight = makeCandidate('y', 10, [['a', 5]]);
  const splitBranch = makeCandidate('z', 5, [['b', 2]]);
  const ranked = rankCopyChoices([coveredHighHeight, splitBranch, newerLowHeight]);
  expect(ranked.sorted.map(c => c.id)).toEqual(['z', 'x']);
  expect(ranked.diverged).toBe(true);

  const html = renderToStaticMarkup(
    <CopyChoice copies={[coveredHighHeight, splitBranch, newerLowHeight]} doubt={null} answer={() => {}} onBack={() => {}} />,
  );
  expect(html).toContain('Choose which backup to restore');
  expect(html).not.toContain('Newest backup');
  expect(html).not.toContain('Restore newest backup');
});

test('CopyChoice retains a strictly covered user file beside a newer tower copy and hides Start fresh', async () => {
  prepareDom();
  const { CopyChoice, rankCopyChoices } = await import('../components/gate/CopyChoice');
  const oldFile = makeCandidate('file-old', 2, [['a', 2]], 'file');
  const newerTower = makeCandidate('tower-new', 10, [['a', 10]], 'tower');
  const ranked = rankCopyChoices([oldFile, newerTower]);
  expect(ranked.sorted.map(c => c.id)).toEqual(['tower-new', 'file-old']);
  expect(ranked.diverged).toBe(false);

  const html = renderToStaticMarkup(
    <CopyChoice copies={[oldFile, newerTower]} doubt={null} answer={() => {}} onBack={() => {}} />,
  );
  expect(html).toContain('The tower keeps a newer copy');
  expect(html).toContain('Restore my file');
  expect(html).toContain('Restore newest backup');
  expect(html).not.toContain('Start a fresh Runtime with these keys');
});

test('CopyChoice breaks ties on equal copies by runtimeHeight instead of input order', async () => {
  const { rankCopyChoices } = await import('../components/gate/CopyChoice');
  const eqLow = makeCandidate('eq-1', 1, [['a', 5]], 'tower');
  const eqHigh = makeCandidate('eq-9', 9, [['a', 5]], 'tower');
  expect(rankCopyChoices([eqLow, eqHigh]).sorted.map(c => c.id)).toEqual(['eq-9', 'eq-1']);
});
