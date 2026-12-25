/** Chrome derives this name from `key` in native/extension/manifest.json; a test keeps the two equal. */
export const XLN_EXTENSION_ORIGIN = 'chrome-extension://oiclokgelgpkhkenpkfncnjeapcmaipb';

/**
 * The site whose network this page uses. A web page is served by that site. The Chrome extension carries its own
 * files, so its shell names the site.
 */
export function siteOrigin(): string {
  const shell: unknown = Reflect.get(globalThis, 'xlnExtension');
  if (shell && typeof shell === 'object' && 'site' in shell && typeof shell.site === 'string') return shell.site;
  return typeof window !== 'undefined' && window.location ? window.location.origin : '';
}
