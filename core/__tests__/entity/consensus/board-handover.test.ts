import { describe, expect, test } from 'bun:test';
import {
  getBoardHandoverFrameConfig,
  getPendingBoardHandoverConfig,
} from '../../../entity/consensus/authority/board-handover';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { EntityState } from '../../../entity/types';
import type { EntityTx } from '../../../types/entity-tx';

const mockEnv = {} as EntityRuntimeContext;

const baseState = {
  entityId: '0x1111111111111111111111111111111111111111111111111111111111111111',
  height: 1,
  config: {
    mode: 'proposer-based',
    validators: ['0x1111111111111111111111111111111111111111'],
    shares: { '0x1111111111111111111111111111111111111111': 1n },
    threshold: 1n,
  },
} as unknown as EntityState;

describe('board-handover preauthentication guards', () => {
  test('rejects non-array txs with FailureDispositionError instead of TypeError', () => {
    expect(() =>
      getBoardHandoverFrameConfig(mockEnv, baseState, null as unknown as EntityTx[]),
    ).toThrow(FailureDispositionError);
  });

  test('rejects sparse or null-element handover frame shapes without crashing', () => {
    const sparse = new Array(2) as unknown as EntityTx[];
    sparse[1] = { type: 'boardHandover', data: { board: baseState.config } } as unknown as EntityTx;
    expect(() => getBoardHandoverFrameConfig(mockEnv, baseState, sparse)).toThrow(
      FailureDispositionError,
    );

    const withNull = [
      null,
      { type: 'boardHandover', data: { board: baseState.config } },
    ] as unknown as EntityTx[];
    expect(() => getBoardHandoverFrameConfig(mockEnv, baseState, withNull)).toThrow(
      FailureDispositionError,
    );
  });

  test('rejects missing or non-object boardHandover payload with FailureDispositionError', () => {
    const missingData = [{ type: 'boardHandover' }] as unknown as EntityTx[];
    expect(() => getPendingBoardHandoverConfig(baseState, missingData)).toThrow(
      FailureDispositionError,
    );

    const arrayBoard = [
      { type: 'boardHandover', data: { board: [] } },
    ] as unknown as EntityTx[];
    expect(() => getPendingBoardHandoverConfig(baseState, arrayBoard)).toThrow(
      FailureDispositionError,
    );
  });

  test('handles malformed j_event blocks/events safely and rejects missing activation', () => {
    const malformedJEvent = [
      {
        type: 'j_event',
        data: {
          blocks: [
            null,
            { events: [null, { type: 'BoardActivated', data: { entityId: 123 } }] },
          ],
        },
      },
      {
        type: 'boardHandover',
        data: { board: baseState.config },
      },
    ] as unknown as EntityTx[];

    expect(() => getBoardHandoverFrameConfig(mockEnv, baseState, malformedJEvent)).toThrow(
      FailureDispositionError,
    );
  });
});
