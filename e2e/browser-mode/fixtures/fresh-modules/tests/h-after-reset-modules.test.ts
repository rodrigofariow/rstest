import { expect, it } from '@rstest/core';
import { pageLivedEvaluation } from '../page-lived';

it('gets the copy of a module the page loaded before the first file', () => {
  expect(pageLivedEvaluation).toBe(1);
});
