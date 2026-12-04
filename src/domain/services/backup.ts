import { database } from '../../data/db/database';
import type {
  ManuscriptDocument, Project, Snapshot, StoryEntity, StoryRelation, StorySection,
} from '../entities/types';

export interface ProjectBackup {
  format: 'cloud-manuscript-project';
  version: 1;
  exportedAt: number;
  project: Project;
  sections: StorySection[];
  documents: ManuscriptDocument[];
  storyEntities: StoryEntity[];
  storyRelations: StoryRelation[];
  snapshots: Snapshot[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseProjectBackup(source: string): ProjectBackup {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('備份檔不是有效的 JSON。');
  }
  if (!isRecord(value) || value.format !== 'cloud-manuscript-project' || value.version !== 1 ||
      !isRecord(value.project) || typeof value.project.id !== 'string' ||
      typeof value.project.title !== 'string' ||
      !Array.isArray(value.sections) || !Array.isArray(value.documents) ||
      !Array.isArray(value.storyEntities) || !Array.isArray(value.storyRelations) ||
      !Array.isArray(value.snapshots)) {
    throw new Error('備份格式不相容或資料不完整。');
  }
  return value as unknown as ProjectBackup;
}

export async function exportProjectBackup(projectId: string): Promise<string> {
  const project = await database.projects.get(projectId);
  if (!project) throw new Error('找不到要匯出的作品。');
  const sections = await database.sections.where('projectId').equals(projectId).toArray();
  const sectionIds = sections.map((section) => section.id);
  const documents = sectionIds.length
    ? await database.documents.where('sectionId').anyOf(sectionIds).toArray()
    : [];
  const documentIds = documents.map((document) => document.id);
  const [storyEntities, storyRelations, snapshots] = await Promise.all([
    database.storyEntities.where('projectId').equals(projectId).toArray(),
    database.storyRelations.where('projectId').equals(projectId).toArray(),
    documentIds.length ? database.snapshots.where('documentId').anyOf(documentIds).toArray() : Promise.resolve([]),
  ]);
  const bundle: ProjectBackup = {
    format: 'cloud-manuscript-project', version: 1, exportedAt: Date.now(),
    project, sections, documents, storyEntities, storyRelations, snapshots,
  };
  return JSON.stringify(bundle, null, 2);
}

export async function importProjectBackup(source: string): Promise<Project> {
  const backup = parseProjectBackup(source);
  const timestamp = Date.now();
  const projectId = crypto.randomUUID();
  const sectionIds = new Map(backup.sections.map((item) => [item.id, crypto.randomUUID()]));
  const documentIds = new Map(backup.documents.map((item) => [item.id, crypto.randomUUID()]));
  const entityIds = new Map(backup.storyEntities.map((item) => [item.id, crypto.randomUUID()]));

  const project: Project = {
    ...backup.project, id: projectId, title: `${backup.project.title}（匯入）`,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
  };
  const sections: StorySection[] = backup.sections.map((item) => ({
    ...item, id: sectionIds.get(item.id)!, projectId,
    parentId: item.parentId ? sectionIds.get(item.parentId) ?? null : null,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
  }));
  const documents: ManuscriptDocument[] = backup.documents.filter((item) => sectionIds.has(item.sectionId)).map((item) => ({
    ...item, id: documentIds.get(item.id)!, sectionId: sectionIds.get(item.sectionId)!,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
  }));
  const storyEntities: StoryEntity[] = backup.storyEntities.map((item) => ({
    ...item, id: entityIds.get(item.id)!, projectId,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
  }));
  const storyRelations: StoryRelation[] = backup.storyRelations.filter((item) => entityIds.has(item.fromId) && entityIds.has(item.toId)).map((item) => ({
    ...item, id: crypto.randomUUID(), projectId,
    fromId: entityIds.get(item.fromId) ?? item.fromId,
    toId: entityIds.get(item.toId) ?? item.toId,
    createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
  }));
  const snapshots: Snapshot[] = backup.snapshots
    .filter((item) => documentIds.has(item.documentId))
    .map((item) => ({
      ...item, id: crypto.randomUUID(), documentId: documentIds.get(item.documentId)!,
      createdAt: timestamp, updatedAt: timestamp, deletedAt: undefined, schemaVersion: 1,
    }));

  await database.transaction('rw',
    [database.projects, database.sections, database.documents,
      database.storyEntities, database.storyRelations, database.snapshots],
    async () => {
      await database.projects.add(project);
      if (sections.length) await database.sections.bulkAdd(sections);
      if (documents.length) await database.documents.bulkAdd(documents);
      if (storyEntities.length) await database.storyEntities.bulkAdd(storyEntities);
      if (storyRelations.length) await database.storyRelations.bulkAdd(storyRelations);
      if (snapshots.length) await database.snapshots.bulkAdd(snapshots);
    },
  );
  return project;
}
