// The static fallback is this same index.html: a prerendered page here would only be overwritten.
export const prerender = false;
export function load() {
  return {
    chrome: 'hidden' as const,
  };
}
