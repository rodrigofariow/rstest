import { expect, it, rs } from '@rstest/core';

it('starts with the storage, cookies and IndexedDB of a new browser context', async () => {
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
  expect(document.cookie).toBe('');
  const databases = await indexedDB.databases();
  const names = databases.map(({ name }) => name);
  expect(names).not.toContain('leaked-database');
  expect(names).not.toContain('busy-database');
  expect(await caches.keys()).not.toContain('leaked-cache');
});

it('starts at the URL and with the title the page opened with', () => {
  expect(location.search).not.toContain('leaked');
  expect(document.title).not.toBe('leaked');
});

it('starts with rs as a page of its own has it', () => {
  expect(rs.isFakeTimers()).toBe(false);
  expect(rs.isMockFunction(history.back)).toBe(false);
  expect(rs.getConfig().testTimeout).not.toBe(12_345);
  expect(process.env.RSTEST_E2E_LEAKED_ENV).toBeUndefined();
  expect('leakedHelper' in rs).toBe(false);
});
