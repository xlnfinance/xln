import { expect, test } from 'bun:test';
import {
  applyCommand,
  commitBookOverlay,
  computeBookCommitmentHash,
  createBook,
  findBookOrderBySequence,
  forkBookState,
  getBookOrders,
  materializeCommittedRemainder,
  verifyAndWarmBookCommitment,
  type BookState,
} from '../../books/swap';

const checkSequence = (book: BookState) => {
  const root = computeBookCommitmentHash(book);
  const rows = getBookOrders(book);
  for (const match of [rows[0], rows[1], rows.at(-1), undefined]) {
    const visited: number[] = [];
    const found = findBookOrderBySequence(book, row => {
      visited.push(row.seq);
      return row.orderId === match?.orderId;
    });
    expect(found).toEqual(match);
    expect(visited).toEqual(rows.filter(row => !match || row.seq <= match.seq).map(row => row.seq));
  }
  expect(verifyAndWarmBookCommitment(book)).toBe(root);
};

test('sequence search visits each row once through the first match across sides, prices and FIFO page holes', () => {
  let book = createBook({ bucketWidthTicks: 1n, maxOrders: 128, stpPolicy: 1 });
  checkSequence(book);
  for (let i = 0; i < 100; i++) {
    const side = i % 2 === 0 ? 0 : 1;
    book = commitBookOverlay(materializeCommittedRemainder(book, {
      orderId: `order-${100 - i}`, ownerId: 'owner', side, qtyLots: 4n,
      priceTicks: BigInt((side === 0 ? 99 : 105) + i % 3),
    }));
  }
  for (const orderId of ['order-100', 'order-99', 'order-87', 'order-53']) {
    book = commitBookOverlay(applyCommand(book, { kind: 1, orderId, ownerId: 'owner' }).state);
  }
  checkSequence(book);
  checkSequence(forkBookState(book));
});
