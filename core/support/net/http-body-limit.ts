/** Pure Web-standard streaming HTTP body readers with strict byte caps and cancellation. */

export type BoundedBodyReadOptions = Readonly<{
  maxBytes: number;
  requireBody?: boolean;
  onMissingBody?: () => Error;
  onTooLarge: (bytes: number, maxBytes: number) => Error;
}>;

export type BoundedBodyTextOptions = BoundedBodyReadOptions & Readonly<{
  fatalUtf8?: boolean;
  onInvalidUtf8?: () => Error;
}>;

const parseDeclaredContentLength = (headers: Headers): number | null => {
  const header = headers.get('content-length');
  if (header === null || header.trim() === '') return null;
  const parsed = Number(header);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
};

const cancelReader = (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> =>
  reader.cancel().catch(error => console.error('HTTP_BODY_CANCEL_FAILED', error));

const decodeUtf8 = (
  decoder: TextDecoder,
  chunk: Uint8Array | undefined,
  stream: boolean,
  onInvalidUtf8?: () => Error,
): string => {
  try {
    return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream });
  } catch (error) {
    if (onInvalidUtf8) throw onInvalidUtf8();
    throw error;
  }
};

/** Read a streaming HTTP body into a single buffer, cancelling immediately on overflow. */
export async function readBoundedBodyBytes(
  message: Pick<Request | Response, 'body' | 'headers'>,
  options: BoundedBodyReadOptions,
): Promise<Uint8Array> {
  const declared = parseDeclaredContentLength(message.headers);
  if (declared !== null && declared > options.maxBytes) {
    throw options.onTooLarge(declared, options.maxBytes);
  }
  if (!message.body) {
    if (options.requireBody) {
      throw options.onMissingBody ? options.onMissingBody() : new Error('HTTP_BODY_REQUIRED');
    }
    return new Uint8Array();
  }
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await cancelReader(reader);
        throw options.onTooLarge(total, options.maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    await cancelReader(reader);
    throw error;
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

/** Decode a bounded streaming HTTP body as UTF-8, cancelling on overflow or invalid UTF-8. */
export async function readBoundedBodyText(
  message: Pick<Request | Response, 'body' | 'headers'>,
  options: BoundedBodyTextOptions,
): Promise<string> {
  const declared = parseDeclaredContentLength(message.headers);
  if (declared !== null && declared > options.maxBytes) {
    throw options.onTooLarge(declared, options.maxBytes);
  }
  if (!message.body) {
    if (options.requireBody) {
      throw options.onMissingBody ? options.onMissingBody() : new Error('HTTP_BODY_REQUIRED');
    }
    return '';
  }
  const reader = message.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: options.fatalUtf8 === true });
  let text = '';
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > options.maxBytes) {
        await cancelReader(reader);
        throw options.onTooLarge(total, options.maxBytes);
      }
      text += decodeUtf8(decoder, value, true, options.onInvalidUtf8);
    }
    return text + decodeUtf8(decoder, undefined, false, options.onInvalidUtf8);
  } catch (error) {
    await cancelReader(reader);
    throw error;
  }
}
