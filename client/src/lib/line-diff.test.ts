import { describe, expect, test } from 'bun:test';
import { diffTextLines } from './line-diff';

const render = (before: string, after: string) =>
  diffTextLines(before, after).map(({ kind, text }) => `${kind === 'same' ? ' ' : kind === 'added' ? '+' : '-'}${text}`);

describe('diffTextLines', () => {
  test('keeps shared lines as context and puts removals before additions', () => {
    expect(render('a\nb\nc', 'a\nB\nc')).toEqual([' a', '-b', '+B', ' c']);
  });

  test('a new file is all additions, with no empty removed line', () => {
    expect(render('', 'x\ny')).toEqual(['+x', '+y']);
  });

  test('a line shared between two changes stays context', () => {
    expect(render('x\na\ny', 'z\na\nw')).toEqual(['-x', '+z', ' a', '-y', '+w']);
  });

  test('CRLF against LF is not a change', () => {
    expect(render('a\r\nb', 'a\nb')).toEqual([' a', ' b']);
  });
});
