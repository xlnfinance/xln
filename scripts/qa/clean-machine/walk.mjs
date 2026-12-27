/** What the person sees and clicks, at 1440. usage: walk.mjs owner|pay|again <link of the launcher> */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const { chromium } = createRequire('/tools/')('playwright');
const [, , part, link] = process.argv;
const NOTE = `${process.env.HOME}/balance.txt`;
const LOG = `${process.env.HOME}/.local/state/xlnfinance/testnet/xln.log`;
const options = {
  viewport: { width: 1440, height: 900 },
  ignoreHTTPSErrors: Boolean(process.env.XLN_PROOF_STAND),
  args: ['--disable-dev-shm-usage', ...(process.env.XLN_PROOF_STAND ? ['--ignore-certificate-errors'] : [])],
};
const own = await chromium.launchPersistentContext(`${process.env.HOME}/browser`, options);
const page = await own.newPage();
page.setDefaultTimeout(60_000);
let pictures = readdirSync('/out').filter(name => name.endsWith('.png')).length;
const picture = async (of, name) => of.screenshot({ path: `/out/${String(++pictures).padStart(2, '0')}-${name}.png` });
const see = (of, id) => of.getByTestId(id).locator('visible=true').first();
const REFUSAL = '[role="alert"]:not([data-testid="asset-snapshot-status"], [data-testid="gas-warning"])';

