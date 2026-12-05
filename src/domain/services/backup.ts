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
  localPreferences?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseProjectBackup(source: string): ProjectBackup {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error('備份檔不是有效的 JSON。'); }
  if (!isRecord(value) || value.format !== 'cloud-manuscript-project' || value.version !== 1 ||
      !isRecord(value.project) || typeof value.project.id !== 'string' ||
      typeof value.project.title !== 'string' ||
      !Array.isArray(value.sections) || !Array.isArray(value.documents) ||
      !Array.isArray(value.storyEntities) || !Array.isArray(value.storyRelations) ||
      !Array.isArray(value.snapshots) ||
      (value.localPreferences !== undefined && (!isRecord(value.localPreferences) || Object.values(value.localPreferences).some((item) => typeof item !== 'string')))) {
    throw new Error('備份格式不相容或資料不完整。');
  }
  const projectId = value.project.id as string;
  const sectionIds = new Set(value.sections.filter(isRecord).map((item) => item.id).filter((id): id is string => typeof id === 'string'));
  const documentIds = new Set(value.documents.filter(isRecord).map((item) => item.id).filter((id): id is string => typeof id === 'string'));
  const entityIds = new Set(value.storyEntities.filter(isRecord).map((item) => item.id).filter((id): id is string => typeof id === 'string'));
  if (sectionIds.size !== value.sections.length || documentIds.size !== value.documents.length ||
      entityIds.size !== value.storyEntities.length ||
      value.sections.some((item) => !isRecord(item) || typeof item.id !== 'string' || item.projectId !== projectId ||
        (item.parentId !== null && (typeof item.parentId !== 'string' || !sectionIds.has(item.parentId)))) ||
      value.documents.some((item) => !isRecord(item) || typeof item.id !== 'string' || typeof item.sectionId !== 'string' || !sectionIds.has(item.sectionId)) ||
      value.storyEntities.some((item) => !isRecord(item) || typeof item.id !== 'string' || item.projectId !== projectId) ||
      value.storyRelations.some((item) => !isRecord(item) || item.projectId !== projectId ||
        typeof item.fromId !== 'string' || typeof item.toId !== 'string' || !entityIds.has(item.fromId) || !entityIds.has(item.toId)) ||
      value.snapshots.some((item) => !isRecord(item) || typeof item.documentId !== 'string' || !documentIds.has(item.documentId))) {
    throw new Error('備份檔的章節、正文或關聯資料不完整，為避免遺失內容，已停止還原。');
  }
  return value as unknown as ProjectBackup;
}

export async function exportProjectBackup(projectId: string): Promise<string> {
  const project = await database.projects.get(projectId);
  if (!project) throw new Error('找不到要匯出的作品。');
  // Full backups include soft-deleted records and their documents as well.
  const sections = await database.sections.where('projectId').equals(projectId).toArray();
  const sectionIds = sections.map((section) => section.id);
  const documents = sectionIds.length ? await database.documents.where('sectionId').anyOf(sectionIds).toArray() : [];
  const documentIds = documents.map((document) => document.id);
  const [storyEntities, storyRelations, snapshots] = await Promise.all([
    database.storyEntities.where('projectId').equals(projectId).toArray(),
    database.storyRelations.where('projectId').equals(projectId).toArray(),
    documentIds.length ? database.snapshots.where('documentId').anyOf(documentIds).toArray() : Promise.resolve([]),
  ]);
  const bundle: ProjectBackup = {
    format: 'cloud-manuscript-project', version: 1, exportedAt: Date.now(),
    project, sections, documents, storyEntities, storyRelations, snapshots,
    localPreferences: (() => {
      const prefix = `cloud-manuscript:${projectId}:`;
      const preferences: Record<string, string> = {};
      for (let index = 0; index < window.localStorage.length; index++) {
        const key = window.localStorage.key(index);
        if (key?.startsWith(prefix)) preferences[key.slice(prefix.length)] = window.localStorage.getItem(key) ?? '';
      }
      return preferences;
    })(),
  };
  return JSON.stringify(bundle, null, 2);
}

function prepareProjectBackup(backup: ProjectBackup) {
  const projectId = crypto.randomUUID();
  const sectionIds = new Map(backup.sections.map((item) => [item.id, crypto.randomUUID()]));
  const documentIds = new Map(backup.documents.map((item) => [item.id, crypto.randomUUID()]));
  const entityIds = new Map(backup.storyEntities.map((item) => [item.id, crypto.randomUUID()]));

  const project: Project = { ...backup.project, id: projectId };
  const sections: StorySection[] = backup.sections.map((item) => ({
    ...item, id: sectionIds.get(item.id)!, projectId,
    parentId: item.parentId ? sectionIds.get(item.parentId) ?? null : null,
  }));
  const documents: ManuscriptDocument[] = backup.documents.map((item) => ({
    ...item, id: documentIds.get(item.id)!, sectionId: sectionIds.get(item.sectionId)!,
  }));
  const storyEntities: StoryEntity[] = backup.storyEntities.map((item) => ({
    ...item, id: entityIds.get(item.id)!, projectId,
  }));
  const storyRelations: StoryRelation[] = backup.storyRelations.map((item) => ({
    ...item, id: crypto.randomUUID(), projectId,
    fromId: entityIds.get(item.fromId)!, toId: entityIds.get(item.toId)!,
  }));
  const snapshots: Snapshot[] = backup.snapshots.map((item) => ({
    ...item, id: crypto.randomUUID(), documentId: documentIds.get(item.documentId)!,
  }));
  const preferences = Object.entries(backup.localPreferences ?? {}).map(([key, value]) => ({
    key: `cloud-manuscript:${projectId}:${key}`, value,
  }));
  return { project, sections, documents, storyEntities, storyRelations, snapshots, preferences };
}

export async function importProjectBackups(sources: string[]): Promise<Project[]> {
  if (sources.length === 0) throw new Error('備份檔內沒有可還原的作品。');
  // Validate every entry before writing anything.
  const backups = sources.map(parseProjectBackup);
  const prepared = backups.map(prepareProjectBackup);
  const preferenceKeys: string[] = [];

  try {
    // Stage preferences first; if storage is unavailable, do not import database rows.
    for (const item of prepared) {
      for (const preference of item.preferences) {
        window.localStorage.setItem(preference.key, preference.value);
        preferenceKeys.push(preference.key);
      }
    }
    await database.transaction('rw',
      [database.projects, database.sections, database.documents, database.storyEntities, database.storyRelations, database.snapshots],
      async () => {
        for (const item of prepared) {
          await database.projects.add(item.project);
          if (item.sections.length) await database.sections.bulkAdd(item.sections);
          if (item.documents.length) await database.documents.bulkAdd(item.documents);
          if (item.storyEntities.length) await database.storyEntities.bulkAdd(item.storyEntities);
          if (item.storyRelations.length) await database.storyRelations.bulkAdd(item.storyRelations);
          if (item.snapshots.length) await database.snapshots.bulkAdd(item.snapshots);
        }
      },
    );
  } catch (error) {
    for (const key of preferenceKeys) window.localStorage.removeItem(key);
    throw error;
  }
  return prepared.map((item) => item.project);
}

export async function importProjectBackup(source: string): Promise<Project> {
  const [project] = await importProjectBackups([source]);
  return project;
}
