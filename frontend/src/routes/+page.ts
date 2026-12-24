// The build writes one index.html for every address, so a page prerendered here would only be overwritten.
export const prerender = false;
export function load() {
  return {
    chrome: 'hidden' as const,
  };
}
