/**
 * Binds the mainnet preflight's production health step to the exact candidate under test.
 *
 * Without this the step would pass for any healthy xln.finance stack, including one that still runs an older or
 * a dirty checkout. `prod-health-smoke.ts` already refuses a mismatch when told what to expect; this supplies
 * that expectation from the same committed SHA the gate itself certifies. The orchestrator publishes
 * `codeHash = gitHead` for a clean tree (`readOrchestratorCodeFingerprint`), so both expectations are the SHA,
 * and a `-dirty` deployment can never match.
 */
const CANDIDATE_SHA = /^[0-9a-f]{40}$/;

export const bindHealthToCandidate = (command: string, gitHead: string): string => {
  if (!CANDIDATE_SHA.test(gitHead)) throw new Error(`MAINNET_PREFLIGHT_CANDIDATE_SHA_INVALID:${gitHead}`);
  return [
    `XLN_EXPECTED_GIT_HEAD=${gitHead}`,
    `XLN_EXPECTED_CODE_HASH=${gitHead}`,
    'XLN_REQUIRE_SOURCE_MATCH=1',
    'XLN_REQUIRE_CLEAN_SOURCE=1',
    command,
  ].join(' ');
};
