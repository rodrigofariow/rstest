import { readFileSync, statSync } from 'node:fs';
import { relative } from 'pathe';
import type { BrowserFreshModulesOptions } from './protocol';
import type { ScheduledTestFile } from './schedulerSeam';

// Prototype for https://github.com/web-infra-dev/rstest/issues/2306. It changes nothing unless
// the run sets RSTEST_BROWSER_SHARED_PAGES=1, so a project whose Rstest config does not set it
// runs Rstest as released.
export const sharedPagesPatchEnabled = (): boolean =>
  process.env.RSTEST_BROWSER_SHARED_PAGES === '1';

const FRESH_RESETS = [
  'timers',
  'resources',
  'listeners',
  'objects',
  'storage',
  'rstest',
] as const;

type FreshReset = (typeof FRESH_RESETS)[number];

const isFreshReset = (entry: string): entry is FreshReset =>
  FRESH_RESETS.some((reset) => reset === entry);

const KEEP_LISTENERS = /^keep:([^:]+(?::[^:]+)?)$/;

/** RSTEST_BROWSER_FRESH_MODULES=1: every file on a shared page gets fresh modules. */
export const freshModulesOptions = ():
  BrowserFreshModulesOptions | undefined => {
  if (
    !sharedPagesPatchEnabled() ||
    process.env.RSTEST_BROWSER_FRESH_MODULES !== '1'
  ) {
    return undefined;
  }
  const skip: FreshReset[] = [];
  const keepListeners: string[] = [];
  // A typo ignored would reset what the run meant to leave out.
  for (const entry of (process.env.RSTEST_BROWSER_FRESH_SKIP ?? '')
    .split(',')
    .filter(Boolean)) {
    const kept = KEEP_LISTENERS.exec(entry)?.[1];
    if (isFreshReset(entry)) {
      skip.push(entry);
    } else if (kept !== undefined) {
      keepListeners.push(kept);
    } else {
      throw new Error(
        `RSTEST_BROWSER_FRESH_SKIP has the unknown entry "${entry}". It takes a comma-separated list of ${FRESH_RESETS.join(', ')}, keep:<target> and keep:<target>:<type>.`,
      );
    }
  }
  return {
    skip,
    keepListeners,
    log: process.env.RSTEST_BROWSER_FRESH_LOG === '1',
  };
};

const FILES_PER_SHARED_PAGE = 8;
const SHARED_PAGES_PER_WORKER = 3;

const needsOwnPageByPath = new Map<string, boolean>();

const needsOwnPage = (file: ScheduledTestFile): boolean => {
  const pattern = process.env.RSTEST_BROWSER_OWN_PAGE_PATTERN;
  if (!pattern) {
    return false;
  }
  let needsOwn = needsOwnPageByPath.get(file.testPath);
  if (needsOwn === undefined) {
    needsOwn = new RegExp(pattern).test(readFileSync(file.testPath, 'utf8'));
    needsOwnPageByPath.set(file.testPath, needsOwn);
  }
  return needsOwn;
};

type SharedPage = { files: ScheduledTestFile[]; size: number };

// A failure that only shows with some neighbors fails again on a retry, in a file nobody
// touched: the line says how the run was split, and RSTEST_BROWSER_PRINT_PAGES=1 names the files.
const logSharedPages = (
  summary: string,
  pages: readonly { files: readonly ScheduledTestFile[] }[],
  workers: number,
): void => {
  console.info(`[rstest browser patch] ${summary}; ${workers} workers.`);
  if (process.env.RSTEST_BROWSER_PRINT_PAGES !== '1') {
    return;
  }
  pages.forEach((page, index) => {
    console.info(
      `[rstest browser patch] page ${index + 1}: ${page.files
        .map((file) => relative(process.cwd(), file.testPath))
        .join(', ')}`,
    );
  });
};

const compareStrings = (a: string, b: string): number =>
  a < b ? -1 : Number(a > b);

