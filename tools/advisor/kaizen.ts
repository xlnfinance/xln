#!/usr/bin/env bun
/**
 * XLN Kaizen Engine CLI.
 *
 * Orchestrates multi-family read-only expert boards across the 10-surface
 * Coverage Wheel while enforcing the hard rolling $10/hr paid-model budget.
 * Uses local authenticated CLIs (`codex`, `pi`, `claude`) and stores ephemeral
 * budget/coverage telemetry under `/tmp` so working trees stay clean.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

type Provider = 'codex' | 'claude' | 'pi';
type PersonaId = 'red-team' | 'assassin' | 'architect' | 'verifier' | 'gatekeeper';
type SurfaceId =
  | 'contracts' | 'consensus' | 'exchange' | 'lending-rebalance' | 'storage-recovery'
  | 'network-relay' | 'jurisdictions-tvm' | 'wallet-react' | 'wallet-svelte' | 'gates-tooling';

type SeatSpec = { persona: PersonaId; provider: Provider; model: string };
type BudgetEntry = {
  id: string; ts: number; provider: Provider; model: string;
  reservedUsd: number; actualUsd: number | null; status: 'reserved' | 'settled' | 'failed';
  sha: string; surface: string;
};
type CoverageState = Record<string, { sha: string; ts: number; outDir: string }>;

const ROLLING_WINDOW_MS = 60 * 60 * 1000;
const ROLLING_CAP_USD = 10;
const BUDGET_LOG = '/tmp/xln-kaizen-budget.jsonl';
const COVERAGE_FILE = '/tmp/xln-kaizen-coverage.json';
const REPO_ROOT = resolve(import.meta.dir, '../..');

const SURFACES: Record<SurfaceId, { paths: readonly string[]; focus: string }> = {
  contracts: { paths: ['jurisdictions/solidity/'], focus: 'Solidity invariants, EIP-170 size, dispute/debt/Hanko' },
  consensus: { paths: ['core/account/consensus/', 'core/entity/consensus/', 'core/runtime/frame/'], focus: 'RJEA purity, frame cascade, replay, reject policy' },
  exchange: { paths: ['core/books/swap/', 'core/entity/tx/handlers/account/orderbook/', 'core/extensions/cross-j/'], focus: 'Orderbook matching, conservation, cross-j pulls' },
  'lending-rebalance': { paths: ['core/account/tx/handlers/balance/lending.ts', 'core/account/tx/handlers/rebalance/', 'core/books/lend/'], focus: 'Exact debt/savings accrual, credit & rebalance invariants' },
  'storage-recovery': { paths: ['core/node/storage/', 'core/node/watchtower/'], focus: 'Path-keyed WAL, recovery conflict fail-closed, watchtower' },
  'network-relay': { paths: ['core/node/network/', 'core/protocol/crypto/'], focus: 'Relay auth, sealed-box AEAD, peer isolation, PQ readiness' },
  'jurisdictions-tvm': { paths: ['core/jurisdiction/adapter/'], focus: 'EVM & native TRON parity, finality, gas/energy safety' },
  'wallet-react': { paths: ['ui/src/'], focus: 'Flagship React wallet precision, truthfulness, UX craft' },
  'wallet-svelte': { paths: ['frontend/src/'], focus: 'Svelte wallet shell parity, vault recovery, runtime bridge' },
  'gates-tooling': { paths: ['core/scripts/checks/', 'tools/', 'core/scenarios/'], focus: 'Release gates, fast checks, scenario coverage, dead code' },
};

const PERSONAS: Record<PersonaId, { title: string; charter: string }> = {
  'red-team': {
    title: 'Red-Team Cryptographer & Protocol Breaker',
    charter: 'Find exploitable security, fund-loss, replay, race, signer-authority, or liveness flaws. Every finding must cite exact file:line and a concrete exploit path.',
  },
  assassin: {
    title: 'Complexity & LOC Assassin',
    charter: 'Find dead code, duplicated logic, bloated abstractions, and bytecode/bundle fat. Every proposal must be strictly net-negative LOC with exact deletion targets and WHY it is safe.',
  },
  architect: {
    title: 'Fintech Product & UX Architect',
    charter: 'Audit financial truthfulness, numeric precision, failure states, balance-sheet clarity, and propose 1-2 high-leverage product/UX improvements that fit the existing runtime.',
  },
  verifier: {
    title: 'Determinism, WAL & Recovery Verifier',
    charter: 'Audit RJEA determinism (no wall clock/randomness), positional output ordering, WAL replay safety, and fail-closed crash/tower recovery.',
  },
  gatekeeper: {
    title: 'CI Gate & Test Coverage Optimizer',
    charter: 'Identify untested critical boundaries, fragile assertions, redundant checks, and concrete minimal regression tests that raise real defect detection.',
  },
};

// Proven 3-family board: OpenAI (gpt-6.3-astra via codex) + xAI (grok-4.7 via pi) + DeepSeek (openrouter/deepseek/deepseek-chat via pi).
const DEFAULT_BOARD: readonly SeatSpec[] = [
  { persona: 'red-team', provider: 'codex', model: 'gpt-6.3-astra' },
  { persona: 'assassin', provider: 'pi', model: 'xai/grok-4.7' },
  { persona: 'architect', provider: 'pi', model: 'openrouter/deepseek/deepseek-chat' },
];

const isPaidProvider = (provider: Provider): boolean => provider === 'claude' || provider === 'pi';

const runCmd = (
  bin: string, args: readonly string[], opts: { cwd?: string; timeoutMs: number },
): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolvePromise) => {
    const child = spawn(bin, [...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: { ...process.env, PATH: `/Users/ra/.bun/bin:/opt/homebrew/bin:${process.env['PATH'] ?? ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, opts.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
  });

const readBudgetEntries = (): BudgetEntry[] => {
  if (!existsSync(BUDGET_LOG)) return [];
  return readFileSync(BUDGET_LOG, 'utf8')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as BudgetEntry);
};

/**
 * Rolling 60m paid spend: fold every reservation to its latest status first.
 * Unresolved holds NEVER expire on a new hour; only settled spend ages out
 * after the 60-minute rolling window (AGENTS.md Quorum reservation invariant).
 */
