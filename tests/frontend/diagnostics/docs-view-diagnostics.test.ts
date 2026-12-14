import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('docs view reports load failures through visible state without raw console output', () => {
  const source = readFileSync('frontend/src/lib/components/Views/DocsView.svelte', 'utf8');

  expect(source).toContain('function errorMessage(error: unknown): string');
  expect(source).toContain('loadError = `Failed to load docs catalog: ${errorMessage(error)}`;');
  expect(source).toContain('loadError = `Failed to load document: ${errorMessage(error)}`;');
  expect(source).toContain('data-testid="docs-error"');
  expect(source).not.toContain('console.error');
  expect(source).not.toContain('console.warn');
});

test('docs view exposes only canonical docs and keeps responsive scroll local', () => {
  const source = readFileSync('frontend/src/lib/components/Views/DocsView.svelte', 'utf8');

  expect(source).toContain("manifest.sections.filter((section) => section.kind === 'live')");
  expect(source).toContain("item.id === docId && item.kind === 'live'");
  expect(source).not.toContain('Live + Archive');
  expect(source).not.toContain('archive-toggle');
  expect(source).not.toContain('showArchive');
  const topbar = readFileSync('frontend/src/lib/components/Topbar.svelte', 'utf8');
  expect(topbar).toMatch(/\.topbar\.editorial\s*\{[^}]*\bheight: 64px;/);
  const mobile = source.split('@media (max-width: 980px)')[1];
  const sidebar = mobile?.match(/\.docs-sidebar\s*\{([^}]*)\}/)?.[1]?.split(';').map(rule => rule.trim());
  expect(sidebar).toContain('top: 64px');
  expect(sidebar).toContain('height: calc(100dvh - 64px)');
  expect(sidebar).toContain('max-height: calc(100dvh - 64px)');
  expect(sidebar).toContain('overscroll-behavior: contain');
  expect(source).toContain('overscroll-behavior-inline: contain;');
});
