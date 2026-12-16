import { expect, it, rs } from '@rstest/core';

it('resets the modules of the page it shares', async () => {
  rs.resetModules();
  const { pageLivedEvaluation } = await import('../page-lived');
  expect(pageLivedEvaluation).toBe(2);
});
