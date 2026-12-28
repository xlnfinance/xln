/**
 * The whole life of an own network, only through the commands a person types, from an empty folder: start the
 * network, deploy the contracts, start a hub on it, open an Account from the wallet, pay, run a watchtower, add
 * an authority, stop everything, start it again and find the same balance. Nothing is left running.
 */
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { hexlify, randomBytes } from 'ethers';
import { XLNC_NETWORK_IDS } from '../../core/jurisdiction/adapter/chain-ids';
import { fields, requireFact } from './sync/catch-up-proof';

const name = `proof-${hexlify(randomBytes(3)).slice(2)}`;
const chainId = randomInt(XLNC_NETWORK_IDS.first, XLNC_NETWORK_IDS.last + 1);
const home = await mkdtemp(join(tmpdir(), 'xln-network-proof-'));
const root = join(home, 'networks', name);
const secrets = [hexlify(randomBytes(12)), hexlify(randomBytes(12))] as const;
const [passphrase, ownerPassword] = secrets;
const towerKey = hexlify(randomBytes(32));
const started = performance.now();
let printed = '';

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? done(address.port) : fail(new Error('PORT'))));
    });
  });
const [hubPort, towerPort] = [await freePort(), await freePort()];
const api = `http://127.0.0.1:${hubPort}`;
const env = {
  ...process.env,
  XLN_HOME: home,
  XLN_API_BASE: api,
  XLN_PASSPHRASE: passphrase,
  XLNFINANCE_PORT: String(hubPort),
  XLNFINANCE_STATE_DIR: join(home, 'hub'),
};
const own = { XLN_JURISDICTIONS_PATH: join(root, 'jurisdictions.json') };
const LAUNCHER = 'packages/npm/xlnfinance/bin/xln.js';

const stage = (text: string) => console.log(`[${((performance.now() - started) / 1000).toFixed(0)} s] ${text}`);
type Answers = readonly (readonly [prompt: string, answer: string])[];

async function command(args: string[], answers: Answers = []): Promise<{ code: number; text: string }> {
  const child = Bun.spawn([process.execPath, ...args], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  let out = '';
  let answered = 0;
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      out += decoder.decode(chunk, { stream: true });
      const next = answers[answered];
      if (next && out.includes(next[0])) {
        answered++;
        child.stdin.write(`${next[1]}\n`);
        await child.stdin.flush();
      }
    }
  })();
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited, reading]);
  await child.stdin.end();
  printed += out + err;
  return { code, text: out + err };
}
async function run(args: string[], options: { answers?: Answers; quiet?: boolean } = {}): Promise<string> {
  const { code, text } = await command(args, options.answers);
  stage(`$ bun ${args.join(' ')}`);
  // A failed quiet command may have shown its secret already, so only its last line is repeated.
  if (!options.quiet) console.log(text.trimEnd());
  else if (code !== 0) console.log(text.trimEnd().split('\n').at(-1));
  requireFact(code === 0, `PROOF_COMMAND: ${args.slice(0, 3).join(' ')}`);
  return text;
}
const network = (...args: string[]) => run(['run', 'jurisdiction', ...args]);
const hub = (...args: string[]) => run([LAUNCHER, 'hub', ...args]);
const wallet = (...args: string[]) => run(['cli/xln.ts', ...args]);

async function until(done: () => Promise<boolean>, label: string, seconds = 60): Promise<void> {
  const deadline = performance.now() + seconds * 1000;
  while (!(await done())) {
    requireFact(performance.now() < deadline, `PROOF_TIMEOUT: ${label}`);
    await Bun.sleep(500);
  }
  stage(label);
}
const answers = (url: string) =>
  fetch(url).then(
    response => response.ok,
    () => false,
  );

const services = new Map<string, ReturnType<typeof Bun.spawn>>();
/** A person keeps each of these open in a terminal of its own. */
function service(label: string, args: string[], extra: Record<string, string>): void {
  const log = Bun.file(join(home, `${label}.log`));
  services.set(label, Bun.spawn([process.execPath, ...args], { env: { ...env, ...extra }, stdout: log, stderr: log }));
}
async function stopServices(): Promise<void> {
  for (const [label, child] of [...services].reverse()) {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    await child.exited;
    clearTimeout(timer);
    services.delete(label);
  }
}

const liveNodes = (): number[] =>
  Bun.spawnSync(['ps', '-axww', '-o', 'pid=,command='])
    .stdout.toString()
    .split('\n')
    .filter(row => row.includes(`--data-path=${home}`))
    .map(row => Number(row.trim().split(/\s+/)[0]));
// The nodes outlive the command that starts them, so a proof that is cut short must stop them itself.
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    for (const pid of liveNodes()) process.kill(pid, 'SIGTERM');
    for (const child of services.values()) child.kill('SIGTERM');
    process.exit(1);
  });

/** No key may be readable by others or appear in anything a command printed. */
async function assertKeysPrivate(authorities: number): Promise<void> {
  const files = [join(root, 'wallet.key')];
  for (let i = 1; i <= authorities; i++) files.push(join(root, `validator-${i}`, 'key'));
  for (const file of files) {
    requireFact(((await stat(file)).mode & 0o777) === 0o600, `PROOF_KEY_MODE: ${file}`);
    const key = (await Bun.file(file).text()).trim().replace(/^0x/, '');
    requireFact(key.length === 64 && !printed.toLowerCase().includes(key.toLowerCase()), 'PROOF_KEY_PRINTED');
  }
  requireFact(![...secrets, towerKey].some(secret => printed.includes(secret)), 'PROOF_SECRET_PRINTED');
}

