/**
 * @fileoverview Value tables for what Obsidian makes of a path it is asked to
 * open. Every row was read off a live vault: Obsidian 1.16.2, Local REST API
 * 5.6.0 and 4.1.7.
 * @module tests/tools/_shared/open-path.test
 */

import { describe, expect, it } from 'vitest';
import {
  createdPathFor,
  explicitLink,
  linkedPaths,
  placeLinkIn,
  whyUnopenable,
} from '@/mcp-server/tools/definitions/_shared/open-path.js';
import { expectLinearCost } from '../../helpers.js';

describe('placeLinkIn', () => {
  it.each([
    ['N/Plan.md#Two', 'N/Plan.md', '#Two', ['N/Plan.md']],
    ['N/Plan#Two', 'N/Plan', '#Two', ['N/Plan.md']],
    ['N/Plan#^id', 'N/Plan', '#^id', ['N/Plan.md']],
    ['N/Plan.MD#Two', 'N/Plan.MD', '#Two', ['N/Plan.MD', 'N/Plan.md']],
    ['N/Plan.md#', 'N/Plan.md', '#', ['N/Plan.md']],
    ['N/Plan.md#a/b.md', 'N/Plan.md', '#a/b.md', ['N/Plan.md']],
    ['N/doc.pdf#page=2', 'N/doc.pdf', '#page=2', ['N/doc.pdf', 'N/doc.pdf.md']],
    ['N/v1.2#x', 'N/v1.2', '#x', ['N/v1.2.md']],
    ['N/Plan#Release v1.2', 'N/Plan', '#Release v1.2', ['N/Plan.md']],
  ])('%j links into a file', (path, file, place, paths) => {
    const link = placeLinkIn(path);
    expect(link).toEqual({ file, place });
    expect(link && linkedPaths(link)).toEqual(paths);
  });

  it.each([
    ['N/Plan.md', undefined],
    ['N/C#.md', undefined],
    ['N/C#', undefined],
    ['N/C#/x.md', undefined],
    ['N/#Two', undefined],
    ['#Two', undefined],
    ['N/C# tips', 'N/C.md# tips'],
    ['N/Issue #12', 'N/Issue.md#12'],
    ['N/Plan#Node.js', 'N/Plan.md#Node.js'],
    ['N/Plan#A/B', 'N/Plan.md#A/B'],
    ['C# notes/x', 'C.md# notes/x'],
  ])('%j names a file, and %j is the link it could have been', (path, link) => {
    expect(placeLinkIn(path)).toBeUndefined();
    expect(explicitLink(path)).toBe(link);
    if (link) expect(placeLinkIn(link)).toBeDefined();
  });

  it.each([
    ['a run of `#`', (n: number) => `N/Plan${'#'.repeat(n)}`],
    ['a run of spaces before it', (n: number) => `N/Plan${' '.repeat(n)}#x`],
    ['a run of spaces after it', (n: number) => `N/Plan#${' '.repeat(n)}`],
  ])('costs linear time on %s', async (_label, build) => {
    await expectLinearCost(build, (path) => [placeLinkIn(path), explicitLink(path)]);
  });
});

describe('createdPathFor', () => {
  it.each([
    ['Ideas/a.md', 'Ideas/a.md'],
    ['Ideas/a.canvas', 'Ideas/a.canvas'],
    ['Ideas/a.base', 'Ideas/a.base'],
    // The three extensions come out in lower case; the rest of the name is kept.
    ['Ideas/A.MD', 'Ideas/A.md'],
    ['Ideas/a.Canvas', 'Ideas/a.canvas'],
    ['Ideas/a.BASE', 'Ideas/a.base'],
    // Any other name is a title.
    ['Ideas/Brand New', 'Ideas/Brand New.md'],
    ['Ideas/foo.txt', 'Ideas/foo.txt.md'],
    ['Ideas/pic.png', 'Ideas/pic.png.md'],
    ['Ideas/2026.12.26', 'Ideas/2026.12.26.md'],
    ['Ideas/Acme Inc.', 'Ideas/Acme Inc..md'],
    ['Ideas/Road.md.', 'Ideas/Road.md..md'],
    ['Ideas/x..md', 'Ideas/x..md'],
    ['Ideas.md/Road', 'Ideas.md/Road.md'],
    ['md', 'md.md'],
    ['base', 'base.md'],
    // Spaces at either end of the path go; those inside it stay.
    ['Ideas/Road ', 'Ideas/Road.md'],
    ['Ideas/Road.md ', 'Ideas/Road.md'],
    [' Ideas/lead.md', 'Ideas/lead.md'],
    ['Ideas/ lead.md', 'Ideas/ lead.md'],
    ['Ideas /x.md', 'Ideas /x.md'],
    ['Ideas/a  b.md', 'Ideas/a  b.md'],
    // No-break spaces become plain ones, and decomposed accents composed ones.
    ['Ideas/a\u00A0b.md', 'Ideas/a b.md'],
    ['Ideas/a\u202Fb', 'Ideas/a b.md'],
    ['Ideas/Zoe\u0308.md', 'Ideas/Zo\u00EB.md'],
    // Slashes come back in the vault's form.
    ['/Ideas//a.md', 'Ideas/a.md'],
    ['Ideas\\a', 'Ideas/a.md'],
    ['Ideas/', 'Ideas.md'],
  ])('%j creates %j, which creates itself', (path, created) => {
    expect(createdPathFor(path)).toBe(created);
    expect(createdPathFor(created)).toBe(created);
  });

  it.each([
    ['a space run inside a name', (n: number) => `Ideas/A${' '.repeat(n)}B`],
    ['spaces and slashes by turns', (n: number) => `Ideas${'/ '.repeat(n / 2)}`],
    ['a run of combining marks', (n: number) => `Ideas/e${'\u0301'.repeat(n)}.md`],
    ['a run of dots', (n: number) => `Ideas/${'.'.repeat(n)}x`],
  ])('costs linear time on %s', async (_label, build) => {
    await expectLinearCost(build, createdPathFor);
  });
});

describe('whyUnopenable', () => {
  it.each([
    ['Ideas/C#.md', '`#`'],
    ['C# notes/x.md', '`#`'],
    ['Ideas/.hidden.md', 'dot'],
    ['.claude/x.md', 'dot'],
    ['Ideas/LICENSE', 'extension'],
    ['v1.2/LICENSE', 'extension'],
  ])('%j cannot be opened, and the reason names %s', (path, named) => {
    expect(whyUnopenable(path)).toContain(named);
  });

  it.each([
    'Ideas/a.md',
    'Ideas/2026.12.26',
    'Ideas/pic.png',
    'Ideas/Acme Inc.',
    'Ideas/a^b.md',
    'Ideas/a|b.md',
    'Ideas/[a].md',
    'Ideas/what?.md',
  ])('%j can', (path) => {
    expect(whyUnopenable(path)).toBeUndefined();
  });
});
