import {
  getRealTimers,
  globalApis,
} from '@rstest/core/internal/browser-runtime';
import type { BrowserFreshModulesOptions } from '../protocol';
import { Locator, page } from './locator';

// Prototype for web-infra-dev/rstest#2306. Modules evaluated again add their listeners,
// timers and global patches a second time while the previous copies stay live, so evicting
// modules only works together with putting the realm back.

type Recorder = { release: (log: string[]) => void };

const RUNNER_GLOBAL_KEY =
  /^(?:__rstest|__RSTEST|RSTEST_|@rstest|webpackChunk|rspackChunk|__webpack|__rspack)/;
const RUNNER_GLOBAL_SYMBOL =
  /^(?:rstest|expect-global|\$\$jest|jest-|asymmetric-matchers|matchers-object|chai)/i;

// The runner's and the test framework's own state lives on these: expect's matcher registry,
// rstest's API and timers, the chunk loader's arrays.
const GLOBAL_APIS: ReadonlySet<string> = new Set(globalApis);

const isRunnerGlobal = (key: PropertyKey): boolean =>
  typeof key === 'string'
    ? RUNNER_GLOBAL_KEY.test(key) || GLOBAL_APIS.has(key)
    : typeof key === 'symbol' &&
      RUNNER_GLOBAL_SYMBOL.test(key.description ?? '');

const describeTarget = (target: EventTarget): string =>
  target === window
    ? 'window'
    : target === document
      ? 'document'
      : target instanceof Node
        ? target.nodeName
        : target.constructor.name;

type AddedListener = {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
  options: boolean | AddEventListenerOptions | undefined;
};

// Listeners on nodes go with the nodes; these targets outlive every file.
const isPageTarget = (target: EventTarget): boolean =>
  target === window ||
  target === document ||
  target === document.documentElement ||
  target === document.head ||
  target === document.body ||
  target === window.visualViewport ||
  target === screen.orientation ||
  target === document.fonts ||
  target instanceof MediaQueryList;

// Event handler properties (`body.onclick = fn`) are neither listeners nor attributes. React sets
// `onclick` on a portal's container, document.body, only while it is empty, so every later file
// would keep the first file's handler.
type PageHandlers = {
  label: string;
  target: EventTarget;
  values: Map<string, unknown>;
}[];

const snapshotPageHandlers = (): PageHandlers =>
  (
    [
      ['window', window],
      ['document', document],
      ['html', document.documentElement],
      ['head', document.head],
      ['body', document.body],
      ['visualViewport', window.visualViewport],
      ['screen.orientation', screen.orientation],
      ['document.fonts', document.fonts],
    ] as const
  ).flatMap(([label, target]) => {
    if (!target) {
      return [];
    }
    const values = new Map<string, unknown>();
    for (const key in target) {
      if (key.startsWith('on')) {
        values.set(key, Reflect.get(target, key));
      }
    }
    return [{ label, target, values }];
  });

const restorePageHandlers = (handlers: PageHandlers, log: string[]): void => {
  for (const { label, target, values } of handlers) {
    for (const [key, handler] of values) {
      if (!Object.is(Reflect.get(target, key), handler)) {
        log.push(`=${label}.${key}`);
        Reflect.set(target, key, handler);
      }
    }
  }
};

const recordPageListeners = (
  keep: readonly string[],
  logRemoved: boolean,
): Recorder => {
  const added: AddedListener[] = [];
  const bundleOrigin = `${location.origin}/static/`;
  // Only what the test bundle adds: Playwright installs listeners of its own once and expects
  // them to stay, and rstest's are part of the page.
  const isAddedByBundleCode = (): boolean => {
    const caller = new Error().stack?.split('\n')[3] ?? '';
    return (
      caller.includes(bundleOrigin) && !/_rstest_(?:browser|core)_/.test(caller)
    );
  };
  const addEventListener = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (listener != null && isPageTarget(this) && isAddedByBundleCode()) {
      added.push({ target: this, type, listener, options });
    }
    return addEventListener.call(this, type, listener, options);
  };
  return {
    release: (log) => {
      for (const { target, type, listener, options } of added.splice(0)) {
        const name = describeTarget(target);
        if (keep.includes(name) || keep.includes(`${name}:${type}`)) {
          continue;
        }
        if (logRemoved) {
          const source = String(
            'handleEvent' in listener ? listener.handleEvent : listener,
          );
          log.push(
            `L ${name}:${type}:${source.slice(0, 90).replace(/\s+/g, ' ')}`,
          );
        }
        target.removeEventListener(type, listener, options);
      }
    },
  };
};

