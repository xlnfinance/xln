/** Light or dark on the landing and install pages. The wallet at /ui/ uses the same key, so one choice covers both. */
const THEME_KEY = 'xln-ui-theme';

export type SiteTheme = 'light' | 'dark';

/** `route-mode.js` runs before the first paint and has already set the saved choice on a direct visit. */
export function enterSite(): SiteTheme {
  const theme: SiteTheme = localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
  paint(theme);
  return theme;
}

export function chooseSiteTheme(theme: SiteTheme): SiteTheme {
  localStorage.setItem(THEME_KEY, theme);
  paint(theme);
  return theme;
}

/** Other pages of the site have their own colours. */
export function leaveSite(): void {
  document.documentElement.removeAttribute('data-site');
}

function paint(theme: SiteTheme): void {
  document.documentElement.setAttribute('data-site', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#161616' : '#f4f4f5');
}
