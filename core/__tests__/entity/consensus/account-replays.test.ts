import { expect, test } from 'bun:test';
import { appendEntityMempoolTransactions } from '../../../entity/consensus/input/admission';
import { mergeEntityInputs } from '../../../entity/consensus/input/merge';
import { txFingerprint } from '../../../protocol/state/tx-multiset';
import type { EntityTx } from '../../../types/entity-tx';

const id = (digit: string) => `0x${digit.repeat(64)}`;
const hub = id('a');
const envelope = {
  fromEntityId: id('1'),
  toEntityId: hub,
  domain: { chainId: 31337, depositoryAddress: `0x${'2'.repeat(40)}` },
  disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
};
type AccountInputTx = Extract<EntityTx, { type: 'accountInput' }>;
const proposal = (tokenId: number, fromEntityId = envelope.fromEntityId): AccountInputTx => ({
  type: 'accountInput',
  data: {
    ...envelope,
    fromEntityId,
    kind: 'ack_frame',
    proposal: {
      frameHanko: '0x1234',
      frame: {
        height: 1,
        timestamp: 1000,
        jHeight: 0,
        prevFrameHash: 'genesis',
        accountStateRoot: id('3'),
        stateHash: id('4'),
        accountTxs: [{ type: 'add_delta', data: { tokenId } }],
      },
    },
  },
});
const merge = (entityTxs: EntityTx[]) =>
  mergeEntityInputs([{ entityId: hub, signerId: 'owner', entityTxs }]).flatMap(input => input.entityTxs ?? []);

test('admission in batches agrees with full body fingerprints for mixed senders and exact retries', () => {
  const inputs = Array.from({ length: 128 }, (_, i) => proposal((i % 7) + 1, id((i % 11).toString(16))));
  const seen = new Set<string>();
  const expected = inputs.filter(tx => {
    const fingerprint = txFingerprint(tx);
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
  expect(expected.length).toBe(77);
  expect(merge(inputs)).toStrictEqual(expected);
  let pending: EntityTx[] = [];
  for (let i = 0; i < inputs.length; i += 5) {
    pending = appendEntityMempoolTransactions(pending, inputs.slice(i, i + 5));
  }
  expect(pending).toStrictEqual(expected);
});

test('same headers with different bodies survive alongside an ACK and repeated user commands', () => {
  const first = proposal(1);
  const changed = proposal(2);
  const ack: EntityTx = {
    type: 'accountInput',
    data: { ...envelope, kind: 'ack', ack: { height: 1, frameHash: id('5') } },
  };
  const chat: EntityTx = { type: 'chat', data: { from: 'user', message: 'repeat' } };
  const inputs = [
    first,
    chat,
    changed,
    structuredClone(first),
    ack,
    chat,
    structuredClone(ack),
    structuredClone(changed),
  ];
  const expected = [first, chat, changed, ack, chat];
  expect(merge(inputs)).toStrictEqual(expected);
  expect(appendEntityMempoolTransactions([], inputs)).toStrictEqual(expected);
  expect(inputs.reduce<EntityTx[]>((pending, tx) => appendEntityMempoolTransactions(pending, [tx]), [])).toStrictEqual(
    expected,
  );
});

test('a promoted index cannot leak a later message back into a prior mempool snapshot', () => {
  const first = proposal(1);
  const other = proposal(1, id('b'));
  const pending = appendEntityMempoolTransactions([], [first, other]);
  const change = proposal(2);
  const extended = appendEntityMempoolTransactions(pending, [change]);
  expect(appendEntityMempoolTransactions(pending, [structuredClone(change)])).toStrictEqual(extended);
  expect(appendEntityMempoolTransactions(pending, [structuredClone(first)])).toStrictEqual([first, other]);
  expect(appendEntityMempoolTransactions(extended, [structuredClone(change)])).toStrictEqual(extended);
  expect(pending).toStrictEqual([first, other]);
});

test('malformed singleton data still fails the codec before ingress cloning', () => {
  const hidden = proposal(1);
  Object.defineProperty(hidden.data, 'invisible', { value: 1, enumerable: false });
  expect(() => merge([hidden])).toThrow('non-data-property');
  expect(() => merge([proposal(Number.NaN)])).toThrow('number=NaN');
  expect(() => appendEntityMempoolTransactions([proposal(1, id('b'))], [hidden])).toThrow('non-data-property');
});

test('board refreshes retain exact deduplication and do not suppress ordinary ACKs', () => {
  const ack = { height: 1, frameHash: id('5') };
  const regular: AccountInputTx = { type: 'accountInput', data: { ...envelope, kind: 'ack', ack } };
  const refresh = (boardEpoch: number): AccountInputTx => ({
    type: 'accountInput',
    data: { ...envelope, kind: 'board_hanko_refresh', boardHankoRefresh: { ...ack, boardEpoch } },
  });
  const expected = [regular, refresh(1), refresh(2)];
  const inputs = [regular, refresh(1), structuredClone(regular), refresh(2), refresh(1)];
  expect(merge(inputs)).toStrictEqual(expected);
  expect(appendEntityMempoolTransactions([], inputs)).toStrictEqual(expected);
});
