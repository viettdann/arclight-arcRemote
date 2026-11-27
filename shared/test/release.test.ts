import { expect, test } from 'bun:test';
import { isVersionAtLeast } from '../src/release';

test('isVersionAtLeast compares each part as a number, not as text', () => {
  expect(isVersionAtLeast('1.10.0', '1.9.0')).toBe(true);
  expect(isVersionAtLeast('1.0.9', '1.1.0')).toBe(false);
  expect(isVersionAtLeast('2.0.0', '1.1.0')).toBe(true);
  expect(isVersionAtLeast('1.1.0', '1.1.0')).toBe(true);
});

test('isVersionAtLeast counts a source build as the newest', () => {
  expect(isVersionAtLeast('dev', '1.1.0')).toBe(true);
});
