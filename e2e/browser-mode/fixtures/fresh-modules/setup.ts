import { afterAll } from '@rstest/core';
import { state } from './state';

afterAll(() => {
  state.count += 1;
});