const TIMERS = [
  ['setTimeout', 'clearTimeout'],
  ['setInterval', 'clearInterval'],
  ['requestAnimationFrame', 'cancelAnimationFrame'],
  ['requestIdleCallback', 'cancelIdleCallback'],
] as const;

type TimerWindow = Record<
  (typeof TIMERS)[number][number],
  ((...args: unknown[]) => unknown) | undefined
>;

const recordPageTimers = (): Recorder => {
  const timerWindow = window as unknown as TimerWindow;
  const kinds = TIMERS.flatMap(([start, cancel]) => {
    const startTimer = timerWindow[start];
    const cancelTimer = timerWindow[cancel];
    if (!startTimer || !cancelTimer) {
      return [];
    }
    const ids = new Set<unknown>();
    timerWindow[start] = function (this: unknown, ...args: unknown[]) {
      const id = startTimer.apply(this, args);
      ids.add(id);
      return id;
    };
    return [{ ids, cancelTimer }];
  });
  return {
    release: () => {
      for (const { ids, cancelTimer } of kinds) {
        for (const id of ids) {
          cancelTimer.call(window, id);
        }
        ids.clear();
      }
    },
  };
};

const RESOURCES = [
  ['MutationObserver', 'disconnect'],
  ['ResizeObserver', 'disconnect'],
  ['IntersectionObserver', 'disconnect'],
  ['PerformanceObserver', 'disconnect'],
  ['Worker', 'terminate'],
  ['WebSocket', 'close'],
  ['EventSource', 'close'],
  ['BroadcastChannel', 'close'],
] as const;

type Releasable = Record<string, () => void>;

const recordPageResources = (): Recorder => {
  const created: [Releasable, string][] = [];
  const resourceWindow = window as unknown as Record<
    string,
    (new (...args: unknown[]) => Releasable) | undefined
  >;
  for (const [name, release] of RESOURCES) {
    const Native = resourceWindow[name];
    if (typeof Native !== 'function') {
      continue;
    }
    const Recorded = class extends Native {
      constructor(...args: unknown[]) {
        super(...args);
        created.push([this, release]);
      }
    };
    Object.defineProperty(Recorded, 'name', { value: name });
    resourceWindow[name] = Recorded;
  }
  return {
    release: () => {
      for (const [resource, release] of created.splice(0)) {
        try {
          resource[release]?.();
        } catch {
          // Already closed or terminated by the file itself.
        }
      }
    },
  };
};

const NOT_RESTORED_OBJECTS = new Set([
  'window',
  'self',
  'globalThis',
  'frames',
  'top',
  'parent',
  'console',
  'localStorage',
  'sessionStorage',
  'location',
]);

type ObjectSnapshot = {
  label: string;
  descriptors: Record<PropertyKey, PropertyDescriptor>;
};

const sameDescriptor = (
  before: PropertyDescriptor,
  now: PropertyDescriptor,
): boolean =>
  Object.is(before.value, now.value) &&
  before.get === now.get &&
  before.set === now.set;

