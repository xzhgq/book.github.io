import Dexie, { type Table } from 'dexie';
export interface Project { id: string; title: string; description: string; createdAt: number; updatedAt: number }
export interface Chapter { id: string; projectId: string; title: string; order: number; updatedAt: number }
export interface Manuscript { id: string; chapterId: string; content: string; updatedAt: number }
class ManuscriptDB extends Dexie {
  projects!: Table<Project, string>; chapters!: Table<Chapter, string>; manuscripts!: Table<Manuscript, string>;
  constructor(){ super('cloud-manuscript-v1'); this.version(1).stores({projects:'id, updatedAt',chapters:'id, projectId, order',manuscripts:'id, chapterId'}); }
}
export const db = new ManuscriptDB();
export const makeId = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)+Math.random().toString(36).slice(2);