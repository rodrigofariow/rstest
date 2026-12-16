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

// Taken before the test fakes timers: the fake clock stands still.
const now = performance.now.bind(performance);

const openBusyDatabase = (onOpen: (database: IDBDatabase) => void) => {
  const request = indexedDB.open('busy-database');
  request.addEventListener('upgradeneeded', () => {
    request.result.createObjectStore('busy');
  });
  request.addEventListener('success', () => onOpen(request.result));
};

// An app still caching responses as its file ends, for longer than any fixed grace: a connection
// closes only once its transaction does, and a response that arrives meanwhile opens another one.
const keepCachingResponses = () => {
  openBusyDatabase((database) => {
    const store = database.transaction('busy', 'readwrite').objectStore('busy');
    const start = now();
    let cachedAnother = false;
    const writeAgain = () => {
      if (!cachedAnother && now() - start > 2000) {
        cachedAnother = true;
        openBusyDatabase((another) => {
          another
            .transaction('busy', 'readwrite')
            .objectStore('busy')
            .put(1, 'another');
        });
      }
      if (now() - start < 3000) {
        store.put(0, 'key').addEventListener('success', writeAgain);
      }
    };
    writeAgain();
  });
};

// Fails after its tests: the setup files' afterAll hooks after it are skipped.
afterAll(() => {
  keepCachingResponses();
  throw new Error('e-leaves-page-state afterAll fails');
});