const snapshotObjects = (
  windowDescriptors: Record<PropertyKey, PropertyDescriptor>,
): Map<object, ObjectSnapshot> => {
  const objects = new Map<object, ObjectSnapshot>();
  const add = (label: string, object: unknown) => {
    if (
      object === null ||
      (typeof object !== 'object' && typeof object !== 'function') ||
      object === window ||
      objects.has(object)
    ) {
      return;
    }
    objects.set(object, {
      label,
      descriptors: Object.getOwnPropertyDescriptors(object),
    });
  };
  add('document.documentElement', document.documentElement);
  add('document.head', document.head);
  add('document.body', document.body);
  // Setup files patch the locator API on every evaluation; rstest keeps its modules.
  add('Locator.prototype', Locator.prototype);
  add('page', page);
  // Not reachable from a window property, and polyfills patch them as much as the others.
  const iteratorOf = (iterable: Iterable<unknown>) =>
    Object.getPrototypeOf(iterable[Symbol.iterator]());
  const generator = Object.getPrototypeOf(function* () {});
  const asyncGenerator = Object.getPrototypeOf(async function* () {});
  for (const [label, object] of [
    ['%IteratorPrototype%', Object.getPrototypeOf(iteratorOf([]))],
    ['%ArrayIteratorPrototype%', iteratorOf([])],
    ['%StringIteratorPrototype%', iteratorOf('')],
    ['%MapIteratorPrototype%', iteratorOf(new Map())],
    ['%SetIteratorPrototype%', iteratorOf(new Set())],
    ['%GeneratorFunction.prototype%', generator],
    ['%GeneratorPrototype%', generator.prototype],
    ['%AsyncGeneratorFunction.prototype%', asyncGenerator],
    ['%AsyncGeneratorPrototype%', asyncGenerator.prototype],
    [
      '%AsyncIteratorPrototype%',
      Object.getPrototypeOf(asyncGenerator.prototype),
    ],
    ['%AsyncFunction.prototype%', Object.getPrototypeOf(async () => {})],
    ['%TypedArray%', Object.getPrototypeOf(Uint8Array)],
    ['%TypedArray.prototype%', Object.getPrototypeOf(Uint8Array.prototype)],
  ] as const) {
    add(label, object);
  }
  for (const key of Object.keys(windowDescriptors)) {
    if (isRunnerGlobal(key) || NOT_RESTORED_OBJECTS.has(key)) {
      continue;
    }
    const value: unknown = windowDescriptors[key]?.value;
    add(key, value);
    if (typeof value === 'function' && value.prototype) {
      add(`${key}.prototype`, value.prototype);
    }
  }
  return objects;
};

const restoreObjects = (
  objects: Map<object, ObjectSnapshot>,
  log: string[],
): void => {
  for (const [object, { label, descriptors }] of objects) {
    for (const key of Reflect.ownKeys(object)) {
      const before = descriptors[key];
      const now = Object.getOwnPropertyDescriptor(object, key);
      if (
        !now ||
        (before && sameDescriptor(before, now)) ||
        !now.configurable
      ) {
        continue;
      }
      log.push(`${before ? '~' : '-'}${label}.${String(key)}`);
      if (before) {
        Object.defineProperty(object, key, before);
      } else {
        Reflect.deleteProperty(object, key);
      }
    }
    for (const key of Reflect.ownKeys(descriptors)) {
      const before = descriptors[key];
      if (before && !Object.getOwnPropertyDescriptor(object, key)) {
        log.push(`+${label}.${String(key)}`);
        Object.defineProperty(object, key, before);
      }
    }
  }
};

const firstOf = (
  target: EventTarget,
  types: readonly string[],
): Promise<void> =>
  new Promise((resolve) => {
    for (const type of types) {
      target.addEventListener(type, () => resolve(), { once: true });
    }
  });

type DatabaseConnections = {
  /** Resolves once they are closed: one closed while a transaction runs stays open until it ends. */
  closeAll: () => Promise<void>;
};

// The previous file's app keeps its connections open, and an open connection blocks deleting
// its database.
const recordDatabaseConnections = (): DatabaseConnections => {
  const requests: IDBOpenDBRequest[] = [];
  const running = new Set<Promise<void>>();
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (
    this: IDBFactory,
    ...args: Parameters<IDBFactory['open']>
  ) {
    const request = open.apply(this, args);
    requests.push(request);
    return request;
  };
  const transaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase['transaction']>
  ) {
    const created = transaction.apply(this, args);
    // Not on `error`: a failed request fires it at its transaction, which goes on when the app
    // handles it.
    const ended = firstOf(created, ['complete', 'abort']);
    running.add(ended);
    void ended.then(() => running.delete(ended));
    return created;
  };
  return {
    closeAll: async () => {
      await Promise.all(
        requests.splice(0).map(async (request) => {
          if (request.readyState === 'pending') {
            await firstOf(request, ['success', 'error']);
          }
          // Undefined when the open failed.
          (request.result as IDBDatabase | undefined)?.close();
        }),
      );
      await Promise.all(running);
    },
  };
};

