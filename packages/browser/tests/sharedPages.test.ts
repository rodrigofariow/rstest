import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { freshModulesOptions } from '../src/sharedPages';

// cspell:ignore storag

describe('RSTEST_BROWSER_FRESH_SKIP', () => {
  beforeEach(() => {
    rs.stubEnv('RSTEST_BROWSER_SHARED_PAGES', '1');
    rs.stubEnv('RSTEST_BROWSER_FRESH_MODULES', '1');
  });

  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it('takes reset names and listeners to keep', () => {
    rs.stubEnv(
      'RSTEST_BROWSER_FRESH_SKIP',
      'storage,keep:window,timers,keep:document:click',
    );

    expect(freshModulesOptions()).toEqual({
      skip: ['storage', 'timers'],
      keepListeners: ['window', 'document:click'],
      log: false,
    });
  });

  it.each(['storag', 'keep:', 'keep:window:click:extra'])(
    'rejects the unknown entry %s and lists the accepted ones',
    (entry) => {
      rs.stubEnv('RSTEST_BROWSER_FRESH_SKIP', `timers,${entry}`);

      expect(() => freshModulesOptions()).toThrow(
        `RSTEST_BROWSER_FRESH_SKIP has the unknown entry "${entry}". It takes a comma-separated list of timers, resources, listeners, objects, storage, rstest, keep:<target> and keep:<target>:<type>.`,
      );
    },
  );
});
