import { expect, it } from '@rstest/core';

it('defines a custom element', () => {
  customElements.define('fresh-leaked-element', class extends HTMLElement {});
  expect(customElements.get('fresh-leaked-element')).toBeDefined();
});
