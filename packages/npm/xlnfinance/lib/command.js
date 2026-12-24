/**
 * The words that start this same program again. A person copies them from our messages, so they name the way in which
 * the program came here: the name alone would fetch whatever stands on npm now.
 */
export const launcherCommand = ({ desktop, url, userAgent = '' }) => {
  if (desktop) return 'xln';
  return userAgent.startsWith('npm/')
    ? `npx --yes -p bun -p ${url || 'xlnfinance'} xlnfinance`
    : `bunx --bun xlnfinance${url ? `@${url}` : ''}`;
};
