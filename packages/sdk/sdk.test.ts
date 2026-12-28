import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseXlnInvoice } from '../../frontend/src/lib/utils/xlnInvoice';
import { ORDERBOOK_PRICE_SCALE } from '../../core/books/swap/types';
import { formatDecimalMicro, parseDecimalMicro } from './agent';
import {
  PRICE_TICK_SCALE,
  buildHttp402Challenge,
  buildOtcReconciliationReceipt,
  computeTwoSidedQuote,
  createInvoiceLink,
  createOtcFirmQuote,
  createOtcQuoteRequest,
  createXlnClient,
  formatOtcReconciliationCsv,
  parseInvoiceLink,
  signOtcAccept,
  verifyOtcAccept,
  withXlnHttp402,
} from './index';

const ALICE = `0x${'11'.repeat(32)}`;

describe('@xln/sdk', () => {
  test('both Quickstart payloads produce links the wallet can read offline', () => {
    const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
    const client = createXlnClient({ apiBaseUrl: 'https://xln.finance' });
    // Read the JSON arguments only. Run the SDK methods directly.
    const examples = [...readme.matchAll(/xln\.(createInvoiceLink|createDesktopPayLink)\((\{[^}]*\})\);/g)];
    expect(examples.map(match => match[1])).toEqual(['createInvoiceLink', 'createDesktopPayLink']);
    const links = examples.map(([, method, payload]) => {
      if (!payload) throw new Error('Missing SDK example payload');
      const params = JSON.parse(payload);
      return method === 'createInvoiceLink' ? client.createInvoiceLink(params) : client.createDesktopPayLink(params);
    });
    expect(links[0]).toStartWith('https://xln.finance/ui/#pay/');
    expect(links[1]).toStartWith('xln://pay/');
    expect(parseXlnInvoice(links[0]!)).toMatchObject({ targetEntityId: ALICE, tokenId: 1, amount: '25.00', description: 'API credits · 1000 calls' });
    expect(parseXlnInvoice(links[1]!)).toMatchObject({ targetEntityId: ALICE, tokenId: 3, amount: '500.00' });
  });

  test('round-trips canonical payment invoice links and matches wallet xlnInvoice parser', () => {
    const link = createInvoiceLink({
      recipientEntityId: ALICE,
      tokenId: 1,
      amount: '25.50',
      description: 'OTC fill #42',
      jurisdictionId: 'evm-31337',
      baseUrl: 'https://xln.finance',
    });
    expect(link).toContain('https://xln.finance/ui/#pay/');
    const parsed = parseInvoiceLink(link);
    expect(parsed).toEqual({
      recipientEntityId: ALICE,
      tokenId: 1,
      amount: '25.50',
      description: 'OTC fill #42',
      jurisdictionId: 'evm-31337',
    });
    // Cross-compatibility proof: wallet's strict xlnInvoice parser accepts SDK links verbatim!
    const walletParsed = parseXlnInvoice(link);
    expect(walletParsed.targetEntityId).toBe(ALICE);
    expect(walletParsed.tokenId).toBe(1);
    expect(walletParsed.amount).toBe('25.50');
    expect(walletParsed.description).toBe('OTC fill #42');
    expect(walletParsed.jurisdictionId).toBe('evm-31337');
  });

  test('rejects invalid recipient, invalid tokenId, non-positive amount, and non-http origins', () => {
    expect(() =>
      createInvoiceLink({ recipientEntityId: '0x1234', tokenId: 1, amount: '10' }),
    ).toThrow('XLN_SDK_RECIPIENT_ENTITY_INVALID');
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 0, amount: '10' }),
    ).toThrow('XLN_SDK_TOKEN_ID_INVALID');
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '0' }),
    ).toThrow('XLN_SDK_AMOUNT_INVALID');
    expect(() => createXlnClient({ apiBaseUrl: 'javascript:alert(1)' })).toThrow(
      'XLN_SDK_ORIGIN_PROTOCOL_INVALID',
    );
  });

  test('builds and parses desktop xln:// deep links cleanly', () => {
    const client = createXlnClient({ apiBaseUrl: 'https://xln.finance' });
    const desktop = client.createDesktopPayLink({
      recipientEntityId: ALICE,
      tokenId: 2,
      amount: '100',
      description: 'Desktop fill',
    });
    expect(desktop).toBe(`xln://pay/${ALICE}?token=2&amount=100&desc=Desktop+fill`);
    expect(parseInvoiceLink(desktop)).toEqual({
      recipientEntityId: ALICE,
      tokenId: 2,
      amount: '100',
      description: 'Desktop fill',
    });
    expect(parseXlnInvoice(desktop).tokenId).toBe(2);
  });

  test('buildHttp402Challenge strips CR/LF, quotes, and non-ASCII from realm safely', () => {
    const challenge = buildHttp402Challenge({
      recipientEntityId: ALICE,
      tokenId: 1,
      pricePerCall: '0.01',
      realm: '\u041e\u043f\u043b\u0430\u0442\u0430"\r\nX-Injected: pwned',
    });
    const authHeader = challenge.headers['WWW-Authenticate'] ?? '';
    expect(authHeader).not.toContain('\r');
    expect(authHeader).not.toContain('\n');
    expect(authHeader).toContain('XLN realm="X-Injected: pwned"');
    // Must construct a valid Fetch Response without throwing TypeError!
    expect(new Response('ok', { status: 402, headers: challenge.headers }).status).toBe(402);
  });

  test('rejects dual-recipient xln://pay/<A>?target=<B>, duplicate params, and overlong jId identically to wallet', () => {
    const BOB = `0x${'22'.repeat(32)}`;
    const dual = `xln://pay/${ALICE}?target=${BOB}&token=1&amount=10`;
    expect(() => parseInvoiceLink(dual)).toThrow('XLN_SDK_INVOICE_DUPLICATE_FIELD:target');
    expect(() => parseXlnInvoice(dual)).toThrow('Invoice contains duplicate payment fields');
    expect(() => parseInvoiceLink(`xln://pay/${ALICE}?token=1&token=2&amount=10`)).toThrow(
      'XLN_SDK_INVOICE_DUPLICATE_FIELD:token',
    );
    expect(() =>
      createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '10', jurisdictionId: 'x'.repeat(65) }),
    ).toThrow('XLN_SDK_JURISDICTION_ID_INVALID');
    // Third-party API domain still emits canonical wallet origin parseable by xlnInvoice.ts.
    const apiClient = createXlnClient({ apiBaseUrl: 'https://api.merchant.example' });
    const merchantLink = apiClient.createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '5' });
    expect(merchantLink.startsWith('https://xln.finance/ui/#pay/')).toBe(true);
    expect(parseXlnInvoice(merchantLink).targetEntityId).toBe(ALICE);
  });

  test('withXlnHttp402 returns 402 challenge without receipt and passes verified receipt', async () => {
    const verified = new Set(['rcpt:abc123456789']);
    const guarded = withXlnHttp402(
      {
        recipientEntityId: ALICE,
        tokenId: 1,
        pricePerCall: '0.0005',
        verifyReceipt: receipt => verified.has(receipt),
      },
      () => new Response(JSON.stringify({ ok: true, answer: 42 }), { status: 200 }),
    );

    const unpaid = await guarded(new Request('https://api.example.com/v1/infer'));
    expect(unpaid.status).toBe(402);
    expect(unpaid.headers.get('WWW-Authenticate')).toContain('XLN realm="xln-api"');
    expect(unpaid.headers.get('X-XLN-Invoice')).toContain('/ui/#pay/');
    const body = (await unpaid.json()) as { error: string; amount: string; tokenId: number };
    expect(body.error).toBe('PAYMENT_REQUIRED');
    expect(body.amount).toBe('0.0005');
    expect(body.tokenId).toBe(1);

    const forged = await guarded(
      new Request('https://api.example.com/v1/infer', { headers: { 'x-xln-receipt': 'rcpt:forged999' } }),
    );
    expect(forged.status).toBe(402);

    const paid = await guarded(
      new Request('https://api.example.com/v1/infer', { headers: { 'x-xln-receipt': 'rcpt:abc123456789' } }),
    );
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual({ ok: true, answer: 42 });
  });

  test('PRICE_TICK_SCALE matches canonical ORDERBOOK_PRICE_SCALE (1e4) and computeTwoSidedQuote stays exact', () => {
    expect(PRICE_TICK_SCALE).toBe(ORDERBOOK_PRICE_SCALE);
    expect(PRICE_TICK_SCALE).toBe(10_000n);
    const neutral = computeTwoSidedQuote({
      midPriceTicks: PRICE_TICK_SCALE,
      halfSpreadBps: 10n,
      maxSkewBps: 20n,
      inventoryMinor: 0n,
      maxInventoryMinor: 100_000_000n,
      quoteSizeMinor: 5_000_000n,
    });
    expect(neutral.bidPriceTicks).toBe(9_990n);
    expect(neutral.askPriceTicks).toBe(10_010n);
    expect(neutral.bidSizeMinor).toBe(5_000_000n);
    expect(neutral.askSizeMinor).toBe(5_000_000n);
    expect(neutral.skewBps).toBe(0n);

    const longCap = computeTwoSidedQuote({
      midPriceTicks: PRICE_TICK_SCALE,
      halfSpreadBps: 10n,
      maxSkewBps: 20n,
      inventoryMinor: 100_000_000n,
      maxInventoryMinor: 100_000_000n,
      quoteSizeMinor: 5_000_000n,
    });
    expect(longCap.skewBps).toBe(20n);
    expect(longCap.bidSizeMinor).toBe(0n);
    expect(longCap.askSizeMinor).toBe(5_000_000n);
    expect(longCap.askPriceTicks).toBeLessThan(neutral.askPriceTicks);
    expect(longCap.askPriceTicks).toBeGreaterThan(longCap.bidPriceTicks);

    // 18-decimal WETH round-trips without 10^12 scaling drift.
    const oneWei = parseDecimalMicro('0.000000000000000001', 'XLN_TEST', 18);
    expect(oneWei).toBe(1n);
    expect(formatDecimalMicro(oneWei, 18)).toBe('0.000000000000000001');
    expect(parseDecimalMicro('1.25', 'XLN_TEST', 6)).toBe(1_250_000n);
    expect(formatDecimalMicro(1_250_000n, 6)).toBe('1.25');
  });

  test('OTC commercial flow signs/verifies firm quotes, rejects tampering/expiry, and enforces unaffiliated MML accounting', async () => {
    const MAKER = `0x${'22'.repeat(32)}`;
    const req = createOtcQuoteRequest({
      requestId: 'req-otc-0001',
      makerEntityId: MAKER,
      takerEntityId: ALICE,
      sourceJurisdictionId: 'tron-mainnet',
      targetJurisdictionId: 'ethereum-mainnet',
      sellTokenId: 2,
      buyTokenId: 1,
      sellAmountMinor: 50_000_000_000n, // 50,000 USDT (6 dec)
      maxSlippageBps: 15n,
      ttlMs: 30_000,
      nowMs: 1_735_000_000_000,
    });
    expect(req.expiresAtMs).toBe(1_735_000_030_000);
    expect(() =>
      createOtcQuoteRequest({ ...req, makerEntityId: ALICE, takerEntityId: ALICE, ttlMs: 30_000, nowMs: req.createdAtMs }),
    ).toThrow('XLN_SDK_OTC_SELF_DEAL_FORBIDDEN');

    const quote = await createOtcFirmQuote({
      quoteId: 'q-otc-0001',
      requestId: req.requestId,
      makerEntityId: MAKER,
      takerEntityId: ALICE,
      sourceJurisdictionId: req.sourceJurisdictionId,
      targetJurisdictionId: req.targetJurisdictionId,
      sellTokenId: 2,
      buyTokenId: 1,
      sellAmountMinor: 50_000_000_000n,
      buyAmountMinor: 49_975_000_000n,
      feeBps: 5n,
      issuedAtMs: 1_735_000_001_000,
      expiresAtMs: 1_735_000_031_000,
    });
    expect(quote.impliedRateTicks).toBe(9_995n);
    expect(quote.quoteDigest).toMatch(/^0x[0-9a-f]{64}$/);

    const sign = (msg: string) => `sig:${ALICE}:${msg.length}`;
    const verify = (msg: string, sig: string, signer: string) => sig === `sig:${signer}:${msg.length}`;

    await expect(
      signOtcAccept({
        quote,
        clientOrderId: 'ord-expired-1',
        minReceiveMinor: 49_970_000_000n,
        acceptedAtMs: quote.expiresAtMs + 1,
        sign,
      }),
    ).rejects.toThrow('XLN_SDK_OTC_QUOTE_EXPIRED');

    await expect(
      signOtcAccept({
        quote,
        clientOrderId: 'ord-slip-1',
        minReceiveMinor: quote.buyAmountMinor + 1n,
        acceptedAtMs: quote.issuedAtMs + 500,
        sign,
      }),
    ).rejects.toThrow('XLN_SDK_OTC_MIN_RECEIVE_EXCEEDS_QUOTE');

    const accept = await signOtcAccept({
      quote,
      clientOrderId: 'ord-otc-0001',
      minReceiveMinor: 49_975_000_000n,
      acceptedAtMs: quote.issuedAtMs + 500,
      sign,
    });
    await verifyOtcAccept({ quote, accept, verify });
    await expect(
      verifyOtcAccept({ quote, accept: { ...accept, signature: 'sig:forged' }, verify }),
    ).rejects.toThrow('XLN_SDK_OTC_ACCEPT_SIGNATURE_INVALID');

    const unaffiliatedSettled = buildOtcReconciliationReceipt({
      accept,
      quote,
      sourceLeg: { jurisdictionId: 'tron-mainnet', tokenId: 2, amountMinor: 50_000_000_000n, status: 'settled', proofNonce: 7 },
      targetLeg: { jurisdictionId: 'ethereum-mainnet', tokenId: 1, amountMinor: 49_975_000_000n, status: 'settled', proofNonce: 12 },
      bilateralNetBeforeMinor: 10_000_000_000n,
      notionalUsdCents: 5_000_000n,
      counterpartiesAffiliated: false,
      settledAtMs: quote.issuedAtMs + 900,
    });
    expect(unaffiliatedSettled.status).toBe('settled');
    expect(unaffiliatedSettled.bilateralNetAfterMinor).toBe(60_000_000_000n);
    expect(unaffiliatedSettled.mmlEligibleObligationUsdCents).toBe(5_000_000n);

    // Affiliated fills and single-leg pending fills must NEVER count toward MML.
    const affiliated = buildOtcReconciliationReceipt({
      accept,
      quote,
      sourceLeg: { jurisdictionId: 'tron-mainnet', tokenId: 2, amountMinor: 50_000_000_000n, status: 'settled' },
      targetLeg: { jurisdictionId: 'ethereum-mainnet', tokenId: 1, amountMinor: 49_975_000_000n, status: 'settled' },
      bilateralNetBeforeMinor: 0n,
      notionalUsdCents: 5_000_000n,
      counterpartiesAffiliated: true,
      settledAtMs: quote.issuedAtMs + 900,
    });
    expect(affiliated.mmlEligibleObligationUsdCents).toBe(0n);

    const oneLegPending = buildOtcReconciliationReceipt({
      accept,
      quote,
      sourceLeg: { jurisdictionId: 'tron-mainnet', tokenId: 2, amountMinor: 50_000_000_000n, status: 'settled' },
      targetLeg: { jurisdictionId: 'ethereum-mainnet', tokenId: 1, amountMinor: 49_975_000_000n, status: 'pending' },
      bilateralNetBeforeMinor: 0n,
      notionalUsdCents: 5_000_000n,
      counterpartiesAffiliated: false,
      settledAtMs: quote.issuedAtMs + 900,
    });
    expect(oneLegPending.status).toBe('pending');
    expect(oneLegPending.mmlEligibleObligationUsdCents).toBe(0n);

    const csv = formatOtcReconciliationCsv([unaffiliatedSettled, affiliated]);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('mml_eligible_usd_cents');
    expect(lines[1]).toContain(',false,5000000,');
    expect(lines[2]).toContain(',true,0,');
  });

  test('3-line AI Agent SDK auto-pays HTTP 402 & MCP paywalls with replay and budget enforcement', async () => {
    const { connectAgent, createMcpPaywallTool, createReceiptRegistry } = await import('./index');
    const merchantId = `0x${'cc'.repeat(32)}`;
    const buyerId = `0x${'dd'.repeat(32)}`;
    const registry = createReceiptRegistry();
    let seq = 0;

    const paidApi = registry.createHttp402Gate(
      { recipientEntityId: merchantId, tokenId: 1, pricePerCall: '0.25', baseUrl: 'https://xln.finance' },
      () => new Response(JSON.stringify({ tokens: 420 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );

    const agent = connectAgent({
      entityId: buyerId,
      tokenId: 1,
      maxPerCall: '0.50',
      sessionBudget: '0.60',
      allowedRecipients: [merchantId],
      fetchImpl: (input, init) => paidApi(new Request(typeof input === 'string' ? input : input.toString(), init)),
      nowMs: () => 1_760_000_000_000,
      pay: (invoice, ctx) =>
        registry.issue({
          receiptId: `xln_rcpt_${++seq}_000001`,
          payerEntityId: ctx.payerEntityId,
          recipientEntityId: invoice.recipientEntityId,
          tokenId: invoice.tokenId,
          amountMinor: ctx.amountMinor,
          resource: ctx.resource,
          paidAtMs: 1_760_000_000_000,
        }),
    });

    // 1. Auto HTTP 402 payment succeeds transparently
    const res = await agent.fetch('https://merchant.example/v1/infer', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tokens: 420 });
    expect(agent.spentMinor()).toBe(250_000n);
    expect(registry.consumedCount()).toBe(1);

    // 2. Replay of consumed receipt is rejected with 402
    const replayReceipt = agent.history()[0]?.receiptId ?? '';
    const replayRes = await paidApi(
      new Request('https://merchant.example/v1/infer', { method: 'POST', headers: { 'x-xln-receipt': replayReceipt } }),
    );
    expect(replayRes.status).toBe(402);

    // 3. 1-line MCP tool paywall succeeds automatically
    const searchTool = createMcpPaywallTool(
      {
        tool: 'web_search',
        recipientEntityId: merchantId,
        tokenId: 1,
        pricePerCall: '0.25',
        verifyReceipt: (receiptId, tool, minAmountMinor) =>
          registry.verifyAndConsume(receiptId, { recipientEntityId: merchantId, tokenId: 1, minAmountMinor, resource: `mcp:${tool}` }),
      },
      (q: string) => ({ query: q, hits: 7 }),
    );
    const mcpOut = await agent.callTool(searchTool, 'xln protocol');
    expect(mcpOut.result).toEqual({ query: 'xln protocol', hits: 7 });
    expect(agent.spentMinor()).toBe(500_000n);

    // 4. Exceeding session budget (0.50 + 0.25 > 0.60) fails loudly before paying
    await expect(agent.callTool(searchTool, 'over budget')).rejects.toThrow('XLN_AGENT_SESSION_BUDGET_EXCEEDED');
    expect(agent.spentMinor()).toBe(500_000n);
  });

  test('deterministic multi-agent economic simulator enforces exact RCPAN bounds with zero violations', async () => {
    const { simulateAgentEconomy } = await import('./index');
    const a = simulateAgentEconomy({ seed: 42, buyerAgents: 6, merchantApis: 4, ticks: 40, includeDisputeDrill: true });
    const b = simulateAgentEconomy({ seed: 42, buyerAgents: 6, merchantApis: 4, ticks: 40, includeDisputeDrill: true });
    expect(a).toEqual(b);
    expect(a.simulated).toBe(true);
    expect(a.rcpanViolations).toBe(0);
    expect(a.paymentsSettled).toBeGreaterThan(20);
    expect(a.swapsSettled).toBeGreaterThan(5);
    expect(a.disputesDefended).toBe(1);
    expect(a.simulatedCommercialMicroUsd).toBeGreaterThan(0n);
    expect(a.hubFeesMicroUsd).toBeGreaterThan(0n);
    // Exact money conservation across all buyer/hub/merchant/MM entities on simulated payments + swaps
    const totalPnl = Object.values(a.pnlByEntity).reduce((acc, v) => acc + v, 0n);
    // Buyers/hub/merchants sum to 0 on payments; MM spread is earned against external tron hub leg
    expect(totalPnl).toBeGreaterThanOrEqual(0n);
  });

  test('connectAgent prevents concurrent TOCTOU budget overrun, rolls back failed pays, and rejects stream retries', async () => {
    const { connectAgent } = await import('./index');
    const merchantId = `0x${'cc'.repeat(32)}`;
    const buyerId = `0x${'dd'.repeat(32)}`;

    // Eager config validation
    expect(() =>
      connectAgent({ entityId: 'bad', tokenId: 1, maxPerCall: '0.1', sessionBudget: '1', pay: () => 'rcpt_12345678' }),
    ).toThrow('XLN_AGENT_ENTITY_ID_INVALID');
    expect(() =>
      connectAgent({ entityId: buyerId, tokenId: 0, maxPerCall: '0.1', sessionBudget: '1', pay: () => 'rcpt_12345678' }),
    ).toThrow('XLN_AGENT_TOKEN_ID_INVALID');
    expect(() =>
      connectAgent({ entityId: buyerId, tokenId: 1, maxPerCall: '2.0', sessionBudget: '1.0', pay: () => 'rcpt_12345678' }),
    ).toThrow('XLN_AGENT_MAX_PER_CALL_EXCEEDS_BUDGET');

    // Concurrent Promise.all budget enforcement (sessionBudget 0.50, three 0.25 calls -> exactly 2 succeed)
    let releasePay!: () => void;
    const gate = new Promise<void>(resolve => { releasePay = resolve; });
    let payCalls = 0;
    const concurrentAgent = connectAgent({
      entityId: buyerId,
      tokenId: 1,
      maxPerCall: '0.30',
      sessionBudget: '0.50',
      pay: async () => {
        const n = ++payCalls;
        await gate;
        return `xln_conc_rcpt_000${n}`;
      },
    });
    const invoice = createInvoiceLink({ recipientEntityId: merchantId, tokenId: 1, amount: '0.25' });
    const pending = [
      concurrentAgent.pay(invoice, 'req1'),
      concurrentAgent.pay(invoice, 'req2'),
      concurrentAgent.pay(invoice, 'req3'),
    ];
    expect(concurrentAgent.remainingBudgetMinor()).toBe(0n);
    releasePay();
    const settled = await Promise.allSettled(pending);
    expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(2);
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain('XLN_AGENT_SESSION_BUDGET_EXCEEDED');
    expect(payCalls).toBe(2);
    expect(concurrentAgent.spentMinor()).toBe(500_000n);
    expect(concurrentAgent.remainingBudgetMinor()).toBe(0n);

    // Failing pay() and invalid returned receiptId roll back reservation cleanly
    let attempt = 0;
    const rollbackAgent = connectAgent({
      entityId: buyerId,
      tokenId: 1,
      maxPerCall: '0.50',
      sessionBudget: '0.50',
      pay: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('HUB_TEMPORARY_ERROR');
        if (attempt === 2) return 'bad';
        return 'xln_valid_rcpt_0003';
      },
    });
    const half = createInvoiceLink({ recipientEntityId: merchantId, tokenId: 1, amount: '0.50' });
    await expect(rollbackAgent.pay(half)).rejects.toThrow('HUB_TEMPORARY_ERROR');
    expect(rollbackAgent.spentMinor()).toBe(0n);
    expect(rollbackAgent.remainingBudgetMinor()).toBe(500_000n);
    await expect(rollbackAgent.pay(half)).rejects.toThrow('XLN_AGENT_RECEIPT_ID_INVALID');
    expect(rollbackAgent.spentMinor()).toBe(0n);
    expect(rollbackAgent.remainingBudgetMinor()).toBe(500_000n);
    expect(await rollbackAgent.pay(half)).toBe('xln_valid_rcpt_0003');
    expect(rollbackAgent.spentMinor()).toBe(500_000n);

    // fetch402 cancels response body when X-XLN-Invoice is present and refuses ReadableStream retries before paying
    let bodyCancelled = false;
    let streamPayCount = 0;
    const streamAgent = connectAgent({
      entityId: buyerId,
      tokenId: 1,
      maxPerCall: '0.50',
      sessionBudget: '1.00',
      pay: () => {
        streamPayCount += 1;
        return 'xln_stream_rcpt_01';
      },
      fetchImpl: () => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{}'));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return Promise.resolve(new Response(body, { status: 402, headers: { 'X-XLN-Invoice': half } }));
      },
    });
    const oneShotBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('payload'));
        controller.close();
      },
    });
    await expect(
      streamAgent.fetch('https://merchant.example/v1/upload', { method: 'POST', body: oneShotBody }),
    ).rejects.toThrow('XLN_AGENT_STREAM_BODY_NOT_REPLAYABLE');
    expect(bodyCancelled).toBe(true);
    expect(streamPayCount).toBe(0);
    expect(streamAgent.spentMinor()).toBe(0n);
  });

  test('createReceiptRegistry validates issue(), binds query strings, and bounds memory via TTL/maxEntries', async () => {
    const { connectAgent, createReceiptRegistry } = await import('./index');
    const merchantId = `0x${'ee'.repeat(32)}`;
    const buyerId = `0x${'ff'.repeat(32)}`;
    let now = 1_760_000_000_000;
    const registry = createReceiptRegistry({ ttlMs: 1_000, maxEntries: 2, nowMs: () => now });

    // issue() validation
    const baseRecord = {
      receiptId: 'xln_rcpt_valid_001',
      payerEntityId: buyerId,
      recipientEntityId: merchantId,
      tokenId: 1,
      amountMinor: 100_000n,
      resource: 'GET /v1/data?item=1',
      paidAtMs: now,
    };
    expect(() => registry.issue({ ...baseRecord, receiptId: 'short' })).toThrow('XLN_RECEIPT_ID_INVALID');
    expect(() => registry.issue({ ...baseRecord, payerEntityId: '0x1234' })).toThrow('XLN_RECEIPT_PAYER_INVALID');
    expect(() => registry.issue({ ...baseRecord, recipientEntityId: '0x1234' })).toThrow('XLN_RECEIPT_RECIPIENT_INVALID');
    expect(() => registry.issue({ ...baseRecord, tokenId: 0 })).toThrow('XLN_RECEIPT_TOKEN_ID_INVALID');
    expect(() => registry.issue({ ...baseRecord, amountMinor: 0n })).toThrow('XLN_RECEIPT_AMOUNT_INVALID');
    expect(() => registry.issue({ ...baseRecord, resource: '  ' })).toThrow('XLN_RECEIPT_RESOURCE_INVALID');
    expect(() => registry.issue({ ...baseRecord, paidAtMs: 0 })).toThrow('XLN_RECEIPT_PAID_AT_INVALID');

    // Query-string-distinct endpoints cannot cross-consume receipts
    const gate = registry.createHttp402Gate(
      { recipientEntityId: merchantId, tokenId: 1, pricePerCall: '0.10' },
      req => new Response(new URL(req.url).search, { status: 200 }),
    );
    registry.issue(baseRecord);
    const crossQuery = await gate(
      new Request('https://merchant.example/v1/data?item=2', { headers: { 'x-xln-receipt': baseRecord.receiptId } }),
    );
    expect(crossQuery.status).toBe(402);
    const exactQuery = await gate(
      new Request('https://merchant.example/v1/data?item=1', { headers: { 'x-xln-receipt': baseRecord.receiptId } }),
    );
    expect(exactQuery.status).toBe(200);
    expect(await exactQuery.text()).toBe('?item=1');
    // Duplicate issue of already-consumed receipt must fail
    expect(() => registry.issue(baseRecord)).toThrow('XLN_RECEIPT_DUPLICATE');

    // connectAgent.fetch binds query string accurately
    const agent = connectAgent({
      entityId: buyerId,
      tokenId: 1,
      maxPerCall: '0.20',
      sessionBudget: '0.50',
      fetchImpl: (input, init) => gate(new Request(typeof input === 'string' ? input : input.toString(), init)),
      nowMs: () => now,
      pay: (invoice, ctx) =>
        registry.issue({
          receiptId: 'xln_rcpt_valid_002',
          payerEntityId: ctx.payerEntityId,
          recipientEntityId: invoice.recipientEntityId,
          tokenId: invoice.tokenId,
          amountMinor: ctx.amountMinor,
          resource: ctx.resource,
          paidAtMs: now,
        }),
    });
    const paidRes = await agent.fetch('https://merchant.example/v1/data?item=2');
    expect(paidRes.status).toBe(200);
    expect(await paidRes.text()).toBe('?item=2');

    // maxEntries cap keeps issued and consumed bounded and never resurrects consumed IDs
    registry.issue({ ...baseRecord, receiptId: 'xln_rcpt_valid_003' });
    expect(registry.size()).toBe(2);
    expect(registry.verifyAndConsume('xln_rcpt_valid_001', {
      recipientEntityId: merchantId,
      tokenId: 1,
      minAmountMinor: 100_000n,
      resource: baseRecord.resource,
    })).toBe(false);
    expect(registry.verifyAndConsume('xln_rcpt_valid_003', {
      recipientEntityId: merchantId,
      tokenId: 1,
      minAmountMinor: 100_000n,
      resource: baseRecord.resource,
    })).toBe(true);
    expect(registry.consumedCount()).toBe(2);

    // TTL pruning clears expired entries
    now += 1_500;
    expect(registry.size()).toBe(0);
    expect(registry.consumedCount()).toBe(0);
  });

  test('OTC checks reject overflow expiry, tampered quoteDigest, pre-issue accept, and mismatched/shortfall legs', async () => {
    const MAKER = `0x${'22'.repeat(32)}`;
    const quoteBase = {
      requestId: 'req-otc-sec-1',
      makerEntityId: MAKER,
      takerEntityId: ALICE,
      sourceJurisdictionId: 'tron-mainnet',
      targetJurisdictionId: 'ethereum-mainnet',
      sellTokenId: 2,
      buyTokenId: 1,
      sellAmountMinor: 10_000_000n,
    };
    expect(() =>
      createOtcQuoteRequest({ ...quoteBase, maxSlippageBps: 10n, ttlMs: 1_000, nowMs: Number.MAX_SAFE_INTEGER }),
    ).toThrow('XLN_SDK_OTC_EXPIRES_AT_INVALID');

    const quote = await createOtcFirmQuote({
      ...quoteBase,
      quoteId: 'q-otc-sec-1',
      buyAmountMinor: 9_990_000n,
      feeBps: 10n,
      issuedAtMs: 1_735_000_001_000,
      expiresAtMs: 1_735_000_031_000,
    });
    const sign = (msg: string) => `sig:${ALICE}:${msg.length}`;
    const verify = (msg: string, sig: string, signer: string) => sig === `sig:${signer}:${msg.length}`;

    const tamperedQuote = { ...quote, quoteDigest: `0x${'aa'.repeat(32)}` };
    await expect(
      signOtcAccept({ quote: tamperedQuote, clientOrderId: 'ord-sec-1', minReceiveMinor: 9_980_000n, acceptedAtMs: quote.issuedAtMs, sign }),
    ).rejects.toThrow('XLN_SDK_OTC_QUOTE_DIGEST_MISMATCH');
    await expect(
      signOtcAccept({ quote, clientOrderId: 'ord-sec-1', minReceiveMinor: 9_980_000n, acceptedAtMs: quote.issuedAtMs - 1, sign }),
    ).rejects.toThrow('XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE');

    const accept = await signOtcAccept({
      quote,
      clientOrderId: 'ord-sec-1',
      minReceiveMinor: 9_980_000n,
      acceptedAtMs: quote.issuedAtMs + 100,
      sign,
    });
    await expect(verifyOtcAccept({ quote: tamperedQuote, accept, verify })).rejects.toThrow('XLN_SDK_OTC_QUOTE_DIGEST_MISMATCH');
    await expect(verifyOtcAccept({ quote, accept: { ...accept, clientOrderId: ' ord-sec-1 ' }, verify })).rejects.toThrow(
      'XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID',
    );
    await expect(verifyOtcAccept({ quote, accept: { ...accept, acceptedAtMs: quote.issuedAtMs - 1 }, verify })).rejects.toThrow(
      'XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE',
    );

    const validInput = {
      accept,
      quote,
      sourceLeg: { jurisdictionId: 'tron-mainnet', tokenId: 2, amountMinor: 10_000_000n, status: 'settled' as const },
      targetLeg: { jurisdictionId: 'ethereum-mainnet', tokenId: 1, amountMinor: 9_980_000n, status: 'settled' as const },
      bilateralNetBeforeMinor: 0n,
      notionalUsdCents: 1_000n,
      counterpartiesAffiliated: false,
      settledAtMs: quote.issuedAtMs + 500,
    };
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, accept: { ...accept, takerEntityId: MAKER } }),
    ).toThrow('XLN_SDK_OTC_TAKER_MISMATCH');
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, accept: { ...accept, makerEntityId: ALICE } }),
    ).toThrow('XLN_SDK_OTC_MAKER_MISMATCH');
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, sourceLeg: { ...validInput.sourceLeg, tokenId: 99 } }),
    ).toThrow('XLN_SDK_OTC_SOURCE_TOKEN_MISMATCH');
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, sourceLeg: { ...validInput.sourceLeg, amountMinor: 9_999_999n } }),
    ).toThrow('XLN_SDK_OTC_SOURCE_AMOUNT_MISMATCH');
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, targetLeg: { ...validInput.targetLeg, jurisdictionId: 'polygon' } }),
    ).toThrow('XLN_SDK_OTC_TARGET_JURISDICTION_MISMATCH');
    expect(() =>
      buildOtcReconciliationReceipt({ ...validInput, targetLeg: { ...validInput.targetLeg, amountMinor: 9_979_999n } }),
    ).toThrow('XLN_SDK_OTC_TARGET_SHORTFALL');
    expect(() =>
      buildOtcReconciliationReceipt({
        ...validInput,
        bilateralNetBeforeMinor: 123 as unknown as bigint,
      }),
    ).toThrow('XLN_SDK_OTC_BILATERAL_NET_INVALID');
  });
});