// A page of its own opens in a new browser context, with none of these.
type StorageSnapshot = {
  localStorage: [string, string][];
  sessionStorage: [string, string][];
  cookies: ReadonlySet<string>;
  databases: ReadonlySet<string>;
  caches: ReadonlySet<string>;
};

const storageEntries = (storage: Storage): [string, string][] =>
  Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index) ?? '';
    return [key, storage.getItem(key) ?? ''];
  });

const cookieNames = (): Set<string> =>
  new Set(
    document.cookie
      .split(';')
      .map((cookie) => cookie.split('=', 1)[0]?.trim() ?? '')
      .filter(Boolean),
  );

const snapshotStorage = async (): Promise<StorageSnapshot> => ({
  localStorage: storageEntries(localStorage),
  sessionStorage: storageEntries(sessionStorage),
  cookies: cookieNames(),
  databases: new Set(
    (await indexedDB.databases()).flatMap(({ name }) =>
      name === undefined ? [] : [name],
    ),
  ),
  caches: new Set('caches' in window ? await caches.keys() : []),
});

// Past this, what keeps a database open is outside the page's modules, or a transaction that never
// ends: the next file fails on it instead of hanging.
const DATABASE_RESET_TIMEOUT_MS = 10_000;

const deleteDatabase = (
  name: string,
  closeConnections: () => Promise<void>,
): Promise<boolean> =>
  new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.addEventListener('success', () => resolve(true));
    request.addEventListener('error', () => resolve(false));
    // Opened while the reset awaited: the delete goes ahead once those close too.
    request.addEventListener('blocked', () => void closeConnections());
  });

const restoreDatabases = async (
  fresh: FreshPage,
  log: string[],
  unresettable: string[],
): Promise<void> => {
  const timers = getRealTimers();
  let timeout: ReturnType<typeof timers.setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timeout = timers.setTimeout(
      () => resolve(false),
      DATABASE_RESET_TIMEOUT_MS,
    );
  });
  const { closeAll } = fresh.databaseConnections;
  try {
    // Not deleting meanwhile: an open the app makes while a delete waits on a transaction queues
    // behind the delete, and creates the database again once it is gone.
    await Promise.race([closeAll(), timedOut]);
    const added = (await indexedDB.databases()).flatMap(({ name }) =>
      name === undefined || fresh.storage.databases.has(name) ? [] : [name],
    );
    // Side by side: one held open would leave the others no time before the bound.
    const deleted = await Promise.all(
      added.map((name) =>
        Promise.race([deleteDatabase(name, closeAll), timedOut]),
      ),
    );
    added.forEach((name, index) => {
      log.push(`indexedDB ${name}`);
      if (!deleted[index]) {
        unresettable.push(`it kept the IndexedDB database ${name} open`);
      }
    });
  } finally {
    timers.clearTimeout(timeout);
  }
};

const restoreStorage = async (
  fresh: FreshPage,
  log: string[],
  unresettable: string[],
): Promise<void> => {
  const { storage } = fresh;
  for (const [label, area, entries] of [
    ['localStorage', localStorage, storage.localStorage],
    ['sessionStorage', sessionStorage, storage.sessionStorage],
  ] as const) {
    if (JSON.stringify(storageEntries(area)) === JSON.stringify(entries)) {
      continue;
    }
    log.push(label);
    area.clear();
    for (const [key, value] of entries) {
      area.setItem(key, value);
    }
  }
  const addedCookies = () =>
    [...cookieNames()].filter((name) => !storage.cookies.has(name));
  if (addedCookies().length > 0) {
    log.push('cookies');
    if ('cookieStore' in window) {
      for (const cookie of await cookieStore.getAll()) {
        if (cookie.name === undefined || storage.cookies.has(cookie.name)) {
          continue;
        }
        // Chromium lists both; a cookie is deleted only with the path and domain it was set with.
        const path: unknown = Reflect.get(cookie, 'path');
        const domain: unknown = Reflect.get(cookie, 'domain');
        await cookieStore.delete({
          name: cookie.name,
          ...(typeof path === 'string' && { path }),
          ...(typeof domain === 'string' && { domain }),
        });
      }
    } else {
      for (const name of addedCookies()) {
        document.cookie = `${name}=; max-age=0; path=/`;
      }
    }
    const kept = addedCookies();
    if (kept.length > 0) {
      unresettable.push(`it set the cookies ${kept.join(', ')}`);
    }
  }
  await restoreDatabases(fresh, log, unresettable);
  if ('caches' in window) {
    for (const key of await caches.keys()) {
      if (!storage.caches.has(key)) {
        log.push(`caches ${key}`);
        await caches.delete(key);
      }
    }
  }
};

