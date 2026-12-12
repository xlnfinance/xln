/** Error carrying a stable machine-readable code alongside its human message. */
export class CodedError<Code extends string = string> extends Error {
  readonly code: Code;

  constructor(code: Code, message: string = code) {
    super(message);
    this.name = 'CodedError';
    this.code = code;
  }
}

export const getErrorCode = (error: unknown): string | undefined =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
