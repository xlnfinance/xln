import { isRecord } from '@xln/core/support/boundary-guards';
import { stripUnclosedActionFence } from './markdown';

export type CopilotHighlightAction = Readonly<{
  type: 'highlight';
  route?: string;
  target: string;
  label: string;
  note?: string;
}>;

export type CopilotWalkthroughAction = Readonly<{
  type: 'walkthrough';
  title: string;
  steps: readonly Readonly<{ route: string; target: string; instruction: string }>[];
}>;

export type CopilotDraftTxKind = 'pay' | 'swap' | 'move' | 'credit_limit' | 'collateral' | 'dispute_sim';

export type CopilotDraftTxAction = Readonly<{
  type: 'draft_tx';
  kind: CopilotDraftTxKind;
  rationale: string;
  params: Readonly<Record<string, string | number>>;
}>;

export type CopilotDraftClauseAction = Readonly<{
  type: 'draft_clause';
  contractName: string;
  rulesSummary: string;
  soliditySource: string;
}>;

export type CopilotAction =
  | CopilotHighlightAction
  | CopilotWalkthroughAction
  | CopilotDraftTxAction
  | CopilotDraftClauseAction;

export type ParsedCopilotReply = Readonly<{
  text: string;
  actions: readonly CopilotAction[];
}>;

const DRAFT_TX_KINDS: ReadonlySet<string> = new Set<CopilotDraftTxKind>([
  'pay',
  'swap',
  'move',
  'credit_limit',
  'collateral',
  'dispute_sim',
]);

const isDraftTxKind = (value: unknown): value is CopilotDraftTxKind =>
  typeof value === 'string' && DRAFT_TX_KINDS.has(value);

const MAX_SYSTEM_PROMPT_CHARS = 6_500;
const ACTION_FENCE_RE = /```xln-action\s*\r?\n([\s\S]*?)```/gi;

const nonEmpty = (value: unknown, maxLen: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
};

const safeRoute = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.startsWith('/') && !trimmed.startsWith('//') && trimmed.length <= 160
    ? trimmed
    : undefined;
};

export function parseCopilotAction(raw: unknown): CopilotAction | null {
  if (!isRecord(raw)) return null;
  const kind = raw['type'];

  if (kind === 'highlight') {
    const target = nonEmpty(raw['target'], 160);
    const label = nonEmpty(raw['label'], 80);
    if (!target || !label) return null;
    const rawRoute = raw['route'];
    const route = rawRoute === undefined ? undefined : safeRoute(rawRoute);
    if (rawRoute !== undefined && !route) return null;
    const note = nonEmpty(raw['note'], 280) ?? undefined;
    return {
      type: 'highlight',
      target,
      label,
      ...(route ? { route } : {}),
      ...(note ? { note } : {}),
    };
  }

  if (kind === 'walkthrough') {
    const title = nonEmpty(raw['title'], 80);
    const rawSteps = raw['steps'];
    if (!title || !Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 12) {
      return null;
    }
    const steps: Array<{ route: string; target: string; instruction: string }> = [];
    for (const item of rawSteps) {
      if (!isRecord(item)) return null;
      const route = safeRoute(item['route']);
      const target = nonEmpty(item['target'], 160);
      const instruction = nonEmpty(item['instruction'], 280);
      if (!route || !target || !instruction) return null;
      steps.push({ route, target, instruction });
    }
    return { type: 'walkthrough', title, steps };
  }

  if (kind === 'draft_tx') {
    const txKind = raw['kind'];
    const rationale = nonEmpty(raw['rationale'], 280);
    const paramsRaw = raw['params'];
    if (!isDraftTxKind(txKind) || !rationale || !isRecord(paramsRaw)) {
      return null;
    }
    const params: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(paramsRaw).slice(0, 12)) {
      if (typeof v === 'string' && v.length <= 200) params[k] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) params[k] = v;
    }
    return {
      type: 'draft_tx',
      kind: txKind,
      rationale,
      params,
    };
  }

  if (kind === 'draft_clause') {
    const contractName = nonEmpty(raw['contractName'], 64);
    const rulesSummary = nonEmpty(raw['rulesSummary'], 280);
    const soliditySource = nonEmpty(raw['soliditySource'], 12_000);
    if (!contractName || !rulesSummary || !soliditySource) return null;
    return { type: 'draft_clause', contractName, rulesSummary, soliditySource };
  }

  return null;
}

export function parseCopilotReply(
  markdown: string,
  options?: Readonly<{ streaming?: boolean }>,
): ParsedCopilotReply {
  const actions: CopilotAction[] = [];
  const withoutClosed = markdown.replace(ACTION_FENCE_RE, (_match, body: string) => {
    try {
      const parsed = parseCopilotAction(JSON.parse(body.trim()));
      if (parsed) {
        actions.push(parsed);
        return '';
      }
    } catch {
      // Leave malformed blocks out of actions without throwing.
    }
    return '';
  });
  const text = (options?.streaming ? stripUnclosedActionFence(withoutClosed) : withoutClosed).trim();
  return { text, actions };
}

const BASE_SYSTEM_PROMPT = [
  'You are the XLN AI Treasury Copilot inside the wallet.',
  'Use strict JEA terminology: Jurisdiction, Entity, Account, Runtime, Collateralized, Unsecured, Hanko.',
  'Be concise, exact, and never invent balances or keys. Never ask for seeds, mnemonics, or private keys.',
  'You cannot sign or send transactions directly; you only guide the user, highlight UI controls, and prepare read-only drafts for explicit human review.',
  'When pointing at a control on screen or proposing a draft, emit a fenced ```xln-action JSON block:',
  '  {"type":"highlight","route":"/pay","target":"home-pay","label":"Pay button","note":"Click to open Pay."}',
  '  {"type":"walkthrough","title":"Check safety","steps":[{"route":"/","target":"home-pay","instruction":"..."}]}',
  '  {"type":"draft_tx","kind":"pay|swap|move|credit_limit|collateral|dispute_sim","rationale":"...","params":{}}',
  '  {"type":"draft_clause","contractName":"CustomClause","rulesSummary":"...","soliditySource":"// SPDX-License-Identifier: MIT\\n..."}',
  'draft_tx params: pay {to, token, amount, memo}; swap {fromToken, toToken, amount, hubId}, the person sets the price; move {from, to, token, amount, hubId} where from and to are external, reserve or account; the others {counterpartyId, token}. A token is its symbol, amount is a decimal string, an id is the full 0x Entity id from the context.',
  'Only reference target IDs present in LIVE_READONLY_CONTEXT.screen.visibleTargets or well-known wallet routes.',
].join('\n');

export function buildCopilotSystemPrompt(contextJson?: string): string {
  if (!contextJson) return BASE_SYSTEM_PROMPT;
  const combined = `${BASE_SYSTEM_PROMPT}\n\nLIVE_READONLY_CONTEXT:\n${contextJson}`;
  return combined.length <= MAX_SYSTEM_PROMPT_CHARS
    ? combined
    : combined.slice(0, MAX_SYSTEM_PROMPT_CHARS);
}
