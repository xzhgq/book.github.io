export function countWords(value: string): number {
  return (value.trim().match(/\S+/g) ?? []).length;
}

export function countCharacters(value: string): number {
  return value.replace(/\s/g, '').length;
}
