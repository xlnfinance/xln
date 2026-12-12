export interface DocNavTarget {
  label: string;
  href: string;
}

export interface PreparedDocContent {
  markdown: string;
  prevLink: DocNavTarget | null;
  nextLink: DocNavTarget | null;
}

interface FootnoteDef {
  id: string;
  num: number;
  body: string;
}

const NAV_LINE_RE = /^\*\*\[←[^\]]+\]\([^)]+\)\*\*(?:\s*\|\s*\*\*\[[^\]]+\]\([^)]+\)\*\*)+$/;
const META_LINE_RE = /^\*\*(Author|Role|Status|Audience|Scope):\*\*\s*(.+)$/;
const FOOTNOTE_DEF_RE = /^\[\^([^\]]+)\]:\s*(.+)$/;

function parseNavTargets(line: string): { prevLink: DocNavTarget | null; nextLink: DocNavTarget | null } {
  let prevLink: DocNavTarget | null = null;
  let nextLink: DocNavTarget | null = null;
  for (const match of line.matchAll(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g)) {
    const rawLabel = (match[1] ?? '').trim();
    const href = (match[2] ?? '').trim();
    if (!rawLabel || !href) continue;
    if (/^Prev:/i.test(rawLabel)) {
      prevLink = { label: rawLabel.replace(/^Prev:\s*/i, '').trim(), href };
    } else if (/→$/.test(rawLabel) || /^Next:/i.test(rawLabel)) {
      nextLink = {
        label: rawLabel.replace(/^(?:Next|Core Theory):\s*/i, '').replace(/\s*→$/, '').trim(),
        href,
      };
    }
  }
  return { prevLink, nextLink };
}

function stripHeaderBoilerplate(lines: string[]): {
  bodyLines: string[];
  prevLink: DocNavTarget | null;
  nextLink: DocNavTarget | null;
} {
  let index = 0;
  let strippedMeta = false;
  let prevLink: DocNavTarget | null = null;
  let nextLink: DocNavTarget | null = null;

  while (index < lines.length && index < 18) {
    const trimmed = (lines[index] ?? '').trim();
    if (!trimmed) {
      index += 1;
      continue;
    }
    if (NAV_LINE_RE.test(trimmed)) {
      const parsed = parseNavTargets(trimmed);
      prevLink = parsed.prevLink;
      nextLink = parsed.nextLink;
      strippedMeta = true;
      index += 1;
      continue;
    }
    if (META_LINE_RE.test(trimmed)) {
      strippedMeta = true;
      index += 1;
      continue;
    }
    if (/^---+$/.test(trimmed) && strippedMeta) {
      index += 1;
      break;
    }
    break;
  }
  return { bodyLines: lines.slice(index), prevLink, nextLink };
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function transformLineMathAndDollars(line: string): string {
  const inlineCodeSlots: string[] = [];
  const masked = line.replace(/`[^`]+`/g, (segment) => {
    const token = `@@XLNCODE${inlineCodeSlots.length}@@`;
    inlineCodeSlots.push(segment);
    return token;
  });

  const withMath = masked.replace(
    /(?<!\\)\$((?:\\\$|[^\$\\\n]|\\[^\$])+?)(?<!\\)\$/g,
    (full, expr: string) => {
      const trimmed = expr.trim();
      if (!trimmed) return full;
      return `<code class="docs-math-inline" data-math="${encodeBase64Utf8(trimmed)}">math</code>`;
    },
  );

  const unescapedDollars = withMath.replace(/\\\$/g, '$');
  return unescapedDollars.replace(/@@XLNCODE(\d+)@@/g, (_m, idx: string) => {
    return inlineCodeSlots[Number(idx)] ?? '';
  });
}

function extractFootnotesAndMath(lines: string[]): string {
  const footnotes = new Map<string, FootnoteDef>();
  const keptLines: string[] = [];
  let inFence = false;
  let inDisplayMath = false;
  let mathBuffer: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      keptLines.push(rawLine);
      continue;
    }
    if (inFence) {
      keptLines.push(rawLine);
      continue;
    }
    if (!inDisplayMath && trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length > 4) {
      const expr = trimmed.slice(2, -2).trim();
      keptLines.push('```math-display', expr, '```');
      continue;
    }
    if (!inDisplayMath && trimmed === '$$') {
      inDisplayMath = true;
      mathBuffer = [];
      continue;
    }
    if (inDisplayMath) {
      if (trimmed === '$$') {
        keptLines.push('```math-display', mathBuffer.join('\n').trim(), '```');
        inDisplayMath = false;
      } else {
        mathBuffer.push(rawLine);
      }
      continue;
    }
    const fnDef = rawLine.match(FOOTNOTE_DEF_RE);
    if (fnDef) {
      const id = (fnDef[1] ?? '').trim();
      const body = (fnDef[2] ?? '').trim();
      if (id && !footnotes.has(id)) {
        footnotes.set(id, { id, num: footnotes.size + 1, body });
      }
      continue;
    }
    if (/^##\s+References and Notes\s*$/i.test(trimmed)) continue;
    keptLines.push(transformLineMathAndDollars(rawLine));
  }

  let body = keptLines.join('\n');
  if (footnotes.size > 0) {
    body = body.replace(/\[\^([^\]]+)\]/g, (full, id: string) => {
      const def = footnotes.get(id.trim());
      if (!def) return full;
      return `<sup><a href="#fn-note-${def.num}" title="Reference ${def.num}">[${def.num}]</a></sup>`;
    });
    const listLines = [...footnotes.values()].map(
      (def) => `${def.num}. ${transformLineMathAndDollars(def.body)}`,
    );
    body = `${body.trimEnd()}\n\n---\n\n## References & Primary Sources\n\n${listLines.join('\n')}\n`;
  }
  return body;
}

export function prepareInstitutionalMarkdown(rawMarkdown: string): PreparedDocContent {
  const lines = rawMarkdown.split(/\r?\n/);
  const { bodyLines, prevLink, nextLink } = stripHeaderBoilerplate(lines);
  const markdown = extractFootnotesAndMath(bodyLines);
  return { markdown, prevLink, nextLink };
}
