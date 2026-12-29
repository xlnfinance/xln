import { expect, flowStep, test, type Page } from './test';
import { Wallet, type JsonRpcProvider } from 'ethers';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { EntityRegistry__factory } from '../../jurisdictions/typechain-types/factories/EntityRegistry__factory';
import { openOwnership } from './company-wallet';
import { externalUsdc, privateChain } from './dispute-chain';
import { readAccount, readPools } from './lending/financial-evidence';
import { setBankPolicy } from './lending/bank-policy';
import { enterStack, fundFromHub, readWalletCheckpoint } from './stack';
import { followTutorial, startTutorial } from './tour-person';
import { readWalletIdentity } from './wallet-ui';

// Board requests and signatures of the second person stay out of failure artifacts.
test.use({ trace: 'off', video: 'off' });

const SIZES = [{ name: 'computer', width: 1440, height: 900 }, { name: 'phone', width: 390, height: 844 }];
const USDC = 1_000_000n;
const SUPPLY = 100_000_000_000n;

/** The second signer reads the request in their own wallet and signs it with their own key. */
async function agreeToBoard(other: Page, request: string): Promise<string> {
  await flowStep('The second person reads the board request and signs it.');
  const join = other.getByTestId('board-join');
  await join.getByTestId('board-invite').fill(request);
  await join.getByTestId('board-consent-sign').click();
  const signature = join.getByTestId('board-signature');
  await expect(signature).toHaveValue(/^0x[0-9a-f]{130}$/);
  return signature.inputValue();
}

/** The contracts themselves say which tokens are the shares of this company, not the wallet. Read after the shares exist. */
async function companyOnChain(page: Page, provider: JsonRpcProvider, company: string) {
  const { jurisdictions } = await (await page.request.get('/api/jurisdictions')).json() as { jurisdictions: Record<string, { chainId: number; contracts: { depository: string; entityRegistry: string } }> };
  const stack = Object.values(jurisdictions).find(entry => entry.chainId === 31337);
  if (!stack) throw new Error('COMPANY_TESTNET_STACK_MISSING');
  const contract = Depository__factory.connect(stack.contracts.depository, provider);
  const [control, dividend] = await EntityRegistry__factory.connect(stack.contracts.entityRegistry, provider).getTokenIds(BigInt(company));
  const listed = await Promise.all(Array.from({ length: Number(await contract.getTokensLength()) }, async (_, slot) => ({ slot, token: await contract._tokens(slot) })));
  const slotOf = (id: bigint): number => {
    const found = listed.find(({ token }) => token.contractAddress.toLowerCase() === stack.contracts.entityRegistry.toLowerCase() && token.externalTokenId === id);
    if (!found) throw new Error(`SHARE_TOKEN_NOT_LISTED:${id}`);
    return found.slot;
  };
  return { contract, shares: { control: slotOf(control), dividend: slotOf(dividend) } };
}

