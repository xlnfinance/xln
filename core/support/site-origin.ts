/** Chrome derives this name from `key` in native/extension/manifest.json; a test keeps the two equal. */
export const XLN_EXTENSION_ORIGIN = 'chrome-extension://oiclokgelgpkhkenpkfncnjeapcmaipb';
/** Capacitor Android WebView origin serving packaged root-base wallet assets. */
export const XLN_MOBILE_ORIGIN = 'https://localhost';

/**
 * The site whose network this page uses. A web page is served by that site. The Chrome extension
 * and Capacitor mobile shell carry their own files, so their shell names the site.
 */
export function siteOrigin(): string {
  const shell: unknown = Reflect.get(globalThis, 'xlnExtension');
  if (shell && typeof shell === 'object' && 'site' in shell && typeof shell.site === 'string') return shell.site;
  if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.location?.origin === XLN_MOBILE_ORIGIN) {
    const meta = document.querySelector('meta[name="xln-site"]')?.getAttribute('content')?.trim();
    if (meta) return meta;
  }
  return typeof window !== 'undefined' && window.location ? window.location.origin : '';
}