type PageLivedRstest = Record<
  'useRealTimers' | 'resetConfig' | 'restoreAllMocks' | 'unstubAllEnvs',
  () => unknown
>;

export type FreshRstest = {
  api: PageLivedRstest;
  objects: Map<object, ObjectSnapshot>;
};

/**
 * At the first file, once rstest's API exists: rstest builds it once for the page (#1376), and
 * setup files patch it on every evaluation.
 */
export const snapshotRstest = (api: PageLivedRstest): FreshRstest => ({
  api,
  objects: new Map([
    [api, { label: 'rs', descriptors: Object.getOwnPropertyDescriptors(api) }],
  ]),
});

// A page of its own gets an `rs` with real timers, its config, and no spies or stubbed env.
const restoreRstest = ({ api, objects }: FreshRstest, log: string[]): void => {
  restoreObjects(objects, log);
  api.useRealTimers();
  api.resetConfig();
  api.restoreAllMocks();
  // Its env lives on a runner global. Stubbed globals need nothing more: the window goes back.
  api.unstubAllEnvs();
};

// The registry cannot unregister: a later file would get the first file's class for the name.
const recordCustomElements = (): (() => string[]) => {
  const defined: string[] = [];
  const define = CustomElementRegistry.prototype.define;
  CustomElementRegistry.prototype.define = function (
    this: CustomElementRegistry,
    ...args: Parameters<CustomElementRegistry['define']>
  ) {
    define.apply(this, args);
    defined.push(args[0]);
  };
  return () => defined.splice(0);
};

export type FreshPage = {
  options: BrowserFreshModulesOptions;
  takeCustomElements: () => string[];
  databaseConnections: DatabaseConnections;
  storage: StorageSnapshot;
  location: { url: string; historyState: unknown; title: string };
  recorders: Record<'timers' | 'resources' | 'listeners', Recorder>;
  windowDescriptors: Record<PropertyKey, PropertyDescriptor>;
  handlers: PageHandlers;
  objects: Map<object, ObjectSnapshot>;
  attributes: Map<Element, [string, string][]>;
  head: Set<ChildNode>;
  body: Set<ChildNode>;
};

/** Before the first file's setup files: everything after this is undone before each next file. */
export const snapshotFreshPage = async (
  options: BrowserFreshModulesOptions,
): Promise<FreshPage> => {
  const takeCustomElements = recordCustomElements();
  const databaseConnections = recordDatabaseConnections();
  const recorders = {
    timers: recordPageTimers(),
    resources: recordPageResources(),
    listeners: recordPageListeners(options.keepListeners, options.log),
  };
  const windowDescriptors = Object.getOwnPropertyDescriptors(window) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  return {
    options,
    takeCustomElements,
    databaseConnections,
    storage: await snapshotStorage(),
    location: {
      url: location.href,
      historyState: history.state,
      title: document.title,
    },
    recorders,
    windowDescriptors,
    handlers: snapshotPageHandlers(),
    objects: snapshotObjects(windowDescriptors),
    attributes: new Map(
      [document.documentElement, document.head, document.body].map(
        (element) => [
          element,
          [...element.attributes].map(({ name, value }) => [name, value]),
        ],
      ),
    ),
    head: new Set(document.head.childNodes),
    body: new Set(document.body.childNodes),
  };
};

// Removing a CSP <meta> does not lift its policy, and a second copy reports every violation twice.
const isEnforcedPolicy = (node: ChildNode): boolean =>
  node instanceof HTMLMetaElement &&
  node.httpEquiv.toLowerCase() === 'content-security-policy';

