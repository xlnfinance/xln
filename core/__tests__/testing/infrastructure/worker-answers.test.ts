import { afterAll, expect, test } from 'bun:test';

const source = URL.createObjectURL(new Blob(['onmessage = ({ data }) => postMessage(data);'], { type: 'application/javascript' }));
const worker = new Worker(source);
afterAll(() => {
  worker.terminate();
  URL.revokeObjectURL(source);
});

const waiting = new Map<number, () => void>();
const answers: number[] = [];
worker.onmessage = ({ data }: MessageEvent<number>) => {
  answers.push(data);
  waiting.get(data)?.();
};
const ask = (id: number) => new Promise<void>(resolve => {
  waiting.set(id, resolve);
  worker.postMessage(id);
});
const askAndFail = async (id: number, inside?: () => Promise<void>) => {
  await ask(id);
  await inside?.();
  throw new Error(`ANSWERED:${id}`);
};

test('an expectation that a worker answer started gets the next answers of the same worker, in order', async () => {
  await Promise.all([1, 2, 3].map(ask));
  await expect(askAndFail(4, () => expect(askAndFail(5)).rejects.toThrow('ANSWERED:5'))).rejects.toThrow('ANSWERED:4');
  await ask(6);
  await expect(ask(7)).resolves.toBeUndefined();
  expect(answers).toEqual([1, 2, 3, 4, 5, 6, 7]);
}, 5_000);
