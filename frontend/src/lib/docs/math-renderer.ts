const SYMBOLS: Readonly<Record<string, string>> = {
  Delta: 'Δ',
  delta: 'δ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  implies: '⟹',
  longrightarrow: '⟶',
  rightarrow: '→',
  to: '→',
  leftarrow: '←',
  in: '∈',
  notin: '∉',
  exists: '∃',
  forall: '∀',
  lor: '∨',
  land: '∧',
  pm: '±',
  mp: '∓',
  cdot: '·',
  times: '×',
  dots: '…',
  ldots: '…',
  cdots: '⋯',
  ll: '≪',
  gg: '≫',
  lfloor: '⌊',
  rfloor: '⌋',
  lceil: '⌈',
  rceil: '⌉',
  lvert: '|',
  rvert: '|',
  vert: '|',
  mid: '|',
  parallel: '∥',
  sum: '∑',
  prod: '∏',
  infty: '∞',
  cap: '∩',
  cup: '∪',
  subset: '⊂',
  subseteq: '⊆',
  bmod: ' mod ',
  max: 'max',
  min: 'min',
  quad: '\u2003',
  qquad: '\u2003\u2003',
};

const BLACKBOARD: Readonly<Record<string, string>> = {
  Z: 'ℤ',
  N: 'ℕ',
  R: 'ℝ',
  Q: 'ℚ',
};

const SIZING_COMMANDS = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg']);

interface Cursor {
  src: string;
  pos: number;
}

