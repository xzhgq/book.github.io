import { describe, expect, it } from 'vitest';
import { countCharacters, countWords } from './textMetrics';

describe('manuscript text metrics', () => {
  it('counts Chinese characters one by one', () => {
    expect(countWords('這是檢查用的測試文字。')).toBe(10);
    expect(countWords('雨落下來\n故事開始')).toBe(8);
  });

  it('counts English words separated by whitespace', () => {
    expect(countWords('the quick brown fox')).toBe(4);
    expect(countWords("don't stop")).toBe(2);
  });

  it('counts mixed Chinese, English and numbers', () => {
    expect(countWords('第3章 hello 世界 2026')).toBe(7);
  });

  it('does not count punctuation or whitespace as words', () => {
    expect(countWords('你好，世界！ ……')).toBe(4);
    expect(countWords('  \n\t ')).toBe(0);
    expect(countWords('')).toBe(0);
  });

  it('counts non-whitespace characters without changing source text', () => {
    expect(countCharacters('雨 落\n下來')).toBe(4);
    expect(countCharacters('這是檢查用的測試文字。')).toBe(11);
  });
});