const rollingPaidSpendUsd = (now: number): number => {
  const cutoff = now - ROLLING_WINDOW_MS;
  const latestById = new Map<string, BudgetEntry>();
  for (const entry of readBudgetEntries()) {
    latestById.set(entry.id, entry);
  }
  let total = 0;
  for (const entry of latestById.values()) {
    if (!isPaidProvider(entry.provider)) continue;
    if (entry.status !== 'settled') {
      total += entry.reservedUsd;
      continue;
    }
    if (entry.ts >= cutoff) {
      total += entry.actualUsd !== null ? entry.actualUsd : entry.reservedUsd;
    }
  }
  return Number(total.toFixed(4));
};

const recordBudget = (entry: BudgetEntry): void => {
  appendFileSync(BUDGET_LOG, `${JSON.stringify(entry)}\n`, 'utf8');
};

const readCoverage = (): CoverageState =>
  existsSync(COVERAGE_FILE) ? (JSON.parse(readFileSync(COVERAGE_FILE, 'utf8')) as CoverageState) : {};

const writeCoverage = (surface: SurfaceId, sha: string, outDir: string): void => {
  const next = { ...readCoverage(), [surface]: { sha, ts: Date.now(), outDir } };
  writeFileSync(COVERAGE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
};

const headSha = async (): Promise<string> => {
  const res = await runCmd('git', ['rev-parse', '--short', 'HEAD'], { timeoutMs: 5_000 });
  if (res.code !== 0) throw new Error(`GIT_HEAD_FAILED:${res.stderr.trim()}`);
  return res.stdout.trim();
};

const parseModelSpec = (spec: string): { provider: Provider; model: string } => {
  const colon = spec.indexOf(':');
  const provider = colon === -1 ? '' : spec.slice(0, colon);
  const model = colon === -1 ? '' : spec.slice(colon + 1);
  if ((provider !== 'codex' && provider !== 'claude' && provider !== 'pi') || !model) {
    throw new Error(`INVALID_MODEL_SPEC:${spec} (expected codex:<model>, pi:<provider>/<model>, or claude:<model>)`);
  }
  if (provider === 'pi' && !model.includes('/')) {
    throw new Error(`INVALID_PI_MODEL_SPEC:${spec} (expected pi:<piProvider>/<model>, e.g. pi:xai/grok-4.7)`);
  }
  return { provider, model };
};

const parseSeatArg = (raw: string | undefined): readonly SeatSpec[] => {
  if (!raw) return DEFAULT_BOARD;
  return raw.split(',').map((item, index) => {
    const parts = item.trim().split('=');
    const persona = parts[0] as PersonaId;
    if (!Object.prototype.hasOwnProperty.call(PERSONAS, persona)) {
      throw new Error(`INVALID_PERSONA:${String(persona)}`);
    }
    const base = DEFAULT_BOARD[index % DEFAULT_BOARD.length];
    const spec = parts[1] ? parseModelSpec(parts[1]) : { provider: base ? base.provider : 'codex', model: base ? base.model : 'gpt-6.3-astra' };
    return { persona, ...spec };
  });
};

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const parseThinkingLevel = (raw: string | undefined): string => {
  const level = raw ?? 'medium';
  if (!THINKING_LEVELS.has(level)) {
    throw new Error(`INVALID_THINKING_LEVEL:${level} (valid: ${[...THINKING_LEVELS].join(', ')})`);
  }
  return level;
};

const parseFilesArg = (raw: string | undefined): readonly string[] => {
  if (!raw) return [];
  const files = raw.split(',').map(item => item.trim()).filter(Boolean);
  for (const file of files) {
    const abs = resolve(REPO_ROOT, file);
    if (!abs.startsWith(`${REPO_ROOT}/`) || !existsSync(abs)) {
      throw new Error(`INVALID_SCOPE_FILE:${file}`);
    }
  }
  return files;
};

const buildPrompt = (
  seat: SeatSpec,
  surface: SurfaceId,
  sha: string,
  verifySha: string | null,
  files: readonly string[] = [],
): string => {
  const target = SURFACES[surface];
  const role = PERSONAS[seat.persona];
  const scopePaths = files.length > 0 ? files : target.paths;
  const verifyBlock = verifySha
    ? `1) First verify commit ${verifySha} (use git show --stat / Read on changed files) for regressions or missed edges.\n`
    : '';
  return [
    `You are sitting on the XLN Kaizen Expert Board as: ${role.title}.`,
    `Immutable repository HEAD: ${sha}. Read-only audit only (never edit files).`,
    `Charter: ${role.charter}`,
    verifyBlock + `2) Audit surface "${surface}" (${target.focus}): ${scopePaths.join(', ')}.`,
    'Output format (terse Markdown, <= 120 lines):',
    '- Section A: Verification of previous commit (PASS or exact file:line defects).',
    '- Section B: Top 3-5 concrete findings, EACH with an explicit importance score `NNN/1000` (950-1000: fund loss/theft/auth bypass; 850-949: consensus/replay/determinism/recovery/liveness break; 800-849: high-impact security/protocol hardening or major root simplification; <800: minor/cosmetic). Prioritize ONLY 800+/1000 issues with file:line, exact exploit/proof, and minimal canonical fix or deletion.',
    '- Section C: Net-negative simplification opportunities scored `NNN/1000` (exact file:line and estimated LOC/bytecode saved).',
    '- Section D: Top 2-3 high-leverage product, UX, or XLN-1000 improvement ideas scored `NNN/1000` (concrete files and expected security/simplicity/MML impact).',
  ].join('\n');
};

const splitPiModel = (spec: string): { piProvider: string; piModel: string } => {
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) throw new Error(`INVALID_PI_MODEL:${spec}`);
  return { piProvider: spec.slice(0, slash), piModel: spec.slice(slash + 1) };
};

