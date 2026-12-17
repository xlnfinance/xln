import { expect, test } from 'bun:test';
import { ProfileAuthorityUnavailableError } from '../../../node/network/relay/profile-authority-error';
import { selectManagedProfileAuthority, verifyDuringHubStartup } from '../../../node/orchestrator/hub/node/profile-verifier';

const hub = (name: string, engine: 'rust' | 'typescript', ok: boolean) => ({
  name, engine, proc: { exitCode: null, signalCode: null }, lastHealth: { ok },
});

test('relay admission can bootstrap H2 and H3 before the mesh is ready with a native H1', () => {
  const h1 = hub('H1', 'rust', true);
  const h2 = hub('H2', 'typescript', false);
  const h3 = hub('H3', 'typescript', false);
  expect(selectManagedProfileAuthority([h1, h2, h3])).toBe(h2);
  expect(selectManagedProfileAuthority([h1, { ...h2, proc: null }, h3])).toBe(h3);
  expect(selectManagedProfileAuthority([{ ...h1, lastHealth: null }, h2, h3])).toBe(h2);
});

test('a healthy managed TS registry keeps priority in configured mesh order', () => {
  const h1 = hub('H1', 'typescript', true);
  const h2 = hub('H2', 'typescript', true);
  expect(selectManagedProfileAuthority([h1, h2])).toBe(h1);
  expect(selectManagedProfileAuthority([{ ...h1, lastHealth: { ok: false } }, h2])).toBe(h2);
});

// The relay counts any other error as a malformed profile.
test('relay rejects profiles when no managed verifier is available', () => {
  const native = hub('H1', 'rust', true);
  const ts = hub('H2', 'typescript', true);
  expect(() => selectManagedProfileAuthority([native])).toThrow(ProfileAuthorityUnavailableError);
  for (const unavailable of [
    { ...ts, proc: null },
    { ...ts, proc: { exitCode: 0, signalCode: null } },
    { ...ts, proc: { exitCode: null, signalCode: 'SIGTERM' as const } },
    { ...ts, lastHealth: { ok: true, runtime: { halted: true } } },
  ]) {
    expect(() => selectManagedProfileAuthority([native, unavailable])).toThrow(ProfileAuthorityUnavailableError);
  }
});

test('a wallet announcing before a verifier is listening gets the actual verdict after startup', async () => {
  const hubs: ReturnType<typeof hub>[] = [];
  const next = hub('H2', 'typescript', false);
  const observed: string[] = [];
  const verdict = { valid: false, reason: 'invalid signature' };
  const pending = verifyDuringHubStartup(async () => {
    const authority = selectManagedProfileAuthority(hubs);
    observed.push(authority.name);
    return verdict;
  }, () => true);
  expect(observed).toEqual([]);
  hubs.push(next);
  expect(await pending).toBe(verdict);
  expect(observed).toEqual(['H2']);
});

test('a verifier response error or an outage outside startup is final', async () => {
  for (const [err, starting] of [
    [new Error('CONTROL_PROFILE_VERIFICATION_INVALID'), true],
    [new ProfileAuthorityUnavailableError('H1', 'ECONNREFUSED', new Error()), false],
  ] as const) {
    let tries = 0;
    await expect(verifyDuringHubStartup(async () => {
      tries++;
      throw err;
    }, () => starting)).rejects.toBe(err);
    expect(tries).toBe(1);
  }
});
