import { CREDENTIAL_NAME_PATTERN, jsonFieldRedactor, redactUrlCredentials } from '../support/telemetry-redaction';

const QA_SECRET_LABEL_PATTERN = `(?:x-xln-qa-token|${CREDENTIAL_NAME_PATTERN})`;
const redactQaJsonFields = jsonFieldRedactor(QA_SECRET_LABEL_PATTERN);
const QA_SECRET_QUOTED_VALUE_PATTERN = new RegExp(
  String.raw`\b(${QA_SECRET_LABEL_PATTERN}\s*[:=]\s*)(["'])(.*?)\2`,
  'gi',
);
const QA_SECRET_BARE_VALUE_PATTERN = new RegExp(
  String.raw`\b(${QA_SECRET_LABEL_PATTERN}\s*[:=]\s*)(?:(?:basic|bearer)\s+)?[^"'\s,;)}\]]+`,
  'gi',
);

export const redactQaSecretText = (value: string): string => {
  const secret = '[REDACTED]';
  return redactQaJsonFields(redactUrlCredentials(value))
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${secret}`)
    .replace(/\bxlnra1\.[A-Za-z0-9._~+/=-]+/g, `xlnra1.${secret}`)
    .replace(
      /([?&#](?:runtime-import|remote-runtimes|xlnRemoteRuntimes|token|adminToken|readToken|access_token|refresh_token|privateKey|mnemonic|seed|secret)=)[^&#\s"')]+/gi,
      `$1${secret}`,
    )
    .replace(QA_SECRET_QUOTED_VALUE_PATTERN, (_match, prefix: string, quote: string) => `${prefix}${quote}${secret}${quote}`)
    .replace(QA_SECRET_BARE_VALUE_PATTERN, `$1${secret}`);
};
