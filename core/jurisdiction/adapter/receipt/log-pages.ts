import { RpcAnswerError } from '../../../protocol/errors/j-adapter-failure';
import { mapConcurrent } from '../rpc-utils';

/**
 * The widest range of blocks that a node answers in one eth_getLogs, by node, learned in this session. Nodes allow from
 * 50 blocks to a whole chain and announce it nowhere, so a node without an entry is asked for everything at once.
 */
export type LogPageWidths = Map<string, number>;

type LogPage = { from: number; to: number };

/** Bounds what one step asks of a node with a narrow limit. */
const MAX_LOG_PAGES = 64;
const CONCURRENT_LOG_PAGES = 8;

/** The own node among the widths. Peers of a quorum go by their address. */
export const OWN_NODE = '';

/** The most blocks that one step reads from the own node. Pressure halves this, and not a gap that no step could cover. */
export const maxLogStepBlocks = (widths: LogPageWidths): number =>
  Math.min(Number.MAX_SAFE_INTEGER, (widths.get(OWN_NODE) ?? Number.MAX_SAFE_INTEGER) * MAX_LOG_PAGES);

/** The last of several pages may be twice as wide: only a wider page can show that a limit has gone. */
const splitPages = (from: number, to: number, width: number, count: number): LogPage[] => {
  const pages: LogPage[] = [];
  while (from <= to && pages.length < count) {
    const rest = to - from + 1;
    const isLast = pages.length > 0 && (rest <= width * 2 || pages.length === count - 1);
    const size = Math.min(rest, isLast ? width * 2 : width);
    pages.push({ from, to: from + size - 1 });
    from += size;
  }
  return pages;
};

const sizeOf = (page: LogPage): number => page.to - page.from + 1;

/**
 * Reads blocks from `from` on in parallel pages, up to `to` or to the last block before a page that the node refused.
 * An error as the answer is a refusal of the width. It is halved at once, since the refusal took one round trip and the
 * pages below it are complete. Every other failure is an outage: nothing of the step counts and the caller waits.
 */
export const readLogPages = async <T>(
  widths: LogPageWidths,
  node: string,
  from: number,
  to: number,
  readPage: (from: number, to: number) => Promise<T>,
  maxPages = MAX_LOG_PAGES,
): Promise<{ through: number; pages: T[] }> => {
  const complete: T[] = [];
  let through = from - 1;
  // One page at a time finds the width that the node answers. The others then follow in parallel.
  let isRefusing = false;
  for (;;) {
    const width = widths.get(node) ?? Number.MAX_SAFE_INTEGER;
    const pages = splitPages(through + 1, to, width, isRefusing ? 1 : maxPages - complete.length);
    const answers: T[] = [];
    let failedAt = pages.length;
    let failure: unknown;
    await mapConcurrent(pages, CONCURRENT_LOG_PAGES, async (page, index) => {
      if (index > failedAt) return;
      try {
        answers[index] = await readPage(page.from, page.to);
      } catch (error) {
        if (index < failedAt) [failedAt, failure] = [index, error];
      }
    });
    const refused = pages[failedAt];
    if (refused && !(failure instanceof RpcAnswerError)) throw failure;
    complete.push(...answers.slice(0, failedAt));
    through = pages[failedAt - 1]?.to ?? through;
    if (refused && sizeOf(refused) <= width) widths.set(node, Math.max(1, Math.floor(sizeOf(refused) / 2)));
    const last = pages.at(-1);
    if (!refused && last && sizeOf(last) > width) widths.set(node, sizeOf(last));
    const isStuck = refused !== undefined && sizeOf(refused) === 1;
    if (isStuck && !complete.length) {
      // Refusing a single block was never about the width: a throttle, or logs that this node does not keep.
      widths.delete(node);
      throw failure;
    }
    // A step without its last page is full: that page was the wider one.
    if (isStuck || through >= to || complete.length >= Math.max(1, maxPages - 1)) return { through, pages: complete };
    isRefusing = failedAt === 0;
  }
};
