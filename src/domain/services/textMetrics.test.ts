import { describe, expect, it } from 'vitest';
import { countCharacters, countWords } from './textMetrics';

describe('manuscript text metrics', () => {
  it('counts whitespace-separated words', () => {
    expect(countWords('  雨落下來\n故事開始  ')).toBe(2);
  });

  it('returns zero for empty or whitespace-only content', () => {
    expect(countWords('  \n\t ')).toBe(0);
  });

  it('counts non-whitespace characters without changing source text', () => {
    expect(countCharacters('雨 落\n下來')).toBe(4);
  });
});
