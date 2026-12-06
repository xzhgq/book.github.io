export type EntityId = string;

export interface BaseRecord {
  id: EntityId;
  createdAt: number;
  updatedAt: number;
  schemaVersion: number;
  deletedAt?: number;
}

export interface Project extends BaseRecord {
  lengthType?: 'long' | 'medium' | 'short';
  title: string;
  author: string;
  synopsis: string;
  language: string;
  status: 'draft' | 'revising' | 'complete' | 'archived';
}

export interface StorySection extends BaseRecord {
  projectId: EntityId;
  parentId: EntityId | null;
  kind: 'part' | 'chapter' | 'scene';
  title: string;
  sortKey: string;
}

export interface ManuscriptDocument extends BaseRecord {
  sectionId: EntityId;
  revision: number;
  editorState: string;
  plainText: string;
  wordCount: number;
}

export type StoryEntityKind = 'character' | 'place' | 'object' | 'group' | 'rule';

export interface StoryEntity extends BaseRecord {
  projectId: EntityId;
  kind: StoryEntityKind;
  name: string;
  summary: string;
  attributes: Record<string, string>;
}

export interface StoryRelation extends BaseRecord {
  projectId: EntityId;
  fromId: EntityId;
  toId: EntityId;
  relation: string;
  note: string;
}

export interface Snapshot extends BaseRecord {
  documentId: EntityId;
  revision: number;
  label: string;
  editorState: string;
  plainText: string;
}

export interface AppPreference {
  key: string;
  value: unknown;
  updatedAt: number;
}