// The chunk loader marks a chunk loaded and never inserts its stylesheet again.
const isChunkStylesheet = (node: ChildNode): boolean =>
  node instanceof HTMLLinkElement &&
  (node.hasAttribute('data-rspack') || node.hasAttribute('data-webpack'));

const restoreWindow = (
  fresh: FreshPage,
  log: string[],
  unresettable: string[],
): void => {
  const kept: string[] = [];
  for (const key of Reflect.ownKeys(window)) {
    if (isRunnerGlobal(key)) {
      continue;
    }
    const now = Object.getOwnPropertyDescriptor(window, key);
    const before = fresh.windowDescriptors[key];
    if (!now || (before && sameDescriptor(before, now))) {
      continue;
    }
    log.push(`${before ? '~' : '-'}${String(key)}`);
    if (now.configurable) {
      if (before) {
        Object.defineProperty(window, key, before);
      } else {
        Reflect.deleteProperty(window, key);
      }
    } else if (before && now.writable) {
      Reflect.set(window, key, before.value);
    } else {
      kept.push(String(key));
    }
  }
  for (const key of Reflect.ownKeys(fresh.windowDescriptors)) {
    const before = fresh.windowDescriptors[key];
    if (
      before &&
      !isRunnerGlobal(key) &&
      !Object.getOwnPropertyDescriptor(window, key)
    ) {
      log.push(`+${String(key)}`);
      Object.defineProperty(window, key, before);
    }
  }
  if (kept.length > 0) {
    unresettable.push(
      `it changed the non-configurable globals ${kept.join(', ')}`,
    );
  }
};

export type FreshPageRestore = {
  /** What it put back, for RSTEST_BROWSER_FRESH_LOG. */
  log: string[];
  /** What the previous file left that nothing can reset; the next file fails on it. */
  unresettable: string[];
};

/** Puts the page back as `snapshotFreshPage` and `snapshotRstest` found it. */
export const restoreFreshPage = async (
  fresh: FreshPage,
  rstest: FreshRstest | undefined,
): Promise<FreshPageRestore> => {
  const log: string[] = [];
  const unresettable: string[] = [];
  const { skip } = fresh.options;
  // First: its fake timers and stubs are on the globals the rest puts back.
  if (rstest && !skip.includes('rstest')) {
    restoreRstest(rstest, log);
  }
  const customElements = fresh.takeCustomElements();
  if (customElements.length > 0) {
    unresettable.push(
      `it defined the custom elements ${customElements.join(', ')}`,
    );
  }
  for (const kind of ['timers', 'resources', 'listeners'] as const) {
    if (!skip.includes(kind)) {
      fresh.recorders[kind].release(log);
    }
  }
  for (const [element, attributes] of fresh.attributes) {
    for (const name of element.getAttributeNames()) {
      if (!attributes.some(([kept]) => kept === name)) {
        log.push(`@${element.nodeName}.${name}`);
        element.removeAttribute(name);
      }
    }
    for (const [name, value] of attributes) {
      if (element.getAttribute(name) !== value) {
        element.setAttribute(name, value);
      }
    }
  }
  for (const node of [...document.head.childNodes]) {
    if (
      !fresh.head.has(node) &&
      !isEnforcedPolicy(node) &&
      !isChunkStylesheet(node)
    ) {
      node.remove();
    }
  }
  for (const node of [...document.body.childNodes]) {
    if (!fresh.body.has(node)) {
      node.remove();
    }
  }
  restoreWindow(fresh, log, unresettable);
  restorePageHandlers(fresh.handlers, log);
  if (!skip.includes('objects')) {
    restoreObjects(fresh.objects, log);
  }
  // After the <head> nodes: a <title> the previous file added is gone with them.
  const { url, historyState, title } = fresh.location;
  if (location.href !== url || !Object.is(history.state, historyState)) {
    log.push('location');
    history.replaceState(historyState, '', url);
  }
  if (document.title !== title) {
    log.push('title');
    document.title = title;
  }
  if (!skip.includes('storage')) {
    await restoreStorage(fresh, log, unresettable);
  }
  return { log, unresettable };
};
