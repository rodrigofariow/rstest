import { describe, expect, it } from '@rstest/core';
import { runBrowserCli } from './utils';

const env = {
  RSTEST_BROWSER_SHARED_PAGES: '1',
  RSTEST_BROWSER_FRESH_MODULES: '1',
  RSTEST_BROWSER_SINGLE_PAGE: '1',
};

describe('browser mode - fresh modules on a shared page (#2306 prototype)', () => {
  it('gives each file fresh modules and the realm the first file found', async () => {
    const { expectExecSuccess, cli } = await runBrowserCli('fresh-modules', {
      args: ['a-leaves', 'b-starts-fresh'],
      env,
    });

    await expectExecSuccess();
    expect(cli.stdout).toContain('2 test files on one page');
    expect(cli.stdout).toMatch(/Tests.*4 passed/);
  });

  it('fails the next file on what the reset cannot undo', async () => {
    const { expectExecFailed, cli } = await runBrowserCli('fresh-modules', {
      args: ['c-defines-element', 'd-after-element'],
      env,
    });

    await expectExecFailed();
    const output = `${cli.stdout}${cli.stderr}`;
    expect(output).toContain('c-defines-element.test.ts ran before this file');
    expect(output).toContain('custom elements fresh-leaked-element');
    expect(output).toMatch(/Test Files.*1 failed.*1 passed/);
  });
});
