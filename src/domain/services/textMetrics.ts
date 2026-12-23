// 字數：中日韓文字逐字計數，英數字以詞計數，標點與空白不計。
const WORD_PATTERN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|[A-Za-z0-9\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19]+(?:['\u2019-][A-Za-z0-9\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19]+)*/g;

export function countWords(value: string): number {
  return (value.match(WORD_PATTERN) ?? []).length;
}

export function countCharacters(value: string): number {
  return value.replace(/\s/g, '').length;
}