/**
 * Orders `queue` into pages and returns the page of each file: bins of at most 8 files sorted by
 * weighted size, at least 3 per worker, heaviest first. A project with fewer than 8 files per
 * worker keeps a page per file: one slow file bounds it, not the CPU. Returns `undefined` when
 * the patch is off, so the batches are rstest's own.
 */
export const assignSharedPages = (
  queue: ScheduledTestFile[],
  workers: number,
  sharesPages: (file: ScheduledTestFile) => boolean,
): ((file: ScheduledTestFile) => number | undefined) | undefined => {
  if (!sharedPagesPatchEnabled()) {
    return undefined;
  }
  const pageByFile = new Map<ScheduledTestFile, number>();
  const pageOf = (file: ScheduledTestFile): number | undefined =>
    pageByFile.get(file);

  const pagePerFile = (reason: string) => {
    queue.forEach((file, index) => {
      pageByFile.set(file, index);
    });
    logSharedPages(
      `${queue.length} test files, a page each (${reason})`,
      queue.map((file) => ({ files: [file] })),
      workers,
    );
    return pageOf;
  };

  if (!queue.every(sharesPages)) {
    return pagePerFile('isolate is on');
  }
  // Reproduces an order-dependent failure: the selected files, in path order, on one page.
  if (process.env.RSTEST_BROWSER_SINGLE_PAGE === '1') {
    queue.sort((a, b) => compareStrings(a.testPath, b.testPath));
    for (const file of queue) {
      pageByFile.set(file, 0);
    }
    logSharedPages(
      `${queue.length} test files on one page`,
      [{ files: queue }],
      workers,
    );
    return pageOf;
  }
  const shared = queue.filter((file) => !needsOwnPage(file));
  if (shared.length < FILES_PER_SHARED_PAGE * workers) {
    return pagePerFile(
      `pages are shared from ${FILES_PER_SHARED_PAGE * workers} shareable files`,
    );
  }
  // A component spec (.tsx) renders in its tests, and costs far more per byte than a logic spec
  // (.ts). By bytes alone, a page of small, slow component specs can be queued last and run on
  // alone at the end: one of our projects took 97 s instead of 80 s.
  const sizeOf = (file: ScheduledTestFile): number =>
    statSync(file.testPath).size * (file.testPath.endsWith('.tsx') ? 16 : 1);

  const pages: SharedPage[] = Array.from(
    {
      length: Math.max(
        Math.ceil(shared.length / FILES_PER_SHARED_PAGE),
        Math.min(shared.length, SHARED_PAGES_PER_WORKER * workers),
      ),
    },
    () => ({ files: [], size: 0 }),
  );
  // Ties go by path: the discovery order differs from run to run, and so would the pages.
  const bySizeThenPath = [...shared].sort(
    (a, b) => sizeOf(b) - sizeOf(a) || compareStrings(a.testPath, b.testPath),
  );
  for (const file of bySizeThenPath) {
    const smallest = pages
      .filter((candidate) => candidate.files.length < FILES_PER_SHARED_PAGE)
      .reduce((best, candidate) =>
        candidate.size < best.size ? candidate : best,
      );
    smallest.files.push(file);
    smallest.size += sizeOf(file);
  }
  const usedPages = pages.filter((page) => page.files.length > 0);
  const ownPages: SharedPage[] = queue
    .filter(needsOwnPage)
    .map((file) => ({ files: [file], size: sizeOf(file) }));
  const ordered = [...usedPages, ...ownPages].sort(
    (a, b) =>
      b.size - a.size ||
      compareStrings(a.files[0]?.testPath ?? '', b.files[0]?.testPath ?? ''),
  );
  ordered.forEach((page, index) => {
    for (const file of page.files) {
      pageByFile.set(file, index);
    }
  });
  queue.splice(0, queue.length, ...ordered.flatMap((page) => page.files));
  logSharedPages(
    `${queue.length} test files on ${ordered.length} pages: ${shared.length} sharing ${usedPages.length}, ${ownPages.length} on their own`,
    ordered,
    workers,
  );
  return pageOf;
};
