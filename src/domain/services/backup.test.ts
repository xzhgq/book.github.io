import { describe, expect, it } from 'vitest';
import { parseProjectBackup } from './backup';

const validBackup = JSON.stringify({
  format: 'cloud-manuscript-project',
  version: 1,
  exportedAt: 1,
  project: { id: 'project-1', title: '測試作品' },
  sections: [], documents: [], storyEntities: [], storyRelations: [], snapshots: [],
});

describe('project backup format', () => {
  it('accepts a supported project backup envelope', () => {
    expect(parseProjectBackup(validBackup).project.title).toBe('測試作品');
  });

  it('rejects malformed JSON', () => {
    expect(() => parseProjectBackup('{broken')).toThrow('不是有效的 JSON');
  });

  it('rejects unknown or incomplete backup formats', () => {
    expect(() => parseProjectBackup(JSON.stringify({ format: 'other', version: 9 }))).toThrow('不相容');
  });
});
