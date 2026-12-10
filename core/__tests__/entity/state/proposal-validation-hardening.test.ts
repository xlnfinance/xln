import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { validateEntityProposals } from '../../../entity/state/proposal-validation';
import { FinancialDataCorruptionError } from '../../../protocol/boundary/validation-primitives';

const PROP_ID = `prop_${'a'.repeat(64)}`;
const HASH_A = `0x${'11'.repeat(32)}`;
const HASH_B = `0x${'22'.repeat(32)}`;

const makeProposal = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: PROP_ID,
  proposer: '0x1111111111111111111111111111111111111111',
  boardHash: HASH_A,
  boardEpoch: 1,
  actionHash: HASH_B,
  votes: new Map<unknown, unknown>([
    ['0x1111111111111111111111111111111111111111', 'yes'],
    ['0x2222222222222222222222222222222222222222', { choice: 'no', comment: 'needs audit' }],
  ]),
  created: 1_700_000_000_000,
  ...overrides,
});

describe('entity proposal-validation security hardening', () => {
  it('accepts valid proposals with canonical string and structured votes', () => {
    const proposals = new Map([[PROP_ID, makeProposal()]]);
    assert.doesNotThrow(() => validateEntityProposals(proposals, 'entity'));
  });

  it('rejects toString-spoofing objects, Symbol, and null-prototype values in boardHash/actionHash', () => {
    const spoof = { toString: () => HASH_A };
    for (const bad of [spoof, Symbol('h'), Object.create(null)]) {
      assert.throws(
        () => validateEntityProposals(new Map([[PROP_ID, makeProposal({ boardHash: bad })]]), 'entity'),
        FinancialDataCorruptionError,
      );
      assert.throws(
        () => validateEntityProposals(new Map([[PROP_ID, makeProposal({ actionHash: bad })]]), 'entity'),
        FinancialDataCorruptionError,
      );
    }
  });

  it('rejects prototype-inherited required fields and prototype-inherited status', () => {
    const proto = makeProposal();
    const inherited = Object.create(proto);
    assert.throws(
      () => validateEntityProposals(new Map([[PROP_ID, inherited]]), 'entity'),
      FinancialDataCorruptionError,
    );

    const statusProto = { status: 'approved' };
    const withInheritedStatus = Object.assign(Object.create(statusProto), makeProposal());
    assert.throws(
      () => validateEntityProposals(new Map([[PROP_ID, withInheritedStatus]]), 'entity'),
      FinancialDataCorruptionError,
    );
  });

  it('rejects non-canonical whitespace in proposer', () => {
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([[PROP_ID, makeProposal({ proposer: ' 0x1111111111111111111111111111111111111111 ' })]]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
  });

  it('rejects null/invalid vote entries and case-insensitive duplicate voter keys', () => {
    // null vote would crash consensus votePower(typeof null === 'object' -> rawVote.choice)
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([[PROP_ID, makeProposal({ votes: new Map([['0xabc', null]]) })]]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([[PROP_ID, makeProposal({ votes: new Map([['0xabc', 'approve']]) })]]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([[PROP_ID, makeProposal({ votes: new Map([['0xabc', { choice: 'yes', comment: 123 }]]) })]]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([
            [
              PROP_ID,
              makeProposal({
                votes: new Map([
                  ['0xAbC', 'yes'],
                  ['0xabc', 'yes'],
                ]),
              }),
            ],
          ]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
    assert.throws(
      () =>
        validateEntityProposals(
          new Map([[PROP_ID, makeProposal({ votes: new Map([[Symbol('v'), 'yes']]) })]]),
          'entity',
        ),
      FinancialDataCorruptionError,
    );
  });
});