function makeSpan(className: string, text?: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function readBraced(cur: Cursor): string {
  if (cur.src[cur.pos] !== '{') return '';
  cur.pos += 1;
  let depth = 1;
  const start = cur.pos;
  while (cur.pos < cur.src.length && depth > 0) {
    const ch = cur.src[cur.pos];
    if (ch === '\\') {
      cur.pos += 2;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    cur.pos += 1;
  }
  return cur.src.slice(start, cur.pos - 1);
}

function readAtomNode(cur: Cursor): Node {
  while (cur.pos < cur.src.length && cur.src[cur.pos] === ' ') cur.pos += 1;
  if (cur.pos >= cur.src.length) return document.createTextNode('');
  if (cur.src[cur.pos] === '{') return parseExpr(readBraced(cur));
  return parseNextToken(cur);
}

function parseCommand(cur: Cursor): Node {
  cur.pos += 1;
  if (cur.pos >= cur.src.length) return document.createTextNode('');
  const first = cur.src[cur.pos] ?? '';
  if (!/[A-Za-z]/.test(first)) {
    cur.pos += 1;
    if (first === '!' || first === ',') return document.createTextNode('');
    if (first === ';') return document.createTextNode('\u2009');
    if (first === '$') return makeSpan('m-num', '$');
    if (first === '{' || first === '}' || first === '%') return makeSpan('m-op', first);
    if (first === '|') return makeSpan('m-delim', '‖');
    return makeSpan('m-op', first);
  }
  const start = cur.pos;
  while (cur.pos < cur.src.length && /[A-Za-z]/.test(cur.src[cur.pos] ?? '')) cur.pos += 1;
  const cmd = cur.src.slice(start, cur.pos);

  if (SIZING_COMMANDS.has(cmd)) return document.createTextNode('');
  if (cmd === 'text' || cmd === 'mathrm') return makeSpan('m-text', readBraced(cur));
  if (cmd === 'operatorname') return makeSpan('m-fn', readBraced(cur));
  if (cmd === 'mathbb') {
    const letter = readBraced(cur).trim();
    return makeSpan('m-bb', BLACKBOARD[letter] ?? letter);
  }
  if (cmd === 'vec') {
    const wrap = makeSpan('m-vec');
    wrap.appendChild(readAtomNode(cur));
    return wrap;
  }
  if (cmd === 'bar') {
    const wrap = makeSpan('m-bar');
    wrap.appendChild(readAtomNode(cur));
    return wrap;
  }
  if (cmd === 'sqrt') {
    const wrap = makeSpan('m-sqrt');
    wrap.append(makeSpan('m-op', '√('), parseExpr(readBraced(cur)), makeSpan('m-op', ')'));
    return wrap;
  }
  if (cmd === 'frac') {
    const num = readBraced(cur);
    const den = readBraced(cur);
    const frac = makeSpan('m-frac');
    const numEl = makeSpan('m-frac-num');
    numEl.appendChild(parseExpr(num));
    const denEl = makeSpan('m-frac-den');
    denEl.appendChild(parseExpr(den));
    frac.append(numEl, denEl);
    return frac;
  }
  if (cmd === 'max' || cmd === 'min') return makeSpan('m-fn', cmd);
  const sym = SYMBOLS[cmd];
  if (sym !== undefined) {
    const cls = /^[Δδαβγρστ]$/.test(sym) ? 'm-greek' : 'm-op';
    return makeSpan(cls, sym);
  }
  return makeSpan('m-fn', cmd);
}

function attachScripts(base: Node, cur: Cursor): Node {
  let subNode: Node | null = null;
  let supNode: Node | null = null;
  while (cur.pos < cur.src.length) {
    const ch = cur.src[cur.pos];
    if (ch === '_' && !subNode) {
      cur.pos += 1;
      subNode = readAtomNode(cur);
    } else if (ch === '^' && !supNode) {
      cur.pos += 1;
      supNode = readAtomNode(cur);
    } else {
      break;
    }
  }
  if (!subNode && !supNode) return base;
  const group = makeSpan('m-scripts');
  group.appendChild(base);
  const stack = makeSpan('m-script-stack');
  if (supNode) {
    const sup = document.createElement('sup');
    sup.className = 'm-sup';
    sup.appendChild(supNode);
    stack.appendChild(sup);
  }
  if (subNode) {
    const sub = document.createElement('sub');
    sub.className = 'm-sub';
    sub.appendChild(subNode);
    stack.appendChild(sub);
  }
  group.appendChild(stack);
  return group;
}

function parseNextToken(cur: Cursor): Node {
  const ch = cur.src[cur.pos] ?? '';
  if (ch === '\\') return parseCommand(cur);
  if (ch === '{') {
    const inner = readBraced(cur);
    if (inner === ',') return makeSpan('m-num', ',');
    return parseExpr(inner);
  }
  cur.pos += 1;
  if (/[0-9.,]/.test(ch)) {
    let digits = ch;
    while (cur.pos < cur.src.length && /[0-9.,]/.test(cur.src[cur.pos] ?? '')) {
      digits += cur.src[cur.pos];
      cur.pos += 1;
    }
    return makeSpan('m-num', digits);
  }
  if (/[A-Za-z]/.test(ch)) return makeSpan('m-var', ch);
  if (ch === '-') return makeSpan('m-op', '−');
  if ('+=<>≤≥±∓·×/'.includes(ch)) return makeSpan('m-op', ` ${ch} `);
  if ('()[]|⌊⌋⌈⌉'.includes(ch)) return makeSpan('m-delim', ch);
  return document.createTextNode(ch);
}

function parseExpr(tex: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const cur: Cursor = { src: tex.trim(), pos: 0 };
  while (cur.pos < cur.src.length) {
    if (cur.src[cur.pos] === ' ') {
      cur.pos += 1;
      continue;
    }
    const base = parseNextToken(cur);
    frag.appendChild(attachScripts(base, cur));
  }
  return frag;
}

function decodeBase64Utf8(encoded: string): string {
  try {
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

export function enhanceMathElements(root: HTMLElement): void {
  for (const preCode of [...root.querySelectorAll('pre > code.language-math-display')]) {
    const pre = preCode.parentElement;
    if (!pre) continue;
    const tex = (preCode.textContent ?? '').trim();
    const block = document.createElement('div');
    block.className = 'docs-math-block';
    block.setAttribute('role', 'math');
    block.setAttribute('aria-label', tex);
    const inner = makeSpan('docs-math-expr');
    inner.appendChild(parseExpr(tex));
    block.appendChild(inner);
    pre.replaceWith(block);
  }

  for (const inlineCode of [...root.querySelectorAll('code.docs-math-inline')]) {
    const encoded = inlineCode.getAttribute('data-math') ?? '';
    const tex = (encoded ? decodeBase64Utf8(encoded) : inlineCode.textContent ?? '').trim();
    const span = makeSpan('docs-math-inline-rendered');
    span.setAttribute('role', 'math');
    span.setAttribute('aria-label', tex);
    span.appendChild(parseExpr(tex));
    inlineCode.replaceWith(span);
  }

  const refHeading = root.querySelector('h2#references-primary-sources');
  const refList = refHeading?.nextElementSibling;
  if (refList instanceof HTMLOListElement) {
    refList.classList.add('docs-references-list');
    [...refList.children].forEach((li, index) => {
      li.id = `fn-note-${index + 1}`;
    });
  }
}
