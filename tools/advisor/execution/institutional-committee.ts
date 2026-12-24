#!/usr/bin/env bun
/**
 * XLN Institutional Review Committee (`bun run review:committee`).
 *
 * 1. Walks the live rendered website (`/` and `/docs?...`) in headless Chromium
 *    across desktop (1440x900) and mobile (390x844), capturing screenshots and
 *    verifying rendered math, native diagrams, footnotes, overflow, and latency.
 * 2. Convenes a 5-seat Institutional Decision-Maker Panel across independent
 *    local subscription CLIs (`claude-opus-5-5`, `claude-fable-5-2`, `gpt-6.2-astra`)
 *    to record quantitative `/1000` scores and visceral executive impressions.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium } from 'playwright';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const FRONTEND_DIR = join(REPO_ROOT, 'frontend');

interface RouteAudit {
  route: string;
  title: string;
  loadMs: number;
  mathBlocks: number;
  inlineMath: number;
  diagrams: number;
  sims: number;
  trails: number;
  footnotes: number;
  pagerLinks: number;
  maxParagraphWords: number;
  rawLatexLeaks: number;
  rawDollarSlashLeaks: number;
  rawMermaidLeaks: number;
  rawFootnoteLeaks: number;
  authorLeaks: number;
  greenElements: number;
  surfaceBg: string;
  desktopOverflowPx: number;
  mobileOverflowPx: number;
  consoleErrors: string[];
  httpFailures: string[];
  screenshotPath: string;
}

const TARGET_ROUTES = [
  '/',
  '/docs?doc=readme',
  '/docs?doc=intro',
  '/docs?doc=core%2Fuft',
  '/docs?doc=core%2Fjea-machines',
  '/docs?doc=core%2Finvariant',
  '/docs?doc=core%2Fclauses-and-books',
  '/docs?doc=core%2Frjea-architecture',
  '/docs?doc=core%2Fqa',
  '/docs?doc=architecture%2Fcontracts',
  '/docs?doc=architecture%2Fhanko',
  '/docs?doc=implementation%2Fpayment-spec',
  '/docs?doc=hashladder-registry-spec',
  '/docs?doc=rebalance',
  '/docs?doc=lend',
  '/docs?doc=recovery-watchtower-protocol',
  '/docs?doc=watchtower-services',
  '/docs?doc=consensus-invariants',
  '/docs?doc=security%2Fdispute-two-arguments-spec',
  '/docs?doc=security-bounty',
  '/docs?doc=competitors',
  '/docs?doc=money-domain',
  '/docs?doc=glossary',
] as const;

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const pref = process.argv.find((a) => a.startsWith(`${flag}=`));
  return pref ? pref.slice(flag.length + 1) : undefined;
}

async function waitForHttpReady(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // retry until server binds
    }
    await Bun.sleep(350);
  }
  return false;
}

async function startEphemeralVite(port: number): Promise<ChildProcess> {
  const child = spawn(
    'bunx',
    ['vite', 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: FRONTEND_DIR,
      env: { ...process.env, PATH: `/Users/ra/.bun/bin:/opt/homebrew/bin:${process.env['PATH'] ?? ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const ok = await waitForHttpReady(`http://127.0.0.1:${port}/docs`, 25_000);
  if (!ok) {
    child.kill('SIGKILL');
    throw new Error(`VITE_DEV_START_TIMEOUT:127.0.0.1:${port}`);
  }
  return child;
}

async function walkRenderedSite(baseUrl: string, outDir: string): Promise<RouteAudit[]> {
  const browser = await chromium.launch({ headless: true });
  const results: RouteAudit[] = [];
  try {
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });

    for (const route of TARGET_ROUTES) {
      const page = await desktopCtx.newPage();
      const consoleErrors: string[] = [];
      const httpFailures: string[] = [];
      page.on('console', (m) => {
        const txt = m.text();
        if (m.type() === 'error' && !txt.includes('502 (Bad Gateway)')) consoleErrors.push(txt);
      });
      page.on('response', (r) => {
        if (r.status() >= 400 && !r.url().includes('/api/jurisdictions')) {
          httpFailures.push(`${r.status()} ${r.url()}`);
        }
      });

      const t0 = performance.now();
      await page.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle', timeout: 30_000 });
      if (route.startsWith('/docs')) {
        await page.waitForSelector('[data-testid="docs-article"]', { timeout: 15_000 });
        await page.waitForTimeout(150);
      }
      const loadMs = Math.round(performance.now() - t0);

      const metrics = await page.evaluate(() => {
        const surface = document.querySelector('.xln-minimal, .docs-shell') ?? document.body;
        const article = document.querySelector('[data-testid="docs-article"]') ?? surface;
        const text = article.textContent ?? '';
        const fullText = document.body.textContent ?? '';
        const paragraphs = [...article.querySelectorAll('p')].map(
          (p) => (p.textContent ?? '').trim().split(/\s+/).filter(Boolean).length,
        );
        const isGreenRgb = (val: string): boolean => {
          const m = val.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
          if (!m) return false;
          const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
          return g - Math.max(r, b) > 25;
        };
        const greenElements = [...document.querySelectorAll('*')].filter((el) => {
          const cs = window.getComputedStyle(el);
          return isGreenRgb(cs.backgroundColor) || isGreenRgb(cs.color) || isGreenRgb(cs.borderTopColor);
        }).length;
        return {
          title: (document.querySelector('.doc-title, h1')?.textContent ?? document.title).trim(),
          mathBlocks: document.querySelectorAll('.docs-math-block').length,
          inlineMath: document.querySelectorAll('.docs-math-inline-rendered').length,
          diagrams: document.querySelectorAll('.docs-diagram').length,
          sims: document.querySelectorAll('.xln-sim-widget').length,
          trails: document.querySelectorAll('.xln-trail-cue').length,
          footnotes: document.querySelectorAll('sup a[href^="#fn-note-"]').length,
          pagerLinks: document.querySelectorAll('.docs-pager-card').length,
          maxParagraphWords: paragraphs.length ? Math.max(...paragraphs) : 0,
          rawLatexLeaks: (text.match(/\$\$|\\operatorname\{|\\lfloor|\\lvert|\\rvert|XLNCODE|\{,\}/g) ?? []).length,
          rawDollarSlashLeaks: (text.match(/\\\$/g) ?? []).length,
          rawMermaidLeaks: document.querySelectorAll('code.language-mermaid, code.language-xln-sim, code.language-xln-trail').length,
          rawFootnoteLeaks: (text.match(/\[\^\d+\]/g) ?? []).length,
          authorLeaks: (fullText.match(/Egor Homakov|h@xln\.finance|\bAuthor:/gi) ?? []).length,
          greenElements,
          surfaceBg: window.getComputedStyle(surface).backgroundColor,
          desktopOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        };
      });

      const slug = route === '/' ? 'landing' : route.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '');
      const screenshotPath = join(outDir, `${slug}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      await page.close();

      const mPage = await mobileCtx.newPage();
      await mPage.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle', timeout: 30_000 });
      if (route.startsWith('/docs')) {
        await mPage.waitForSelector('[data-testid="docs-article"]', { timeout: 15_000 });
      }
      const mobileOverflowPx = await mPage.evaluate(
        () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      );
      await mPage.close();

      results.push({
        route,
        loadMs,
        ...metrics,
        mobileOverflowPx,
        consoleErrors,
        httpFailures,
        screenshotPath,
      });
    }
    await desktopCtx.close();
    await mobileCtx.close();
  } finally {
    await browser.close();
  }
  return results;
}

function runCliPrompt(bin: string, args: readonly string[], prompt: string, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, [...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: `/Users/ra/.local/bin:/Users/ra/.bun/bin:/opt/homebrew/bin:${process.env['PATH'] ?? ''}` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`COMMITTEE_TIMEOUT:${bin}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        rejectPromise(new Error(`COMMITTEE_EXIT_${code}:${stderr.slice(0, 400)}`));
        return;
      }
      resolvePromise(stdout.trim());
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function buildPanelPrompt(seatInstruction: string, browserSummary: string): string {
  return [
    'You are serving on the XLN Institutional Review Committee (strictly READ-ONLY; touch zero files).',
    'Target audience bar: sovereign central bankers/policymakers, tier-1 commercial bank chief architects, Stripe/Adyen payments principals, Coinbase/Anchorage custody CTOs, and Paradigm mechanism-design researchers — NEVER retail crypto hype.',
    '',
    '### Live Headless Browser Walk Telemetry (Actual Rendered DOM on / and /docs)',
    browserSummary,
    '',
    '### Files to Inspect (Read-Only)',
    '- Live minimalist monochrome web surface (Stripe × Paradigm aesthetic: `#ffffff` canvas, `#0a0a0b` ink, `#64748b` muted slate, `1px solid #e5e7eb` hairlines, zero neon/green, zero personal author attribution): `frontend/src/lib/components/Topbar.svelte`, `frontend/src/lib/components/Landing/page/LandingPage.svelte`, `frontend/src/lib/components/Landing/page/landing-page.css`, `frontend/src/lib/components/Views/DocsView.svelte`, `frontend/src/lib/docs/{markdown-prepare,math-renderer,diagram-renderer,docs-editorial.css}`',
    '- Core canon: `docs/core/{uft,jea-machines,invariant,clauses-and-books,qa,rjea-architecture}.md`, `docs/architecture/{contracts,hanko}.md`, `docs/{glossary,intro,readme}.md`, `readme.md`',
    '',
    seatInstruction,
    '',
    '### Required Output Per Assigned Seat (Markdown)',
    'For EACH assigned seat output:',
    '1. `SCORE: <integer>/1000` (equal average of: Technical/Policy Rigor, Institutional Trust & Tone, Web Reading & Visual Craft, Executive Persuasiveness — show all 4 sub-scores).',
    '2. **First-30-Second Gut Impression:** 2–3 vivid sentences on how walking `/` and `/docs` feels to this exact decision-maker.',
    '3. **What Convinces Me:** 2 concrete details with `file:line`.',
    '4. **Remaining Skepticism / Top Polish Lever (to reach 960+/1000):** 1–2 surgical, high-leverage improvements.',
  ].join('\n');
}

async function main(): Promise<void> {
  const outDir = resolve(parseArg('--out') ?? `/tmp/xln-committee-${Date.now()}`);
  const browserOnly = process.argv.includes('--browser-only');
  mkdirSync(outDir, { recursive: true });

  const externalUrl = parseArg('--url');
  let viteProc: ChildProcess | null = null;
  const port = 4179;
  const baseUrl = externalUrl ?? `http://127.0.0.1:${port}`;

  try {
    if (!externalUrl) {
      const copyProc = Bun.spawnSync(['bun', 'frontend/copy-static-files.js'], { cwd: REPO_ROOT });
      if (copyProc.exitCode !== 0) throw new Error('STATIC_COPY_FAILED');
      viteProc = await startEphemeralVite(port);
    }

    const audits = await walkRenderedSite(baseUrl, outDir);
    writeFileSync(join(outDir, 'browser-walk.json'), JSON.stringify(audits, null, 2));

    const browserTable = [
      '| Route | ms | Bg | GreenEls | AuthorLeaks | Math (blk/inl) | Diag/Sim/3D | Footnotes | Leaks (LaTeX/\\$/Mmd/Fn) | Overflow (D/M px) | Errors |',
      '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|',
      ...audits.map(
        (a) =>
          `| \`${a.route}\` | ${a.loadMs} | \`${a.surfaceBg}\` | ${a.greenElements} | ${a.authorLeaks} | ${a.mathBlocks}/${a.inlineMath} | ${a.diagrams}/${a.sims}/${a.trails} | ${a.footnotes} | ${a.rawLatexLeaks}/${a.rawDollarSlashLeaks}/${a.rawMermaidLeaks}/${a.rawFootnoteLeaks} | ${a.desktopOverflowPx}/${a.mobileOverflowPx} | ${a.consoleErrors.length + a.httpFailures.length} |`,
      ),
    ].join('\n');

    console.log('=== LIVE BROWSER WALK ===\n' + browserTable + '\n');
    if (browserOnly) {
      console.log(`Saved browser walk + screenshots to ${outDir}`);
      return;
    }

    const claudeArgs = (model: string) => [
      '-p', '--model', model, '--tools', 'Read,Glob,Grep',
      '--allowedTools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--strict-mcp-config',
    ];
    const astraOut = join(outDir, 'seat-coinbase.md');

    const [opusText, fableText] = await Promise.all([
      runCliPrompt(
        '/opt/homebrew/bin/claude',
        claudeArgs('claude-opus-5-5'),
        buildPanelPrompt(
          'Evaluate TWO distinct seats:\n' +
          '- **Seat 1: Central Bank Deputy Governor & Financial Stability Policymaker** (ECB T2 / Fed / BIS PFMI lens: systemic risk, Diamond-Dybvig honesty, legal/settlement finality, regulatory clarity, zero retail hype).\n' +
          '- **Seat 5: Frontier Mechanism-Design & Protocol Partner** (Paradigm / Stanford lens: Int512/Int768 exactness, Unilateral Exit Theorem, Swap free-look game theory, HashLadder cross-J bounds, falsifiability).',
          browserTable,
        ),
        240_000,
      ),
      runCliPrompt(
        '/opt/homebrew/bin/claude',
        claudeArgs('claude-fable-5-2'),
        buildPanelPrompt(
          'Evaluate TWO distinct seats:\n' +
          '- **Seat 2: Tier-1 Commercial Bank Chief Architect** (JPMorgan / Citi Treasury & Correspondent Banking lens: bilateral credit lines, BatchScratch liquidity velocity, BCD corporate governance, clarity of terminology).\n' +
          '- **Seat 3: Global FinTech & Payments Infrastructure Principal** (Stripe / Adyen / Wise lens: 60-second executive readability, live web typography/math/diagram rendering, inbound flow UX without pre-locked capital, fee drag).',
          browserTable,
        ),
        240_000,
      ),
      runCliPrompt(
        '/opt/homebrew/bin/codex',
        ['exec', '--ephemeral', '--no-subagents', '-s', 'read-only', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="xhigh"', '-c', 'model_reasoning_summary="none"', '-o', astraOut, '-'],
        buildPanelPrompt(
          'Evaluate ONE seat:\n' +
          '- **Seat 4: Regulated Crypto Exchange & Institutional Custody CTO** (Coinbase / Anchorage lens: provable client accounts vs CEX screenshots, EVM + native TRON multi-J custody, Hanko board rotation & 7-day grace risk, watchtower exit safety).',
          browserTable,
        ),
        300_000,
      ),
    ]);

    writeFileSync(join(outDir, 'seat-centralbank-paradigm.md'), opusText);
    writeFileSync(join(outDir, 'seat-banker-stripe.md'), fableText);
    const astraText = existsSync(astraOut) ? await Bun.file(astraOut).text() : '';

    const combined = [
      '# XLN Institutional Review Committee Report',
      '',
      '## 1. Live Browser Walk Telemetry',
      browserTable,
      '',
      '## 2. Seat 1 (Central Bank / Policymaker) & Seat 5 (Paradigm / Mechanism Partner) — Opus 5.5',
      opusText,
      '',
      '## 3. Seat 2 (Commercial Bank Architect) & Seat 3 (Stripe / FinTech Principal) — Fable 5.2',
      fableText,
      '',
      '## 4. Seat 4 (Coinbase / Custody CTO) — Astra 6.2',
      astraText,
    ].join('\n');

    const reportPath = join(outDir, 'committee-report.md');
    writeFileSync(reportPath, combined);
    const scores = [...combined.matchAll(/SCORE:\s*(\d{3,4})\s*\/\s*1000/gi)].map((m) => Number(m[1]));
    const mean = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : 'n/a';
    console.log(`=== COMMITTEE COMPLETE: seats=${scores.length} scores=[${scores.join(', ')}] mean=${mean}/1000 ===`);
    console.log(`Report: ${reportPath}`);
  } finally {
    if (viteProc) viteProc.kill('SIGTERM');
  }
}

await main();
