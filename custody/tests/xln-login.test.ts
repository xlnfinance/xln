import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Wallet } from 'ethers';
import {
  deriveRuntimeSignerAddress,
  deriveRuntimeSignerPrivateKey,
} from '../../core/node/storage/recovery/bundle/seed-identity';
import { CustodyStore } from '../store';
import { XlnLogin } from '../login/xln-login';
import { parseXlnLoginLink, xlnLoginMessage, type XlnLoginRequest } from '../login/xln-login-message';

const origin = 'https://localhost:31415';
const walletOrigin = 'https://127.0.0.1:31416';
const walletUrl = walletOrigin + '/ui/';
const owner = Wallet.createRandom();
const runtimeId = owner.address.toLowerCase();
const stores: CustodyStore[] = [];
afterEach(() => {
  setSystemTime();
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const store = new CustodyStore(':memory:');
  stores.push(store);
  const checkDestination = async ({ address }: { address: string }) => {
    if (address === 'bc1qtypo') throw new Error('INVALID_DESTINATION');
  };
  const login = new XlnLogin(store, { origin, walletUrl, secure: true, checkDestination });
  const call = async (path: string, body: object, cookie = '', from = origin, address = 'loopback') => {
    const request = new Request(origin + path, {
      method: 'POST',
      headers: { origin: from, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const response = await login.handle(request, address);
    if (!response) throw new Error('Expected a login response');
    return response;
  };
  const me = (cookie: string) => login.session(new Request(origin + '/api/me', { headers: { cookie } }));
  const start = async () => {
    const response = await call('/api/login/start', {});
    expect(response.status).toBe(200);
    const started = (await response.json()) as { id: string; expiresAt: number; walletUrl: string };
    const pending = cookieFor(response, '__Host-xln_bridge_31415_pending');
    const read = await call('/api/login/request', { id: started.id }, '', walletOrigin);
    expect(read.headers.get('access-control-allow-origin')).toBe(walletOrigin);
    const request = (await read.json()) as XlnLoginRequest;
    expect(request).toEqual({ id: started.id, expiresAt: started.expiresAt, origin, walletOrigin });
    return { pending, request, walletLink: new URL(started.walletUrl) };
  };
  const proof = async (request: XlnLoginRequest, decision: 'approved' | 'denied' = 'approved') => ({
    id: request.id,
    decision,
    runtimeId,
    signature: await owner.signMessage(xlnLoginMessage(request, runtimeId, decision)),
  });
  const decision = (body: object) => call('/api/login/decision', body, '', walletOrigin);
  const approve = async (body: object) => {
    const response = await decision(body);
    expect(response.ok).toBe(true);
    const { code } = (await response.json()) as { code: string };
    expect(code).toMatch(/^\d{6}$/);
    return code;
  };
  const poll = (id: string, cookie: string) => call('/api/login/status', { id }, cookie);
  const finish = (id: string, code: string, cookie: string) => call('/api/login/finish', { id, code }, cookie);
  return { store, start, me, login, call, poll, finish, proof, decision, approve };
}

function cookieFor(response: Response, name: string): string {
  const entry = response.headers.getSetCookie().find(item => item.startsWith(name + '='));
  expect(entry).toContain('HttpOnly');
  expect(entry).toContain('Secure');
  expect(entry).toContain('SameSite=Strict');
  return entry?.split(';')[0] ?? '';
}

describe('Login with XLN', () => {
  test('the link opens the wallet and the code completes the login only in the initiating browser, once', async () => {
    const { start, me, poll, finish, decision, approve, proof } = fixture();
    const { pending, request, walletLink } = await start();
    const { id } = request;
    expect(walletLink.origin + walletLink.pathname).toBe(walletUrl);
    expect(walletLink.search).toBe('');
    expect(walletLink.hash).toBe('#xln-login?' + new URLSearchParams({ bridge: origin, id }));
    expect(parseXlnLoginLink(walletLink.hash, walletLink.origin)).toEqual({ bridge: origin, id });
    expect(me(pending)).toBeNull();
    expect(await (await poll(id, pending)).json()).toEqual({ status: 'pending' });
    const approval = await proof(request);
    const code = await approve(approval);
    expect((await poll(id, '')).status).toBe(403);
    expect((await finish(id, code, '')).status).toBe(403);
    expect((await decision(approval)).status).toBe(409);
    const finished = await finish(id, code, pending);
    expect(finished.ok).toBe(true);
    expect(me(cookieFor(finished, '__Host-xln_bridge_31415'))?.userId).toBeTruthy();
    expect((await finish(id, code, pending)).status).toBe(410);
    expect(await (await poll(id, pending)).json()).toEqual({ status: 'expired' });
  });

  test('a victim who approves a forwarded link does not log in the attacker who started it', async () => {
    const { start, poll, finish, approve, proof } = fixture();
    const { request, pending } = await start();
    const { id } = request;
    expect((await finish(id, '000000', pending)).status).toBe(409);
    const code = await approve(await proof(request));
    const status = await poll(id, pending);
    // The attacker learns that the victim approved, but neither the code nor a session.
    expect(await status.json()).toEqual({ status: 'approved' });
    expect(status.headers.has('set-cookie')).toBe(false);
    const wrong = code === '000000' ? '000001' : '000000';
    for (let attempt = 0; attempt < 5; attempt++) {
      const guess = await finish(id, wrong, pending);
      expect(guess.status).toBe(403);
      expect(guess.headers.has('set-cookie')).toBe(false);
    }
    expect((await finish(id, code, pending)).status).toBe(410);
  });

  test('the active receiving entity is part of wallet consent and follows only the resulting session', async () => {
    const { start, poll, finish, decision, approve, me, proof, login, call } = fixture();
    const first = '0x' + '1'.repeat(64);
    const second = '0x' + '2'.repeat(64);
    const open = async (entityId: string, other: string) => {
      const { request, pending } = await start();
      const message = xlnLoginMessage(request, runtimeId, 'approved', entityId);
      expect(message).toContain('Receive in XLN: ' + entityId);
      const signed = { id: request.id, runtimeId, decision: 'approved', signature: await owner.signMessage(message) };
      expect((await decision({ ...signed, entityId: other })).status).toBe(403);
      expect((await decision(signed)).status).toBe(403);
      expect(await (await poll(request.id, pending)).json()).toEqual({ status: 'pending' });
      const code = await approve({ ...signed, entityId });
      const cookie = cookieFor(await finish(request.id, code, pending), '__Host-xln_bridge_31415');
      expect(me(cookie)?.entityId).toBe(entityId);
      return cookie;
    };
    const previous = await open(first, second);
    const userId = me(previous)?.userId;
    const current = await open(second, first);
    expect(me(previous)).toBeNull();
    expect(me(current)?.userId).toBe(userId);
    // The first browser learns why it is signed out. An own logout needs no explanation.
    const replaced = (cookie: string) => login.replaced(new Request(origin + '/api/session', { headers: { cookie } }));
    expect([replaced(previous), replaced(current), replaced('')]).toEqual([true, false, false]);
    const { request, pending } = await start();
    const code = await approve(await proof(request));
    const next = cookieFor(await finish(request.id, code, pending), '__Host-xln_bridge_31415');
    expect(me(next)?.userId).toBe(userId);
    expect(me(next)?.entityId).toBeUndefined();
    await call('/api/logout', {}, next);
    expect([me(next), replaced(next)]).toEqual([null, false]);
  });

  test('a session alone cannot allow a withdrawal address: only the wallet that owns the account can', async () => {
    const { start, call, decision, approve, finish, poll, me, proof, store } = fixture();
    const address = { network: 'BTC', address: 'bc1qthief', memo: '' };
    expect((await call('/api/login/start', { destination: address })).status).toBe(401);
    const first = await start();
    const code = await approve(await proof(first.request));
    const cookie = cookieFor(await finish(first.request.id, code, first.pending), '__Host-xln_bridge_31415');
    const userId = me(cookie)!.userId;

    const refused = await call('/api/login/start', { destination: { ...address, address: 'bc1qtypo' } }, cookie);
    expect([refused.status, await refused.json()]).toEqual([400, { error: 'INVALID_DESTINATION' }]);
    const wanted = await call('/api/login/start', { destination: address }, cookie);
    const { id } = (await wanted.json()) as { id: string };
    const pending = cookieFor(wanted, '__Host-xln_bridge_31415_pending');
    const request = (await (await call('/api/login/request', { id }, '', walletOrigin)).json()) as XlnLoginRequest;
    expect(request.destination).toEqual({ owner: runtimeId, ...address });
    const message = xlnLoginMessage(request, runtimeId, 'approved');
    expect(message).toContain('Network: BTC\nAddress: bc1qthief');

    // Neither the thief's own wallet, nor a login signature, nor the approval of another address is accepted.
    const thief = Wallet.createRandom();
    const other = thief.address.toLowerCase();
    const signedBy = async (signer: { signMessage(text: string): Promise<string> }, by: string, text: string) =>
      (await decision({ id, decision: 'approved', runtimeId: by, signature: await signer.signMessage(text) })).status;
    expect(await signedBy(thief, other, xlnLoginMessage(request, other, 'approved'))).toBe(403);
    const { destination: _, ...login } = request;
    expect(await signedBy(owner, runtimeId, xlnLoginMessage(login, runtimeId, 'approved'))).toBe(403);
    const swapped = { ...request, destination: { ...request.destination!, address: 'bc1qfriend' } };
    expect(await signedBy(owner, runtimeId, xlnLoginMessage(swapped, runtimeId, 'approved'))).toBe(403);
    expect(store.destinationApproved(userId, address)).toBe(false);

    const allowed = await decision(await proof(request));
    // The approval opens no session, so there is no code to finish a login with.
    expect(await allowed.json()).toEqual({ status: 'approved' });
    expect(await (await poll(id, pending)).json()).toEqual({ status: 'approved' });
    const finished = await call('/api/login/finish', { id }, pending);
    expect(finished.status).toBe(409);
    expect(finished.headers.has('set-cookie')).toBe(false);
    expect(store.destinationApproved(userId, address)).toBe(true);
    expect(store.destinationApproved(userId, { ...address, memo: '7' })).toBe(false);
    const again = await call('/api/login/start', { destination: address }, cookie);
    expect(await again.json()).toEqual({ approved: true });
  });

  test('a throwaway demo runtime uses the same index-zero owner as the Learn gate', async () => {
    const { start, finish, approve, me } = fixture();
    const { request, pending } = await start();
    const seed = Wallet.createRandom().mnemonic?.phrase;
    if (!seed) throw new Error('Expected a demo mnemonic');
    const demo = deriveRuntimeSignerAddress(seed, 0);
    const signer = new Wallet(deriveRuntimeSignerPrivateKey(seed, 0));
    const signature = await signer.signMessage(xlnLoginMessage(request, demo, 'approved'));
    const code = await approve({ id: request.id, decision: 'approved', runtimeId: demo, signature });
    const cookie = cookieFor(await finish(request.id, code, pending), '__Host-xln_bridge_31415');
    expect(me(cookie)?.userId).toBeTruthy();
  });

  test('wallet accepts its configured HTTPS origin or two loopback URLs with the same protocol', () => {
    const production = 'https://bridge.xln.finance';
    const wallet = 'https://xln.finance';
    const local = 'http://127.0.0.1:8087';
    const id = 'a'.repeat(64);
    const link = (bridge: string) => '#xln-login?' + new URLSearchParams({ bridge, id });
    expect(parseXlnLoginLink(link(production), wallet)).toEqual({ bridge: production, id });
    expect(parseXlnLoginLink(link(local), 'http://localhost:5183')).toEqual({ bridge: local, id });
    expect(parseXlnLoginLink(link(origin), walletOrigin)).toEqual({ bridge: origin, id });
    expect(() => parseXlnLoginLink(link(local), walletOrigin)).toThrow();
    expect(() => parseXlnLoginLink(link(origin), wallet)).toThrow();
    expect(() => parseXlnLoginLink(link(production + '/ui'), wallet)).toThrow();
    expect(() => parseXlnLoginLink(link('https://example.org'), wallet)).toThrow();
    expect(() => parseXlnLoginLink(link(production) + '&id=1', wallet)).toThrow();
    expect(parseXlnLoginLink(link('https://staging.example.org'), wallet, 'https://staging.example.org').id).toBe(id);
  });

  test('logout keeps the account identity, while browser sessions expire on the server', async () => {
    const { start, approve, proof, me, finish, call } = fixture();
    const open = async () => {
      const { request, pending } = await start();
      const code = await approve(await proof(request));
      return cookieFor(await finish(request.id, code, pending), '__Host-xln_bridge_31415');
    };
    const first = await open();
    const user = me(first)?.userId;
    expect(user).toBeTruthy();
    expect((await call('/api/logout', {}, first)).ok).toBe(true);
    expect(me(first)).toBeNull();
    const second = await open();
    expect(second).not.toBe(first);
    expect(me(second)?.userId).toBe(user);
    setSystemTime(Date.now() + 9 * 60 * 60 * 1000);
    expect(me(second)).toBeNull();
  });

  test('the wallet explicitly declines and the browser receives no session', async () => {
    const { start, poll, me, decision, proof } = fixture();
    const { request, pending } = await start();
    const declined = await proof(request, 'denied');
    expect((await decision({ ...declined, decision: 'approved' })).status).toBe(403);
    expect((await decision(declined)).ok).toBe(true);
    const result = await poll(request.id, pending);
    expect(await result.json()).toEqual({ status: 'denied' });
    expect(result.headers.getSetCookie().some(item => item.startsWith('__Host-xln_bridge_31415='))).toBe(false);
    expect(me(pending)).toBeNull();
  });

  test('the approval binds the exact request, expiry, bridge and wallet identity', async () => {
    const { start, decision, proof, poll } = fixture();
    const { request, pending } = await start();
    const approval = await proof(request);
    expect((await decision({ ...approval, runtimeId: Wallet.createRandom().address.toLowerCase() })).status).toBe(403);
    expect((await decision(await proof({ ...request, expiresAt: request.expiresAt + 1 }))).status).toBe(403);
    expect((await decision(await proof({ ...request, origin: 'https://example.org' }))).status).toBe(403);
    expect((await decision(await proof({ ...request, walletOrigin: 'https://example.org' }))).status).toBe(403);
    expect(await (await poll(request.id, pending)).json()).toEqual({ status: 'pending' });
    setSystemTime(request.expiresAt + 1);
    expect((await decision(approval)).status).toBe(410);
    expect(await (await poll(request.id, pending)).json()).toEqual({ status: 'expired' });
  });

  test('only the two wallet calls allow cross-origin consent requests', async () => {
    const { login, call } = fixture();
    const preflight = await login.handle(
      new Request(origin + '/api/login/decision', { method: 'OPTIONS', headers: { origin: walletOrigin } }),
      'loopback',
    );
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get('access-control-allow-origin')).toBe(walletOrigin);
    expect(preflight?.headers.has('access-control-allow-credentials')).toBe(false);
    expect((await call('/api/login/start', {}, '', walletOrigin)).status).toBe(403);
    expect((await call('/api/login/request', {}, '', origin)).status).toBe(403);
    expect(await login.handle(new Request(origin + '/api/me'), 'loopback')).toBeNull();
  });

  test('a flood of logins from many addresses neither refuses another person nor pushes out his login', async () => {
    const { start, call, poll } = fixture();
    const { request, pending } = await start();
    const flood = async (host: number) => (await call('/api/login/start', {}, '', origin, `192.0.2.${host}`)).status;
    for (let round = 0; round < 12; round++) for (let host = 0; host < 200; host++) expect(await flood(host)).toBe(200);
    expect(await flood(0)).toBe(429);
    expect(await (await poll(request.id, pending)).json()).toEqual({ status: 'pending' });
    const later = await start();
    expect(await (await poll(later.request.id, later.pending)).json()).toEqual({ status: 'pending' });
  });

  test('a pending approval is cancelled on logout and cannot be completed after its deadline', async () => {
    const { start, call, decision, approve, finish, proof, poll } = fixture();
    const first = await start();
    await call('/api/logout', {}, first.pending);
    expect((await decision(await proof(first.request))).status).toBe(410);
    const { request, pending } = await start();
    const code = await approve(await proof(request));
    setSystemTime(request.expiresAt + 1);
    expect((await finish(request.id, code, pending)).status).toBe(410);
    expect(await (await poll(request.id, pending)).json()).toEqual({ status: 'expired' });
  });
});
