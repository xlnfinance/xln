import { expect, test } from 'bun:test';
import { buildCopilotHistory, sanitizeStoredThreads } from './store';

test('sanitizeStoredThreads migrates legacy contextJson turns and replies to live: true and strips contextJson', () => {
  const legacyRaw = [
    {
      id: 't1',
      title: 'Old chat',
      updatedAt: 100,
      messages: [
        { id: 'm1', role: 'user', content: 'What is a Jurisdiction?', createdAt: 1 },
        { id: 'm2', role: 'assistant', content: 'An adjudication domain.', createdAt: 2 },
        { id: 'm3', role: 'user', content: 'My balance?', createdAt: 3, contextJson: '{"usd":{"net":12000}}' },
        { id: 'm4', role: 'assistant', content: 'You hold $12,000.', createdAt: 4 },
      ],
    },
  ];

  const { threads, migrated } = sanitizeStoredThreads(legacyRaw);
  expect(migrated).toBe(true);
  expect(threads).toHaveLength(1);
  const first = threads[0];
  expect(first).toBeDefined();
  const messages = first?.messages ?? [];
  expect(messages).toHaveLength(4);
  expect('contextJson' in (messages[2] ?? {})).toBe(false);
  expect(messages[0]?.live).toBeUndefined();
  expect(messages[1]?.live).toBeUndefined();
  expect(messages[2]?.live).toBe(true);
  expect(messages[3]?.live).toBe(true);

  expect(buildCopilotHistory(messages, false)).toEqual([
    { role: 'user', content: 'What is a Jurisdiction?' },
    { role: 'assistant', content: 'An adjudication domain.' },
  ]);
  expect(buildCopilotHistory(messages, true)).toHaveLength(4);
});
