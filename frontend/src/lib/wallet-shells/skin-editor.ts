import gallery from './gallery.json';
import { FLOWS, SKIN_SIZE_LIMIT, installSkin, parseSkin, readSkin, type WalletSkin } from './skin';
import './skin.css';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', testId = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (testId) node.dataset['testid'] = testId;
  return node;
}

function button(text: string, click: () => void, testId = '') {
  const node = el('button', text, testId);
  node.type = 'button';
  node.onclick = click;
  return node;
}

function galleryDraft(skin: WalletSkin) {
  const url = new URL('https://github.com/xlnfinance/xln/issues/new');
  url.searchParams.set('title', 'Wallet skin submission — ' + skin.name);
  url.searchParams.set(
    'body',
    'Please review this layout for the wallet skin gallery.\n\n```json\n' + JSON.stringify(skin, null, 2) + '\n```',
  );
  return url.href;
}

function download(skin: WalletSkin) {
  const link = el('a');
  link.download = 'xln-skin.json';
  link.href = URL.createObjectURL(new Blob([JSON.stringify(skin, null, 2)], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// Preview buttons only rearrange data. Neither a runtime handle nor a
// navigation callback is passed into this editor.
function renderPreview(grid: HTMLElement, skin: WalletSkin, update: (skin: WalletSkin) => void) {
  grid.dataset['layout'] = skin.layout;
  grid.dataset['accent'] = skin.accent;
  let first: keyof typeof FLOWS | undefined;
  grid.replaceChildren(
    ...skin.actions.map((id, index) => {
      const flow = FLOWS[id];
      const item = button('', () => {
        if (!first) {
          first = id;
          item.setAttribute('aria-pressed', 'true');
          return;
        }
        const other = first;
        const actions = skin.actions.map(action => (action === other ? id : action === id ? other : action));
        update({ ...skin, actions });
        grid.querySelectorAll('button')[index]?.focus();
      });
      item.dataset['flow'] = id;
      item.setAttribute('aria-pressed', 'false');
      const label = el('span', flow.label);
      label.append(el('small', flow.detail));
      item.append(el('b', '0' + (index + 1)), label);
      return item;
    }),
  );
}

export function openSkinEditor(): void {
  const dialog = el('dialog');
  dialog.className = 'xln-skin-editor';
  dialog.setAttribute('aria-label', 'Wallet skins');
  const head = el('header');
  head.append(
    el('h2', 'Wallet skins'),
    button('Close', () => dialog.close()),
  );
  const presets = el('nav');
  const preview = el('section', '', 'skin-preview');
  preview.className = 'xln-flow-grid';
  const current = readSkin();
  const title = el('label', 'Skin name');
  const name = el('input');
  name.type = 'text';
  name.autocomplete = 'off';
  title.append(name);
  const hint = el(
    'p',
    'Preview only. Select two actions to swap places. Payment forms and confirmations stay the same.',
  );
  const controls = el('div');
  controls.className = 'xln-skin-options';
  const detail = el('details');
  const source = el('textarea', '', 'skin-source');
  source.setAttribute('aria-label', 'Skin JSON');
  source.rows = 7;
  source.spellcheck = false;
  source.autocomplete = 'off';
  const error = el('p', '', 'skin-error');
  error.setAttribute('role', 'alert');
  const file = el('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  file.hidden = true;
  const save = button('Download JSON', () => download(parseSkin(source.value)));
  const submit = el('a', 'Submit on GitHub ↗');
  submit.target = '_blank';
  submit.rel = 'noopener noreferrer';
  const share = el('div');
  share.append(
    button('Open file', () => file.click()),
    file,
    save,
    submit,
  );
  detail.append(
    el('summary', 'Import or share JSON', 'skin-json'),
    source,
    share,
    el('p', 'GitHub opens a public issue draft with only this skin. Review before posting.'),
  );
  const apply = (raw: string | null) => {
    try {
      installSkin(raw);
      dialog.close();
    } catch {
      error.textContent = 'Could not save this skin. Check browser storage and try again.';
    }
  };
  const footer = el('footer');
  const install = button('Use this skin', () => apply(source.value), 'skin-install');
  footer.append(
    button('Reset to default', () => apply(null), 'skin-reset'),
    install,
  );

  function invalid(message: string) {
    error.textContent = message;
    if (document.activeElement !== name) {
      name.disabled = true;
      name.value = '';
    }
    preview.replaceChildren();
    save.disabled = install.disabled = true;
    submit.removeAttribute('href');
    controls.replaceChildren();
  }
  function set(skin: WalletSkin) {
    source.value = JSON.stringify(skin, null, 2);
    refresh();
  }
  function refresh() {
    let skin: WalletSkin;
    try {
      skin = parseSkin(source.value);
    } catch (e) {
      invalid(e instanceof Error ? e.message : 'Invalid skin.');
      return;
    }
    save.disabled = install.disabled = false;
    submit.href = galleryDraft(skin);
    error.textContent = '';
    name.disabled = false;
    name.value = skin.name;
    name.oninput = () => set({ ...skin, name: name.value });
    controls.replaceChildren(
      ...(['tiles', 'rows', 'lagoon', 'iris', 'amber'] as const).map(option => {
        const layout = option === 'tiles' || option === 'rows';
        const item = button(option, () => {
          set(layout ? { ...skin, layout: option } : { ...skin, accent: option });
          controls.querySelector<HTMLButtonElement>(`[data-option="${option}"]`)?.focus();
        });
        item.dataset['option'] = option;
        item.setAttribute('aria-pressed', String(layout ? skin.layout === option : skin.accent === option));
        return item;
      }),
    );
    renderPreview(preview, skin, set);
  }
  let revision = 0;
  source.oninput = () => {
    revision++;
    refresh();
  };
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    file.value = '';
    const id = ++revision;
    source.value = '';
    invalid('Reading file…');
    try {
      if (selected.size > SKIN_SIZE_LIMIT) throw new Error('A skin must fit in 2 KB.');
      const text = await selected.text();
      if (id !== revision) return;
      source.value = text;
      refresh();
    } catch (e) {
      if (id === revision) invalid(e instanceof Error ? e.message : 'Could not open this file.');
    }
  };
  const skins = gallery.map(entry => parseSkin(JSON.stringify(entry)));
  for (const skin of skins)
    presets.append(
      button(skin.name, () => {
        revision++;
        set(skin);
      }),
    );
  const body = el('section');
  body.append(
    el('p', 'Active · ' + (current?.name ?? 'Default') + ' · All wallets in this browser'),
    presets,
    title,
    controls,
    hint,
    preview,
    detail,
  );
  dialog.append(head, body, error, footer);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  const initial = current ?? skins[0];
  if (initial) set(initial);
  dialog.showModal();
}
