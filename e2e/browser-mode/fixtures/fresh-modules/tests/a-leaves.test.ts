import { expect, it, rs } from '@rstest/core';
import '../set-immediate-polyfill';
import { state } from '../state';

it('leaves module state, globals, patches, listeners, handlers, timers and nodes behind', () => {
  state.count += 1;
  Object.assign(window, { leakedGlobal: true });
  Object.assign(Array.prototype, { leaked: true });
  Object.assign(
    Object.getPrototypeOf(function* () {}),
    { leaked: true },
  );
  window.addEventListener('click', () => {
    throw new Error('a listener a-leaves.test.ts added ran in a later file');
  });
  setInterval(() => {
    Object.assign(window, { leakedInterval: true });
  }, 1);
  document.body.append(document.createElement('leaked-node'));
  document.body.onclick = () => {
    throw new Error('a handler a-leaves.test.ts set ran in a later file');
  };
  // Rstest's fake-timer controller lives for the page: first used here, after the polyfill.
  rs.useRealTimers();
  expect(state.count).toBe(1);
});