const step = async (title, body) => {
  const started = Date.now();
  try {
    const result = await body();
    console.log(`  ok  ${title} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return result;
  } catch (error) {
    const pages = own.pages().concat(friendPage ?? []);
    for (const open of pages) {
      await open.getByText('Details', { exact: true }).first().click({ timeout: 1_000 }).catch(() => undefined);
      await picture(open, 'failed').catch(() => undefined);
      console.log(`  on the screen: ${(await open.locator('body').innerText().catch(() => 'nothing')).replace(/\s+/g, ' ').slice(0, 900)}`);
    }
    console.log(`  FAILED  ${title}: ${error.message}`);
    process.exit(1);
  }
};
let friendPage;
let hubSpokeAt = 0;

const usdc = async () => {
  await see(page, 'home-balance-open').waitFor();
  const amount = page.getByTestId('token-net-USDC').first();
  await page.waitForFunction(() => /\d/.test(document.querySelector('[data-testid="token-net-USDC"]')?.textContent ?? ''));
  return Number((await amount.textContent()).replaceAll(',', ''));
};
/** Waits for a balance from `least` to `most`: a payment can cost a small fee of the hubs on its way. */
const until = async (least, most = least) => {
  for (let end = Date.now() + 60_000; ;) {
    const now = await usdc();
    if (now >= least && now <= most) return now;
    if (Date.now() > end) throw new Error(`${now} USDC instead of ${least === most ? least : `${least} to ${most}`}`);
    await page.waitForTimeout(500);
  }
};

/** Somebody else, with the web wallet and an own browser. */
const friendAsks = async sum => {
  if (!friendPage) {
    const context = await (await chromium.launch(options)).newContext(options);
    friendPage = await context.newPage();
    friendPage.setDefaultTimeout(90_000);
    // A hub answers on its own port, the relay on the address of the site.
    friendPage.on('websocket', line => line.on('framereceived', () => { if (!line.url().endsWith('/relay')) hubSpokeAt = Date.now(); }));
    await friendPage.goto('https://xln.finance/ui/');
    await friendPage.getByTestId('gate-advanced').locator('summary').click();
    await friendPage.getByTestId('gate-learn').click();
    const form = friendPage.getByTestId('wallet-setup');
    await form.getByTestId('setup-name').fill('Friend');
    for (const network of (await form.getByTestId('setup-network').all()).slice(1)) await network.uncheck();
    await form.getByTestId('create-backup').uncheck();
    await form.getByTestId('setup-accept').check();
    await form.getByTestId('setup-open').click();
    // The button wakes up when the hub has signed the Account.
    await friendPage.getByTestId('home-faucet').click({ trial: true });
  }
  await see(friendPage, 'nav-home').click();
  await friendPage.getByTestId('home-receive').click();
  await friendPage.getByTestId('receive-amount').fill(String(sum));
  const copy = friendPage.locator('[data-testid="receive-copy-link"]:enabled[data-href]');
  await copy.waitFor();
  return copy.getAttribute('data-href');
};
/** The hubs go away, or come back. Only a rehearsal can do that. */
const switchHubs = () => { if (process.env.XLN_PROOF_LINE) process.kill(Number(process.env.XLN_PROOF_LINE), 'SIGUSR2'); };
const logged = async (from, text) => {
  for (let end = Date.now() + 30_000; ;) {
    const line = readFileSync(LOG, 'utf8').slice(from).split('\n').find(row => row.includes(text));
    if (line) return console.log(`  log  ${line.slice(0, 260)}`);
    if (Date.now() > end) throw new Error(`the log of the node does not say ${text}`);
    await page.waitForTimeout(200);
  }
};
const runs = async () => {
  const paused = page.getByTestId('runtime-command-gate').locator('visible=true');
  if (await paused.count()) throw new Error(await paused.first().innerText());
  if (/runtime\.loop_fatal|RUNTIME_LOOP_HALTED/.test(readFileSync(LOG, 'utf8'))) throw new Error('the node halted');
};
/** Kills the node while a signed payment waits in it for a hub that is away. */
const killInTheMiddle = async sum => {
  const request = await step(`a friend in the web wallet asks for ${sum} USDC`, () => friendAsks(sum));
  const before = await step(`the hub goes away, ${sum} USDC are signed and cannot leave, and the node is killed`, async () => {
    await see(page, 'nav-home').click();
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill(request);
    await page.locator('[data-testid="pay-submit"]:enabled').waitFor();
    const from = readFileSync(LOG, 'utf8').length;
    switchHubs();
    if (process.env.XLN_PROOF_LINE) await logged(from, 'WS_UNEXPECTED_CLOSE');
    await page.locator('[data-testid="pay-submit"]:enabled').click();
    if (process.env.XLN_PROOF_LINE) await logged(from, 'output.retained');
    await see(page, 'nav-home').click();
    await page.waitForTimeout(1_000);
    const shown = await usdc();
    await picture(page, 'payment-waits-for-the-hub');
    execFileSync('pkill', ['-9', '-f', 'dist/server.js']);
    return shown;
  });
  await step(`the node starts with the unsent payment, and the balance is still ${before} USDC`, async () => {
    const from = readFileSync(LOG, 'utf8').length;
    const told = execFileSync('bash', ['-c', 'xln 2>&1'], { encoding: 'utf8' });
    await page.goto(told.match(/http:\/\/localhost:\d+\/\S*#\S+/)[0]);
    await see(page, 'nav-home').waitFor();
    if (process.env.XLN_PROOF_LINE) await logged(from, 'initial_connect.error');
    await until(before);
    await runs();
    await picture(page, 'home-after-the-kill');
  });
  // A payment that waited too long is sent back by the hub, because too little time is left to pass it on safely.
  const back = Date.now();
  const sent = await step('the hub is back, and the waiting payment ends once: at the friend, or back in full', async () => {
    switchHubs();
    const arrived = friendPage.getByTestId('receive-paid').filter({ hasText: `Paid ${sum}.00 USDC` });
    const returned = page.getByText('The money stays with you').locator('visible=true').first();
    await Promise.any([arrived.waitFor(), returned.waitFor({ timeout: 90_000 })]);
    await page.waitForTimeout(3_000);
    const [paid, kept] = [await arrived.count(), await returned.count()];
    if (paid + kept !== 1) throw new Error(`the payment ended ${paid} times at the friend and ${kept} times back`);
    console.log(`  note  the ${sum} USDC ${paid ? 'reached the friend' : 'came back, and the page says why'}`);
    await until(before - paid * (sum + 0.1), before - paid * sum);
    await picture(paid ? friendPage : page, 'the-waiting-payment-ended');
    return paid ? sum : 0;
  });
  if (process.env.XLN_PROOF_LINE) await step('the web wallet of the friend found the hub again by itself', async () => {
    for (const end = back + 60_000; hubSpokeAt < back; await page.waitForTimeout(500)) {
      if (Date.now() > end) throw new Error('no word of the hub for a minute');
    }
    console.log(`  note  ${((hubSpokeAt - back) / 1000).toFixed(0)} s after the hub came back, at the latest`);
    await page.waitForTimeout(3_000);
  });
  return sent;
};
const receive = sum => step(`the friend pays ${sum} USDC to the node`, async () => {
  await see(page, 'nav-home').click();
  await page.getByTestId('home-receive').click();
  await page.getByTestId('receive-amount').fill(String(sum));
  const copy = page.locator('[data-testid="receive-copy-link"]:enabled[data-href]');
  await copy.waitFor();
  const request = await copy.getAttribute('data-href');
  await see(friendPage, 'nav-home').click();
  await friendPage.getByTestId('home-pay').click();
  await friendPage.getByTestId('pay-to').fill(request);
  await friendPage.locator('[data-testid="pay-submit"]:enabled').click();
  await page.getByTestId('receive-paid').filter({ hasText: `Paid ${sum}.00 USDC` }).waitFor();
  await picture(page, 'payment-received');
});
const pay = async sum => {
  const request = await step(`a friend in the web wallet asks for ${sum} USDC`, () => friendAsks(sum));
  await step(`pay ${sum} USDC to the friend`, async () => {
    await see(page, 'nav-home').click();
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill(request);
    await picture(page, 'payment');
    await page.locator('[data-testid="pay-submit"]:enabled').click();
    await friendPage.getByTestId('receive-paid').filter({ hasText: `Paid ${sum}.00 USDC` }).waitFor();
    await picture(friendPage, 'friend-got-the-money');
  });
};

if (part === 'owner') {
  await step('the first page of the new node', async () => {
    await page.goto(link);
    await page.getByTestId('node-keys').waitFor();
    await picture(page, 'first-page');
  });
  await step('name, passphrase and level', async () => {
    const form = page.getByTestId('create-wallet');
    await form.getByLabel('Name', { exact: true }).fill('Clean machine');
    await form.getByLabel('Passphrase').fill(`clean machine ${crypto.randomUUID()}`);
    await form.getByTestId('create-level').click();
    await form.getByLabel('Exact shards').fill(process.env.XLN_PROOF_SHARDS);
    await picture(page, 'name-and-passphrase');
    await form.getByRole('button', { name: 'Create wallet' }).click();
  });
  await step('the questions: name, hub, protection, backup, rules', async () => {
    const form = page.getByTestId('wallet-setup');
    await form.getByTestId('setup-hub-chosen').first().waitFor();
    await form.getByTestId('node-backup').waitFor();
    await picture(page, 'questions');
    await form.getByTestId('setup-accept').check();
    await picture(page, 'questions-answered');
    await form.getByTestId('setup-open').click();
  });
  await step('the node makes the keys and the wallet opens', async () => {
    await see(page, 'nav-home').waitFor({ timeout: 40 * 60_000 });
    await picture(page, 'wallet-is-open');
  });
} else {
  await step('open the wallet of the node', async () => {
    await page.goto(link);
    await see(page, 'nav-home').waitFor();
    if (part === 'pay') await picture(page, 'home');
  });
  if (part === 'pay') {
    await step('the hub has signed the Account and gives 100 test USDC', async () => {
      await page.getByTestId('home-faucet').click();
      await page.getByTestId('test-money-status').getByText('100 USDC received').waitFor();
      await until(100);
      await picture(page, 'test-money');
    });
    await pay(1);
    await step('99 USDC stay, less a fee of the hubs', async () => {
      await see(page, 'nav-home').click();
      const left = await until(98.9, 99);
      await picture(page, 'home-after-payment');
      writeFileSync(NOTE, String(left));
    });
  } else {
    const before = Number(readFileSync(NOTE, 'utf8'));
    await step(`the balance is still ${before} USDC`, async () => {
      await until(before);
      await picture(page, 'home-after-restart');
    });
    const sent = await killInTheMiddle(2);
    await pay(3);
    await receive(2);
    await step('every payment counts once', async () => {
      await see(page, 'nav-home').click();
      await until(before - sent - 1.1, before - sent - 1);
      await runs();
      await picture(page, 'home-at-the-end');
    });
  }
  const refusals = await page.locator(REFUSAL).locator('visible=true').allInnerTexts();
  if (refusals.length) console.log(`  note  the page shows: ${refusals.join(' | ')}`);
}
await own.close();
process.exit(0);
