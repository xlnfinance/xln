import { expect, test } from 'bun:test';
import { buildCopilotSystemPrompt, parseCopilotAction, parseCopilotReply } from './protocol';

test('parseCopilotReply extracts valid xln-action blocks and strips them from prose', () => {
  const reply = [
    'Use Pay to send funds.',
    '```xln-action',
    '{"type":"highlight","route":"/pay","target":"home-pay","label":"Pay","note":"Start here"}',
    '```',
    '```xln-action',
    '{"type":"draft_tx","kind":"pay","rationale":"Pay Hub1","params":{"amount":"10"}}',
    '```',
    '```xln-action',
    '{"type":"highlight","route":"//evil.example","target":"x","label":"bad"}',
    '```',
    '```xln-action',
    '{not valid json}',
    '```',
  ].join('\n');

  const parsed = parseCopilotReply(reply);
  expect(parsed.text).toBe('Use Pay to send funds.');
  expect(parsed.actions).toHaveLength(2);
  expect(parsed.actions[0]).toEqual({
    type: 'highlight',
    route: '/pay',
    target: 'home-pay',
    label: 'Pay',
    note: 'Start here',
  });
  expect(parsed.actions[1]).toEqual({
    type: 'draft_tx',
    kind: 'pay',
    rationale: 'Pay Hub1',
    params: { amount: '10' },
  });
});

test('parseCopilotAction rejects unknown types and oversized walkthroughs', () => {
  expect(parseCopilotAction({ type: 'execute_tx' })).toBeNull();
  expect(parseCopilotAction({ type: 'draft_tx', kind: 'sign_all', rationale: 'nope', params: {} })).toBeNull();
  expect(parseCopilotAction({ type: 'walkthrough', title: 'too many', steps: Array(13).fill({ route: '/', target: 'a', instruction: 'b' }) })).toBeNull();
});

test('buildCopilotSystemPrompt stays strictly under 6500 chars', () => {
  expect(buildCopilotSystemPrompt('{"ok":true}').length).toBeLessThanOrEqual(6_500);
  expect(buildCopilotSystemPrompt('x'.repeat(10_000)).length).toBeLessThanOrEqual(6_500);
});

test('parseCopilotReply with streaming strips unclosed xln-action fence', () => {
  const partial = 'Opening Pay.\n```xln-action\n{"type":"highlight","target":"home-pay"';
  expect(parseCopilotReply(partial, { streaming: true })).toEqual({
    text: 'Opening Pay.',
    actions: [],
  });

  const closedThenUnclosed = [
    'Use Pay.',
    '```xln-action',
    '{"type":"highlight","route":"/pay","target":"home-pay","label":"Pay"}',
    '```',
    '```XLN-ACTION',
    '{"type":"draft_tx","kind":"pay"',
  ].join('\n');
  expect(parseCopilotReply(closedThenUnclosed, { streaming: true })).toEqual({
    text: 'Use Pay.',
    actions: [{ type: 'highlight', route: '/pay', target: 'home-pay', label: 'Pay' }],
  });
});