const runSeat = async (
  seat: SeatSpec,
  prompt: string,
  outPath: string,
  budgetUsd: number,
  sha: string,
  surface: string,
  noTools = false,
  thinking = 'medium',
): Promise<{ seat: SeatSpec; ok: boolean; costUsd: number; outPath: string; error?: string }> => {
  if (seat.provider === 'codex') {
    // Clear any stale output file before spawning so a silent empty run can
    // never inherit an older report on the same SHA/surface.
    if (existsSync(outPath)) unlinkSync(outPath);
    const res = await runCmd(
      'codex',
      ['exec', '--ephemeral', '--no-subagents', '--sandbox', 'read-only', '--model', seat.model, '-c', 'model_reasoning_effort="xhigh"', '-c', 'model_reasoning_summary="none"', '-o', outPath, prompt],
      { timeoutMs: 420_000 },
    );
    const hasOutput = existsSync(outPath) && readFileSync(outPath, 'utf8').trim().length > 0;
    return { seat, ok: res.code === 0 && hasOutput, costUsd: 0, outPath, ...(res.code !== 0 || !hasOutput ? { error: res.stderr.slice(0, 300) || 'empty_output' } : {}) };
  }
  const now = Date.now();
  const used = rollingPaidSpendUsd(now);
  if (used + budgetUsd > ROLLING_CAP_USD) {
    return { seat, ok: false, costUsd: 0, outPath, error: `BUDGET_EXCEEDED:used=${used}:reserve=${budgetUsd}:cap=${ROLLING_CAP_USD}` };
  }
  const id = `${sha}-${seat.persona}-${seat.provider}-${now}`;
  recordBudget({ id, ts: now, provider: seat.provider, model: seat.model, reservedUsd: budgetUsd, actualUsd: null, status: 'reserved', sha, surface });
  if (seat.provider === 'pi') {
    if (existsSync(outPath)) unlinkSync(outPath);
    const { piProvider, piModel } = splitPiModel(seat.model);
    const toolArgs = noTools ? ['--no-tools'] : ['--tools', 'read,grep,find,ls'];
    const res = await runCmd(
      'pi',
      ['--provider', piProvider, '--model', piModel, '--thinking', thinking, '--no-session', '--no-mcp', '-p', ...toolArgs, prompt],
      { timeoutMs: 360_000 },
    );
    const output = res.stdout.trim();
    if (res.code !== 0 || output.length === 0) {
      recordBudget({ id, ts: now, provider: 'pi', model: seat.model, reservedUsd: budgetUsd, actualUsd: budgetUsd, status: 'settled', sha, surface });
      return { seat, ok: false, costUsd: budgetUsd, outPath, error: (res.stderr || res.stdout).slice(0, 300) || `exit_${res.code}` };
    }
    writeFileSync(outPath, `${output}\n`, 'utf8');
    recordBudget({ id, ts: now, provider: 'pi', model: seat.model, reservedUsd: budgetUsd, actualUsd: budgetUsd, status: 'settled', sha, surface });
    return { seat, ok: true, costUsd: budgetUsd, outPath };
  }
  const res = await runCmd(
    'claude',
    ['-p', '--model', seat.model, '--permission-mode', 'plan', '--allowedTools', 'Read,Glob,Grep', '--max-turns', '24', '--max-budget-usd', String(budgetUsd), '--output-format', 'json', prompt],
    { timeoutMs: 300_000 },
  );
  let parsed: { result?: string; total_cost_usd?: number; subtype?: string } = {};
  try { parsed = JSON.parse(res.stdout) as typeof parsed; } catch { /* non-JSON crash */ }
  const actualUsd = typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : budgetUsd;
  let wroteOutput = false;
  if (typeof parsed.result === 'string' && parsed.result.trim().length > 0) {
    writeFileSync(outPath, `${parsed.result}\n`, 'utf8');
    wroteOutput = true;
  }
  // Require fresh non-empty output from THIS invocation (never trust a stale file on disk).
  if (res.code !== 0 || !wroteOutput) {
    recordBudget({ id, ts: now, provider: 'claude', model: seat.model, reservedUsd: budgetUsd, actualUsd, status: 'settled', sha, surface });
    return { seat, ok: false, costUsd: actualUsd, outPath, error: parsed.subtype ?? (res.stderr.slice(0, 300) || `exit_${res.code}`) };
  }
  recordBudget({ id, ts: now, provider: 'claude', model: seat.model, reservedUsd: budgetUsd, actualUsd, status: 'settled', sha, surface });
  return { seat, ok: true, costUsd: actualUsd, outPath };
};

