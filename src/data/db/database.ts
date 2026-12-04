import Dexie, { type EntityTable } from 'dexie';
import type {
  AppPreference, ManuscriptDocument, Project, Snapshot,
  StoryEntity, StoryRelation, StorySection,
} from '../../domain/entities/types';

export class ManuscriptDatabase extends Dexie {
  projects!: EntityTable<Project, 'id'>;
  sections!: EntityTable<StorySection, 'id'>;
  documents!: EntityTable<ManuscriptDocument, 'id'>;
  storyEntities!: EntityTable<StoryEntity, 'id'>;
  storyRelations!: EntityTable<StoryRelation, 'id'>;
  snapshots!: EntityTable<Snapshot, 'id'>;
  preferences!: EntityTable<AppPreference, 'key'>;

  constructor() {
    super('cloud-manuscript');
    this.version(1).stores({
      projects: 'id, updatedAt, status',
      sections: 'id, projectId, parentId, [projectId+sortKey], kind',
      documents: 'id, sectionId, updatedAt',
      storyEntities: 'id, projectId, kind, name',
      storyRelations: 'id, projectId, fromId, toId',
      snapshots: 'id, documentId, [documentId+revision]',
      preferences: 'key',
    });
  }
}

export const database = new ManuscriptDatabase();