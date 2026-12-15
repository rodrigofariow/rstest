import { expect, it, rs } from '@rstest/core';
import { state } from '../state';

it('evaluates the modules anew', () => {
  expect(state.count).toBe(0);
});

it('puts the realm back as the first file found it', async () => {
  expect('leakedGlobal' in window).toBe(false);
  expect('leaked' in Array.prototype).toBe(false);
  expect('leaked' in Object.getPrototypeOf(function* () {})).toBe(false);
  expect(document.querySelector('leaked-node')).toBeNull();
  expect(document.body.onclick).toBeNull();
  document.body.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect('leakedInterval' in window).toBe(false);
});

it('advances fake timers after an earlier file polyfilled setImmediate', async () => {
  rs.useFakeTimers({ toFake: ['setTimeout'] });
  const fired = rs.fn();
  setTimeout(fired, 1_000);
  await rs.advanceTimersByTimeAsync(1_000);
  rs.useRealTimers();
  expect(fired).toHaveBeenCalledTimes(1);
});