const runSmoke = async (modelSpec: string): Promise<void> => {
  const { provider, model } = parseModelSpec(modelSpec);
  const prompt = 'Compute 17 * 23 and reply with ONLY the integer digits.';
  const outPath = `/tmp/xln-kaizen-smoke-${Date.now()}.txt`;
  const result = await runSeat(
    { persona: 'verifier', provider, model },
    prompt, outPath, 0.15, await headSha(), 'smoke', true,
  );
  if (!result.ok) throw new Error(`SMOKE_FAILED:${modelSpec}:${result.error ?? 'unknown'}`);
  const text = readFileSync(outPath, 'utf8').trim();
  if (!/\b391\b/.test(text)) throw new Error(`SMOKE_WRONG_ANSWER:${modelSpec}:got=${text.slice(0, 80)}`);
  console.log(`KAIZEN_SMOKE_OK model=${modelSpec} answer=391 cost=$${result.costUsd.toFixed(4)}`);
};

const printStatus = async (): Promise<void> => {
  const sha = await headSha();
  const used = rollingPaidSpendUsd(Date.now());
  const coverage = readCoverage();
  console.log(`XLN Kaizen Status | HEAD=${sha} | Rolling 60m paid spend=$${used.toFixed(2)}/$${ROLLING_CAP_USD.toFixed(2)}`);
  const ranked = (Object.keys(SURFACES) as SurfaceId[])
    .map(id => ({ id, last: coverage[id] ?? null }))
    .sort((a, b) => (a.last?.ts ?? 0) - (b.last?.ts ?? 0));
  for (const row of ranked) {
    const stamp = row.last ? `${row.last.sha} @ ${new Date(row.last.ts).toISOString()}` : 'NEVER';
    console.log(`  - ${row.id.padEnd(18)} last=${stamp}`);
  }
  console.log(`Recommended next surface: ${ranked[0]?.id ?? 'contracts'}`);
};

