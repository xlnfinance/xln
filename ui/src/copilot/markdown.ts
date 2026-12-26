import { renderSafeMarkdown } from '@xln/frontend/lib/security/safe-markdown';
import type { CopilotProviderConfig } from './store';

const ACTION_FENCE_OPEN_RE = /```xln-action(?:\s|$)/gi;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;

export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

export function formatCopilotHost(provider: CopilotProviderConfig, origin: string): string {
  const target = provider.kind === 'xln-default' ? origin : provider.baseUrl;
  if (isLoopbackUrl(target)) return 'this computer';
  try {
    return new URL(target).host || 'this server';
  } catch {
    return provider.kind === 'xln-default' ? 'this server' : 'your provider';
  }
}

/** While streaming, cut a trailing unclosed xln-action block (even after earlier closed ones) so raw JSON never flashes on screen. */
export function stripUnclosedActionFence(markdown: string): string {
  ACTION_FENCE_OPEN_RE.lastIndex = 0;
  let lastMatchIndex = -1;
  let lastMatchEnd = -1;
  for (let match = ACTION_FENCE_OPEN_RE.exec(markdown); match !== null; match = ACTION_FENCE_OPEN_RE.exec(markdown)) {
    lastMatchIndex = match.index;
    lastMatchEnd = match.index + match[0].length;
  }
  if (lastMatchIndex < 0) return markdown;
  const tail = markdown.slice(lastMatchEnd);
  if (tail.includes('```')) return markdown;
  return markdown.slice(0, lastMatchIndex).trimEnd();
}

/**
 * Renders assistant Markdown with two extra Copilot guarantees:
 * 1. Removes every Markdown and HTML <img> element so model output cannot exfiltrate balances via URL query params.
 * 2. Forces every http(s) link to open in a new tab with noopener noreferrer.
 */
export function renderCopilotMarkdown(markdown: string, streaming = false): string {
  const withoutUnclosed = streaming ? stripUnclosedActionFence(markdown) : markdown;
  const safeInput = withoutUnclosed.replace(MARKDOWN_IMAGE_RE, '');
  const html = renderSafeMarkdown(safeInput);
  if (typeof document === 'undefined') {
    return html
      .replace(/<img\b[^>]*>/gi, '')
      .replace(/<a\b([^>]*\bhref\s*=[^>]*)>/gi, '<a$1 target="_blank" rel="noopener noreferrer">');
  }
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const img of template.content.querySelectorAll('img')) {
    img.remove();
  }
  for (const link of template.content.querySelectorAll('a[href]')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  return template.innerHTML;
}
