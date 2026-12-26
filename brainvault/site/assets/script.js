import { locales } from './locales.js';
import { resolveLanguage } from './language.js';

const language = document.querySelector('#language');
let current = 'en';
const translate = (key) => locales[current][key] ?? locales.en[key];
const i18nNodes = Array.from(document.querySelectorAll('[data-i18n]'));
const originalEnglishHtml = new Map(i18nNodes.map((node) => [node, node.innerHTML]));
function setLanguage(value) {
  current = resolveLanguage(value);
  document.documentElement.lang = current;
  if (language) {
    language.value = current;
    language.setAttribute('aria-label', translate('language'));
  }
  document.title = translate('title');
  const description = `${translate('thesis')} ${translate('explain')}`;
  document.querySelector('meta[name="description"]')?.setAttribute('content', description);
  document.querySelector('meta[property="og:description"]')?.setAttribute('content', description);
  document.querySelector('meta[property="og:title"]')?.setAttribute('content', translate('title'));
  for (const node of document.querySelectorAll('[data-i18n-label]')) {
    node.setAttribute('aria-label', translate(node.dataset.i18nLabel));
  }
  for (const node of i18nNodes) {
    const key = node.dataset.i18n;
    const original = originalEnglishHtml.get(node);
    if (current === 'en' && original && original.includes('<')) {
      node.innerHTML = original;
    } else {
      node.textContent = translate(key);
    }
  }
}
let saved;
try { saved = localStorage.getItem('brainvault-language'); } catch { /* Storage may be disabled; the page remains usable. */ }
setLanguage(resolveLanguage(saved, navigator.languages));
language?.addEventListener('change', () => {
  setLanguage(language.value);
  try { localStorage.setItem('brainvault-language', current); } catch { /* Keep the choice for this page when storage is unavailable. */ }
});

const menuButton = document.querySelector('.menu-toggle');
const navigation = document.querySelector('#nav');
function closeMenu() {
  menuButton?.setAttribute('aria-expanded', 'false');
  navigation?.classList.remove('open');
}

menuButton?.addEventListener('click', () => {
  const isOpen = menuButton.getAttribute('aria-expanded') === 'true';
  menuButton.setAttribute('aria-expanded', String(!isOpen));
  navigation?.classList.toggle('open', !isOpen);
});

navigation?.addEventListener('click', (event) => {
  if (!(event.target instanceof HTMLAnchorElement)) {
    return;
  }
  closeMenu();
});

const openAuditIfTargeted = () => {
  if (window.location.hash !== '#audit') return;
  const audit = document.querySelector('#audit');
  if (audit instanceof HTMLDetailsElement) audit.open = true;
};
openAuditIfTargeted();
window.addEventListener('hashchange', openAuditIfTargeted);
for (const link of document.querySelectorAll('a[href="#audit"]')) {
  link.addEventListener('click', () => {
    const audit = document.querySelector('#audit');
    if (audit instanceof HTMLDetailsElement) audit.open = true;
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && menuButton?.getAttribute('aria-expanded') === 'true') {
    closeMenu();
    menuButton.focus();
  }
});

const installTabs = Array.from(document.querySelectorAll('[data-install-tab]'));

function selectInstallTab(tab) {
  const selected = tab.getAttribute('data-install-tab');
  for (const candidate of installTabs) {
    candidate.setAttribute('aria-selected', String(candidate === tab));
    candidate.tabIndex = candidate === tab ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[data-install-panel]')) {
    panel.hidden = panel.getAttribute('data-install-panel') !== selected;
  }
}

for (const tab of installTabs) {
  tab.addEventListener('click', () => selectInstallTab(tab));
  tab.addEventListener('keydown', (event) => {
    let nextIndex;
    if (event.key === 'ArrowLeft') nextIndex = (installTabs.indexOf(tab) - 1 + installTabs.length) % installTabs.length;
    else if (event.key === 'ArrowRight') nextIndex = (installTabs.indexOf(tab) + 1) % installTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = installTabs.length - 1;
    else return;
    event.preventDefault();
    const next = installTabs[nextIndex];
    next?.focus();
    if (next) {
      selectInstallTab(next);
    }
  });
}

const liveStatus = document.createElement('span');
liveStatus.className = 'sr-only';
liveStatus.setAttribute('aria-live', 'polite');
document.body.appendChild(liveStatus);

for (const button of document.querySelectorAll('[data-copy-target]')) {
  button.addEventListener('click', async () => {
    const target = document.querySelector(button.dataset.copyTarget);
    if (!target) return;
    let label;
    try {
      await navigator.clipboard.writeText(target.textContent.trim());
      label = translate('copied');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      label = translate('select');
    }
    button.textContent = label;
    liveStatus.textContent = label;
    window.setTimeout(() => { button.textContent = translate(button.dataset.i18n); }, 2000);
  });
}

const demoVideo = document.querySelector('.demo-frame video');
if (demoVideo instanceof HTMLVideoElement && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  demoVideo.autoplay = false;
  demoVideo.pause();
}

const year = document.querySelector('#year');
if (year) {
  year.textContent = String(new Date().getFullYear());
}