const entityIn = (text: string, pattern: RegExp): string => {
  const id = pattern.exec(text)?.[1];
  requireFact(id, 'PROOF_ENTITY');
  return id.toLowerCase();
};
const startHub = async () => {
  service('hub', ['ops/deploy/hub-in-a-box/start-hub.js'], {
    ...own,
    XLN_RELAY_URL: `ws://127.0.0.1:${hubPort}/relay`,
  });
  await until(async () => (await command([LAUNCHER, 'status'])).text.includes('runtime ready'), 'the hub answers');
};
const startWallet = async () => {
  service('wallet', ['cli/xln.ts', 'daemon'], {});
  await until(async () => (await readdir(home)).includes('daemon.sock'), 'the wallet is open');
};
const startTower = async () => {
  service('tower', ['core/node/watchtower/standalone-server.ts', '--host', '127.0.0.1', '--port', String(towerPort)], {
    ...own,
    XLN_WATCHTOWER_DB_PATH: join(home, 'tower'),
    XLN_WATCHTOWER_ENABLE_LAST_RESORT: '1',
    XLN_WATCHTOWER_PRIVATE_KEY: towerKey,
    XLN_WATCHTOWER_ALLOWED_RPC_URLS: rpc,
    XLN_WATCHTOWER_FEE_RPCS: `${chainId}=${rpc}`,
  });
  await until(
    () =>
      fetch(`http://127.0.0.1:${towerPort}/healthz`).then(
        () => true,
        () => false,
      ),
    'the tower answers',
  );
};
/** What the person can send, as the wallet shows it. */
const canPay = async () => /USDC .*out=([\d.,]+)/.exec((await command(['cli/xln.ts', 'status'])).text)?.[1];
const shows = (amount: string, label: string) => until(async () => (await canPay()) === amount, label);
let rpc = '';

try {
  await network('new', name, '--chain-id', String(chainId), '--validators', '4', '--block-seconds', '1');
  const again = await command(['run', 'jurisdiction', 'new', `${name}-2`, '--chain-id', String(chainId)]);
  requireFact(again.code === 1 && again.text.includes('XLNC_CHAIN_ID_TAKEN'), 'PROOF_DUPLICATE_ID');
  requireFact((await readdir(join(home, 'networks'))).join() === name, 'PROOF_DUPLICATE_FILES');
  rpc = String(fields(fields(fields(await Bun.file(own.XLN_JURISDICTIONS_PATH).json())['jurisdictions'])[name])['rpc']);
  await network('test-tokens', name);

  await startHub();
  const owner = await run([LAUNCHER, 'hub', '--derive-cli'], {
    answers: [
      ['username: ', 'owner'],
      ['password: ', ownerPassword],
    ],
  });
  const hubId = entityIn(owner, /^Entity (0x[0-9a-f]{64})/m);
  await network('fund', name, hubId, '1000');
  await until(
    async () => (await command([LAUNCHER, 'hub', 'status'])).text.includes('token #1 = '),
    'the hub sees its reserve',
  );
  await hub('register', hubId, 'Proof hub', '--first');

  // The new wallet prints its recovery words once, so its output stays out of this log.
  await run(['cli/xln.ts', 'onboard', '--mode', 'demo'], { quiet: true });
  await startWallet();
  const person = entityIn(await wallet('receive'), /entity:\s*(0x[0-9a-f]{64})/i);
  await wallet('hubs');
  await wallet('open', hubId);
  await network('fund', name, person, '10', '--account', hubId);
  await shows('10', 'the wallet can pay 10 USDC');
  await wallet('pay', hubId, '2.5');
  await shows('7.5', 'the wallet paid 2.5 USDC');

  await startTower();
  const health = async () => fields(await (await fetch(`http://127.0.0.1:${towerPort}/healthz`)).json());
  const towerAddress = String((await health())['signerAddress']);
  requireFact(!(await answers(`http://127.0.0.1:${towerPort}/healthz`)), 'PROOF_TOWER_WITHOUT_COINS');
  await network('fund', name, towerAddress, '1');
  await until(() => answers(`http://127.0.0.1:${towerPort}/healthz`), 'the tower can pay for its answers', 90);

  const five = await network('add-authority', name);
  requireFact(five.includes('5 authorities sign, 4 are enough'), 'PROOF_FIVE');
  await wallet('pay', hubId, '0.5');
  await shows('7', 'the wallet paid 0.5 USDC after the vote');

  await stopServices();
  await network('stop', name);
  requireFact(liveNodes().length === 0, 'PROOF_STILL_RUNNING');
  await network('start', name);
  requireFact((await network('show', name)).includes('5 authorities sign'), 'PROOF_RESTART');
  await startHub();
  await startWallet();
  await shows('7', 'the same balance after the restart');
  requireFact((await hub('status', hubId)).includes('"Proof hub"'), 'PROOF_HUB_RESTART');
  await wallet('pay', hubId, '1');
  await shows('6', 'the wallet pays again');
  await assertKeysPrivate(5);
} finally {
  await stopServices();
  if (liveNodes().length) await command(['run', 'jurisdiction', 'stop', name]);
  requireFact(liveNodes().length === 0, `PROOF_LEFT_RUNNING: ${home}`);
}
// A failed run keeps its files: the logs say why.
await rm(home, { recursive: true });
stage('PROOF_OK: nothing is left running');
process.exit(0);
