import { globalApis } from '@rstest/core/internal/browser-runtime';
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
  recorders: Record<'timers' | 'resources' | 'listeners', Recorder>;
  windowDescriptors: Record<PropertyKey, PropertyDescriptor>;
  handlers: Map<string, unknown>;
  objects: Map<object, ObjectSnapshot>;
  attributes: Map<Element, [string, string][]>;
  head: Set<ChildNode>;
  body: Set<ChildNode>;
};

/** Before the first file's setup files: everything after this is undone before each next file. */
export const snapshotFreshPage = (
  options: BrowserFreshModulesOptions,
): FreshPage => {
  const takeCustomElements = recordCustomElements();
  const recorders = {
    timers: recordPageTimers(),
    resources: recordPageResources(),
    listeners: recordPageListeners(options.keepListeners, options.log),
  };
  const windowDescriptors = Object.getOwnPropertyDescriptors(window) as Record<
    PropertyKey,
    PropertyDescriptor
  >;
  const handlers = new Map<string, unknown>();
  for (const key of Object.keys(windowDescriptors)) {
    if (key.startsWith('on') && windowDescriptors[key]?.get) {
      handlers.set(key, Reflect.get(window, key));
    }
  }
  return {
    options,
    takeCustomElements,
    recorders,
    windowDescriptors,
    handlers,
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
  for (const [key, handler] of fresh.handlers) {
    if (!Object.is(Reflect.get(window, key), handler)) {
      log.push(`=${key}`);
      Reflect.set(window, key, handler);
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

/** Puts the realm back as `snapshotFreshPage` found it. */
export const restoreFreshPage = (fresh: FreshPage): FreshPageRestore => {
  const log: string[] = [];
  const unresettable: string[] = [];
  const customElements = fresh.takeCustomElements();
  if (customElements.length > 0) {
    unresettable.push(
      `it defined the custom elements ${customElements.join(', ')}`,
    );
  }
  const { skip } = fresh.options;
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
  if (!skip.includes('objects')) {
    restoreObjects(fresh.objects, log);
  }
  return { log, unresettable };
};