const runBoard = async (args: Map<string, string>): Promise<void> => {
  const surface = args.get('--surface') as SurfaceId | undefined;
  if (!surface || !Object.prototype.hasOwnProperty.call(SURFACES, surface)) {
    throw new Error(`INVALID_SURFACE:${String(surface)} (valid: ${Object.keys(SURFACES).join(', ')})`);
  }
  const sha = await headSha();
  const verifySha = args.get('--verify') ?? null;
  const files = parseFilesArg(args.get('--files'));
  const thinking = parseThinkingLevel(args.get('--thinking'));
  const budgetUsd = Number(args.get('--budget') ?? '0.75');
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 4) {
    throw new Error(`INVALID_SEAT_BUDGET:${String(budgetUsd)}`);
  }
  const seats = parseSeatArg(args.get('--seats'));
  const outDir = `/tmp/xln-kaizen-${sha}-${surface}`;
  mkdirSync(outDir, { recursive: true });
  // Reserve sequentially before parallel launch so concurrent paid seats cannot overspend.
  const paidSeats = seats.filter(seat => isPaidProvider(seat.provider)).length;
  const projected = rollingPaidSpendUsd(Date.now()) + paidSeats * budgetUsd;
  if (projected > ROLLING_CAP_USD) {
    throw new Error(`BOARD_BUDGET_EXCEEDED:projected=${projected.toFixed(2)}:cap=${ROLLING_CAP_USD}`);
  }
  console.log(`Dispatching ${seats.length} Kaizen seats on ${surface} @ ${sha} -> ${outDir}`);
  const results = await Promise.all(
    seats.map(seat =>
      runSeat(
        seat,
        buildPrompt(seat, surface, sha, verifySha, files),
        join(outDir, `${seat.persona}-${seat.provider}-${seat.model.replaceAll('/', '_')}.md`),
        budgetUsd, sha, surface, false, thinking,
      ),
    ),
  );
  const summaryLines = [
    `# Kaizen Board Summary — ${surface} @ ${sha}`,
    `Rolling 60m paid spend after run: $${rollingPaidSpendUsd(Date.now()).toFixed(2)} / $${ROLLING_CAP_USD.toFixed(2)}`,
    '',
    ...results.map(r => `- [${r.ok ? 'OK' : 'FAIL'}] ${r.seat.persona} (${r.seat.provider}:${r.seat.model}) cost=$${r.costUsd.toFixed(4)} -> ${r.outPath}${r.error ? ` err=${r.error}` : ''}`),
  ];
  writeFileSync(join(outDir, 'summary.md'), `${summaryLines.join('\n')}\n`, 'utf8');
  if (results.some(r => r.ok)) writeCoverage(surface, sha, outDir);
  console.log(summaryLines.join('\n'));
};

const parseFlags = (argv: readonly string[]): Map<string, string> => {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token?.startsWith('--')) {
      const next = argv[i + 1];
      flags.set(token, next && !next.startsWith('--') ? next : 'true');
      if (next && !next.startsWith('--')) i += 1;
    }
  }
  return flags;
};

const main = async (): Promise<void> => {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  if (!cmd || cmd === 'status') return printStatus();
  if (cmd === 'smoke') return runSmoke(flags.get('--model') ?? 'claude:claude-sonnet-4-6');
  if (cmd === 'board') return runBoard(flags);
  throw new Error(`UNKNOWN_COMMAND:${cmd} (use status | smoke | board)`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
