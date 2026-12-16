import { afterAll, expect, it, rs } from '@rstest/core';

it('leaves storage, cookies, IndexedDB, the URL, the title and rs state behind', async () => {
  localStorage.setItem('leaked', '1');
  sessionStorage.setItem('leaked', '1');
  document.cookie = 'leaked=1; path=/';
  // Kept open, as an app keeps its connection.
  await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('leaked-database');
    request.addEventListener('upgradeneeded', () => {
      request.result.createObjectStore('leaked');
    });
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error));
  });
  await caches.open('leaked-cache');
  history.pushState(null, '', '?leaked');
  document.title = 'leaked';
  // Neither a window property nor a global object: the realm reset does not reach it.
  rs.spyOn(history, 'back').mockImplementation(() => {});
  rs.setConfig({ testTimeout: 12_345 });
  rs.stubEnv('RSTEST_E2E_LEAKED_ENV', 'leaked');
  Object.assign(rs, { leakedHelper: true });
  rs.useFakeTimers();
  expect(rs.isFakeTimers()).toBe(true);
});

// An app still writing as its file ends: its connection closes only once the transaction does.
const keepWritingForASecond = () => {
  const request = indexedDB.open('busy-database');
  request.addEventListener('upgradeneeded', () => {
    request.result.createObjectStore('busy');
  });
  request.addEventListener('success', () => {
    const store = request.result
      .transaction('busy', 'readwrite')
      .objectStore('busy');
    const end = performance.now() + 1000;
    const writeAgain = () => {
      if (performance.now() < end) {
        store.put(0, 'key').addEventListener('success', writeAgain);
      }
    };
    writeAgain();
  });
};

// Fails after its tests: the setup files' afterAll hooks after it are skipped.
afterAll(() => {
  keepWritingForASecond();
  throw new Error('e-leaves-page-state afterAll fails');
});
