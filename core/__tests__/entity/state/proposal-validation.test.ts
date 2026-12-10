import { expect, test } from 'bun:test';

import { validateEntityProposals } from '../../../entity/state/proposal-validation';
import { FinancialDataCorruptionError } from '../../../protocol/boundary/validation-primitives';

const PROP_ID = `prop_${'a'.repeat(64)}`;
const HEX32 = `0x${'b'.repeat(64)}`;

const makeValidProposal = (overrides: Record<string, unknown> = {}) => ({
  id: PROP_ID,
  proposer: '0x1111111111111111111111111111111111111111',
  boardHash: HEX32,
  boardEpoch: 1,
  actionHash: HEX32,
  votes: new Map(),
  created: 1700000000000,
  ...overrides,
});

test('validateEntityProposals accepts a valid proposal map', () => {
  const proposals = new Map([[PROP_ID, makeValidProposal()]]);
  validateEntityProposals(proposals, 'EntityState');
});

test('validateEntityProposals rejects non-string boardHash/actionHash with hex toString()', () => {
  const arrayBoardHash = new Map([[PROP_ID, makeValidProposal({ boardHash: [HEX32] })]]);
  const objActionHash = new Map([[PROP_ID, makeValidProposal({ actionHash: { toString: () => HEX32 } })]]);

  expect(() => validateEntityProposals(arrayBoardHash, 'EntityState')).toThrow(FinancialDataCorruptionError);
  expect(() => validateEntityProposals(objActionHash, 'EntityState')).toThrow(FinancialDataCorruptionError);
});

test('validateEntityProposals throws FinancialDataCorruptionError (not TypeError) on null-prototype or Symbol hashes', () => {
  const nullProtoBoardHash = new Map([[PROP_ID, makeValidProposal({ boardHash: Object.create(null) })]]);
  const symbolActionHash = new Map([[PROP_ID, makeValidProposal({ actionHash: Symbol('hash') })]]);

  expect(() => validateEntityProposals(nullProtoBoardHash, 'EntityState')).toThrow(FinancialDataCorruptionError);
  expect(() => validateEntityProposals(symbolActionHash, 'EntityState')).toThrow(FinancialDataCorruptionError);
});

test('validateEntityProposals rejects duplicate pending proposals from the same proposer', () => {
  const propId2 = `prop_${'c'.repeat(64)}`;
  const proposals = new Map([
    [PROP_ID, makeValidProposal({ id: PROP_ID, proposer: '0xAbCd' })],
    [propId2, makeValidProposal({ id: propId2, proposer: '0xabcd' })],
  ]);
  expect(() => validateEntityProposals(proposals, 'EntityState')).toThrow(FinancialDataCorruptionError);
});
