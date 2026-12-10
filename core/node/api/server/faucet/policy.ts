import { safeStringify } from '../../../../protocol/serialization';
import { parsePositiveDecimal, type PositiveDecimal } from '../../../../protocol/boundary/positive-decimal';

type FaucetEnv = Readonly<Record<string, string | undefined>>;

const FAUCET_PATHS = new Set([
  '/api/faucet/erc20',
  '/api/faucet/gas',
  '/api/faucet/reserve',
  '/api/faucet/offchain',
]);

const MAX_DECIMAL_TEXT_LENGTH = 128;

const readOwnEnvString = (env: FaucetEnv | null | undefined, key: string): string | undefined => {
  if (!env || typeof env !== 'object' || !Object.hasOwn(env, key)) return undefined;
  const value = env[key];
  return typeof value === 'string' ? value : undefined;
};

const parseBoundedPositiveDecimal = (value: unknown): PositiveDecimal | null => {
  if (typeof value === 'string' && value.trim().length > MAX_DECIMAL_TEXT_LENGTH) return null;
  const parsed = parsePositiveDecimal(value);
  if (!parsed || !Number.isSafeInteger(parsed.scale) || parsed.scale < 0 || parsed.scale > MAX_DECIMAL_TEXT_LENGTH) {
    return null;
  }
  return parsed;
};

const exceeds = (value: PositiveDecimal, maximum: PositiveDecimal): boolean => {
  const scale = Math.max(value.scale, maximum.scale);
  return value.coefficient * 10n ** BigInt(scale - value.scale)
    > maximum.coefficient * 10n ** BigInt(scale - maximum.scale);
};

const errorResponse = (
  status: number,
  code: string,
  error: string,
  headers: HeadersInit,
): Response =>
  new Response(safeStringify({ ok: false, code, error }), {
    status,
    headers,
  });

const maximumFor = (pathname: string, env: FaucetEnv | null | undefined): string =>
  pathname === '/api/faucet/gas'
    ? readOwnEnvString(env, 'XLN_FAUCET_MAX_GAS_AMOUNT') ?? '0.1'
    : readOwnEnvString(env, 'XLN_FAUCET_MAX_AMOUNT') ?? '100';

/** Public faucet access is deployment opt-in and capped; trusted local operators are not public callers. */
export const enforceFaucetPolicy = async (
  request: Request,
  operatorAuthorized: boolean,
  env: FaucetEnv = process.env,
  headers: HeadersInit = { 'content-type': 'application/json' },
): Promise<Response | null> => {
  let pathname: string;
  try {
    pathname = new URL(request.url, 'http://localhost').pathname;
  } catch {
    return errorResponse(400, 'FAUCET_URL_INVALID', 'Invalid faucet request URL', headers);
  }
  if (request.method.toUpperCase() !== 'POST' || !FAUCET_PATHS.has(pathname)) return null;
  const isOperatorAuthorized = operatorAuthorized === true;
  if (!isOperatorAuthorized && readOwnEnvString(env, 'XLN_PUBLIC_FAUCET') !== '1') {
    return errorResponse(404, 'PUBLIC_FAUCET_DISABLED', 'Not found', headers);
  }
  if (isOperatorAuthorized) return null;

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return errorResponse(400, 'FAUCET_AMOUNT_INVALID', 'Faucet amount must be a positive decimal', headers);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(400, 'FAUCET_AMOUNT_INVALID', 'Faucet amount must be a positive decimal', headers);
  }
  const bodyRecord = body as Record<string, unknown>;
  const hasOwnAmount = Object.hasOwn(bodyRecord, 'amount') && bodyRecord['amount'] !== undefined;
  const rawAmount = hasOwnAmount
    ? bodyRecord['amount']
    : (pathname === '/api/faucet/gas' ? maximumFor(pathname, env) : '100');
  const amount = parseBoundedPositiveDecimal(rawAmount);
  if (!amount) {
    return errorResponse(400, 'FAUCET_AMOUNT_INVALID', 'Faucet amount must be a positive decimal', headers);
  }
  const maximumText = maximumFor(pathname, env);
  const maximum = parseBoundedPositiveDecimal(maximumText);
  if (!maximum) {
    return errorResponse(500, 'FAUCET_CAP_INVALID', 'Faucet request cap is misconfigured', headers);
  }
  return exceeds(amount, maximum)
    ? errorResponse(413, 'FAUCET_AMOUNT_EXCEEDS_CAP', `Faucet amount exceeds the ${maximumText} request cap`, headers)
    : null;
};