for (const { name, ...viewport } of SIZES)
  test(`the advanced tutorial leads a person through lending, a company and its shares on a ${name}`, { tag: '@functional' }, async ({ page, baseURL, browser }) => {
    test.setTimeout(300_000);
    const provider = privateChain(baseURL);
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const wallet = await enterStack(page);
    await fundFromHub(page);
    const hubId = (await page.getByTestId('account-row').first().getAttribute('data-counterparty-id'))!;
    const ids = { ownerId: wallet.entityId, hubId, tokenId: 1 };
    const balance = async (): Promise<bigint> => BigInt((await readAccount(page, ids)).balance);
    await setBankPolicy(page, ids, { termId: 'demand', savingsInterestBps: 200, loanInterestBps: 0 });
    await setBankPolicy(page, ids, { termId: '1d', savingsInterestBps: 100, loanInterestBps: 200, loanLateMs: 3_600_000, maxPrincipal: 2n * USDC });

    const second = await browser.newContext();
    const other = await second.newPage();
    // The second signer keeps Companies open and approves each request, as the tutorial says.
    let present = true;
    let approved = 0;
    let voter: Promise<void> | undefined;
    const approveAll = async (): Promise<void> => {
      // Only this press ends the request, and it closes the button at once: an open button stays until it is pressed.
      const yes = other.locator('[data-testid="vote-yes"]:visible:enabled').first();
      while (present) {
        if (await yes.count() > 0) { await yes.click(); approved += 1; }
        await other.waitForTimeout(250);
      }
    };
    try {
      await enterStack(other);
      await openOwnership(other);
      await other.getByTestId('formation-open-form').click();
      await other.getByTestId('board-join').locator(':scope > summary').click();
      const signer = (await other.getByTestId('formation-signer').getAttribute('data-signer-id'))!;

      await startTutorial(page, 'advanced');
      await followTutorial(page, 'lend');
      const start = await balance();
      expect(start).toBe(100n * USDC);
      await followTutorial(page, 'take-back');
      expect(await balance()).toBe(start - 5n * USDC);
      await followTutorial(page, 'borrow');
      expect(await balance()).toBeGreaterThanOrEqual(start);
      const beforeLoan = await balance();
      await followTutorial(page, 'repay');
      expect(await balance()).toBe(beforeLoan + 2n * USDC);
      await followTutorial(page, 'company');
      const afterLoan = await balance();
      expect(afterLoan).toBeLessThanOrEqual(beforeLoan);
      expect(afterLoan).toBeGreaterThan(beforeLoan - USDC / 10n);
      expect((await readPools(page, ids)).filter(pool => pool.status === 'open')).toEqual([]);

      await followTutorial(page, 'board', {}, {
        'formation-cosigner': signer,
        'formation-signature': async () => agreeToBoard(other, await page.getByTestId('formation-request-value').inputValue()),
      });
      await followTutorial(page, 'issue', {
        // The second person opens the invitation on their own device, when the tutorial asks for it.
        'board-device-invite': async () => {
          await other.getByTestId('board-join').getByTestId('board-invite').fill(await page.getByTestId('board-device-invite').inputValue());
          await other.getByTestId('board-device-join').click();
          await other.getByTestId('board-device-open').click();
          voter = approveAll();
        },
      });
      const company = (await readWalletIdentity(page)).entityId;
      expect(company).toMatch(/^0x0{55}[0-9a-f]{9}$/);

      await followTutorial(page, 'offer');
      const { contract, shares } = await companyOnChain(page, provider, company);
      const reserve = (owner: string, token: number): Promise<bigint> => contract._reserves(owner, token);
      expect(await reserve(company, shares.control)).toBe(SUPPLY - 1000n);
      expect(await reserve(wallet.entityId, shares.control)).toBe(1000n);
      expect(await reserve(company, shares.dividend)).toBe(SUPPLY - 500_000n);

      const beforeBuy = await balance();
      await followTutorial(page, 'control');
      expect(beforeBuy - await balance()).toBeLessThanOrEqual(20n * USDC);
      expect(beforeBuy - await balance()).toBeGreaterThan(19n * USDC);
      const bought = BigInt((await readAccount(page, { ...ids, tokenId: shares.dividend })).balance);
      expect(bought).toBeGreaterThan(190_000n);
      expect(bought).toBeLessThanOrEqual(200_000n);

      const accounts = (await readWalletCheckpoint(page)).accounts.length;
      await followTutorial(page, 'credit');
      expect((await readWalletCheckpoint(page)).accounts.length).toBe(accounts + 1);
      await followTutorial(page, 'move');
      const target = Wallet.createRandom().address;
      let saved = '';
      page.on('download', async download => { saved = await download.path(); });
      await followTutorial(page, 'file', {}, { 'move-external-recipient': target });
      expect(await externalUsdc(contract, target, provider)).toBe(5n * USDC);
      await followTutorial(page, 'finish', {}, {
        'backup-check-file': async () => { await expect.poll(() => saved).not.toBe(''); return saved; },
      });
      await expect(page.getByTestId('tour')).toContainText('You did it all');
      await page.getByTestId('tour-close').click();
      // Shares, Account, transfer, collateral, signature and offer: nothing of the company went without the second vote.
      expect(approved).toBeGreaterThanOrEqual(6);
      expect(errors).toEqual([]);
    } finally {
      present = false;
      await voter;
      await second.close();
      provider.destroy();
    }
  });
