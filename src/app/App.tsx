import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { database } from '../data/db/database';
import type { ManuscriptDocument, Project, Snapshot, StorySection } from '../domain/entities/types';
import { countCharacters, countWords } from '../domain/services/textMetrics';
import { exportProjectBackup, importProjectBackup } from '../domain/services/backup';
import { ManuscriptEditor } from '../editor/ManuscriptEditor';

const now = () => Date.now();
const id = () => crypto.randomUUID();

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [sections, setSections] = useState<StorySection[]>([]);
  const [activeSection, setActiveSection] = useState<StorySection | null>(null);
  const [document, setDocument] = useState<ManuscriptDocument | null>(null);
  const [draft, setDraft] = useState('');
  const [draftEditorState, setDraftEditorState] = useState('');
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [chapterTitle, setChapterTitle] = useState('');
  const [newProjectTitle, setNewProjectTitle] = useState('');
  const [ready, setReady] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [showFocusChapters, setShowFocusChapters] = useState(false);
  const [snapshotHistory, setSnapshotHistory] = useState<Snapshot[]>([]);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [message, setMessage] = useState('');
  const [libraryNotice, setLibraryNotice] = useState('');
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestDraft = useRef(draft);
  const latestEditorState = useRef(draftEditorState);
  const latestDocument = useRef(document);
  latestDraft.current = draft;
  latestEditorState.current = draftEditorState;
  latestDocument.current = document;

  const refreshProjects = useCallback(async () => {
    const items = await database.projects.orderBy('updatedAt').reverse().toArray();
    setProjects(items.filter((item) => !item.deletedAt));
  }, []);

  useEffect(() => {
    let active = true;
    void refreshProjects().finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, [refreshProjects]);

  useEffect(() => {
    window.document.documentElement.dataset.theme = theme;
    window.document.documentElement.style.colorScheme = theme;
  }, [theme]);

  // Track the visual viewport without entering native fullscreen. The editor remains
  // in normal document flow so mobile keyboards can resize and scroll the page.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      window.window.document.documentElement.style.setProperty('--visual-height', `${viewport.height}px`);
      window.document.documentElement.style.setProperty('--visual-offset-top', `${viewport.offsetTop}px`);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);

  async function downloadBackup(project: Project) {
    try {
      const source = await exportProjectBackup(project.id);
      const blob = new Blob([source], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a');
      const safeName = project.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 60) || 'novel';
      link.href = url;
      link.download = safeName + '-backup.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setLibraryNotice('「' + project.title + '」備份已產生。');
    } catch {
      setLibraryNotice('備份匯出失敗，請稍後再試。');
    }
  }

  async function downloadPlainText(project: Project) {
    try {
      const sections = (await database.sections.where('projectId').equals(project.id).sortBy('sortKey'))
        .filter((section) => !section.deletedAt);
      const documents = await database.documents.where('sectionId').anyOf(sections.map((section) => section.id)).toArray();
      const bySection = new Map(documents.map((item) => [item.sectionId, item.plainText]));
      const manuscript = sections.map((section) => `\n\n${section.title}\n\n${bySection.get(section.id) ?? ''}`).join('\n');
      const blob = new Blob([project.title + manuscript], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement('a');
      const safeName = project.title.replace(/[\\\\/:*?"<>|]/g, '-').slice(0, 60) || 'novel';
      link.href = url;
      link.download = safeName + '.txt';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setLibraryNotice('「' + project.title + '」TXT 稿件已匯出。');
    } catch {
      setLibraryNotice('TXT 匯出失敗，請稍後再試。');
    }
  }

  async function handleBackupImport(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      setLibraryNotice('備份檔超過 25 MB，請先確認檔案來源。');
      input.value = '';
      return;
    }
    try {
      const imported = await importProjectBackup(await file.text());
      await refreshProjects();
      setLibraryNotice('已匯入「' + imported.title + '」。');
    } catch (error) {
      setLibraryNotice(error instanceof Error ? error.message : '匯入失敗，請確認備份檔。');
    } finally {
      input.value = '';
    }
  }
  async function deleteProject(project: Project) {
    if (!window.confirm('確定要刪除作品「' + project.title + '」及其所有章節、正文與版本紀錄嗎？此操作無法在介面中復原。')) return;
    const timestamp = now();
    await database.transaction('rw', [database.projects, database.sections, database.documents, database.storyEntities, database.storyRelations, database.snapshots], async () => {
      await database.projects.update(project.id, { deletedAt: timestamp, updatedAt: timestamp });
      const projectSections = await database.sections.where('projectId').equals(project.id).toArray();
      const sectionIds = projectSections.map((item) => item.id);
      const docs = sectionIds.length ? await database.documents.where('sectionId').anyOf(sectionIds).toArray() : [];
      const documentIds = docs.map((item) => item.id);
      await database.sections.where('projectId').equals(project.id).modify({ deletedAt: timestamp, updatedAt: timestamp });
      if (sectionIds.length) await database.documents.where('sectionId').anyOf(sectionIds).modify({ deletedAt: timestamp, updatedAt: timestamp });
      await database.storyEntities.where('projectId').equals(project.id).modify({ deletedAt: timestamp, updatedAt: timestamp });
      await database.storyRelations.where('projectId').equals(project.id).modify({ deletedAt: timestamp, updatedAt: timestamp });
      if (documentIds.length) await database.snapshots.where('documentId').anyOf(documentIds).modify({ deletedAt: timestamp, updatedAt: timestamp });
    });
    if (activeProject?.id === project.id) {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      setActiveProject(null); setActiveSection(null); setDocument(null); latestDocument.current = null;
    }
    await refreshProjects();
    setLibraryNotice('已刪除作品「' + project.title + '」。');
  }

  async function deleteSection(section: StorySection) {
    if (!activeProject) return;
    if (sections.length <= 1) { setMessage('每部作品至少保留一個章節。'); return; }
    if (!window.confirm('確定要刪除章節「' + section.title + '」及其正文與版本紀錄嗎？')) return;
    if (activeSection?.id === section.id) await saveNow();
    const timestamp = now();
    const doc = await database.documents.where('sectionId').equals(section.id).first();
    await database.transaction('rw', [database.sections, database.documents, database.snapshots], async () => {
      await database.sections.update(section.id, { deletedAt: timestamp, updatedAt: timestamp });
      if (doc) {
        await database.documents.update(doc.id, { deletedAt: timestamp, updatedAt: timestamp });
        await database.snapshots.where('documentId').equals(doc.id).modify({ deletedAt: timestamp, updatedAt: timestamp });
      }
    });
    const remaining = sections.filter((item) => item.id !== section.id);
    setSections(remaining);
    if (activeSection?.id === section.id) {
      const next = remaining[0];
      const nextDoc = await database.documents.where('sectionId').equals(next.id).first();
      const manuscript: ManuscriptDocument = nextDoc ?? { id: id(), sectionId: next.id, revision: 0, editorState: '', plainText: '', wordCount: 0, createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 };
      if (!nextDoc) await database.documents.add(manuscript);
      latestDocument.current = manuscript; latestDraft.current = manuscript.plainText; latestEditorState.current = manuscript.editorState;
      setActiveSection(next); setDocument(manuscript); setDraft(manuscript.plainText); setDraftEditorState(manuscript.editorState);
      setSaveState('saved'); setEditorGeneration((value) => value + 1);
    }
    setMessage('已刪除章節「' + section.title + '」。');
  }

  async function createProject() {
    const title = newProjectTitle.trim();
    if (!title) return;
    const timestamp = now();
    const project: Project = {
      id: id(), title, author: '', synopsis: '', language: 'zh-Hant',
      status: 'draft', createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1,
    };
    const section: StorySection = {
      id: id(), projectId: project.id, parentId: null, kind: 'chapter',
      title: '第一章', sortKey: '000001', createdAt: timestamp,
      updatedAt: timestamp, schemaVersion: 1,
    };
    const manuscript: ManuscriptDocument = {
      id: id(), sectionId: section.id, revision: 0, editorState: '',
      plainText: '', wordCount: 0, createdAt: timestamp,
      updatedAt: timestamp, schemaVersion: 1,
    };
    await database.transaction('rw', database.projects, database.sections, database.documents, async () => {
      await database.projects.add(project);
      await database.sections.add(section);
      await database.documents.add(manuscript);
    });
    setNewProjectTitle('');
    await refreshProjects();
    await openProject(project);
  }

  async function openProject(project: Project) {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const items = await database.sections.where('projectId').equals(project.id).sortBy('sortKey');
    const liveSections = items.filter((item) => !item.deletedAt);
    let first = liveSections[0];
    if (!first) {
      const timestamp = now();
      first = { id: id(), projectId: project.id, parentId: null, kind: 'chapter', title: '第一章', sortKey: '000001', createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 };
      await database.sections.add(first);
    }
    const found = await database.documents.where('sectionId').equals(first.id).first();
    const manuscript: ManuscriptDocument = found ?? {
      id: id(), sectionId: first.id, revision: 0, editorState: '', plainText: '',
      wordCount: 0, createdAt: now(), updatedAt: now(), schemaVersion: 1,
    };
    if (!found) await database.documents.add(manuscript);
    setActiveProject(project);
    setSections(liveSections.length ? liveSections : [first]);
    setActiveSection(first);
    setDocument(manuscript);
    setDraft(manuscript.plainText);
    setDraftEditorState(manuscript.editorState);
    setSaveState('saved');
    setMessage('');
  }

  async function openSection(section: StorySection) {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    await saveNow();
    const found = await database.documents.where('sectionId').equals(section.id).first();
    const manuscript: ManuscriptDocument = found ?? {
      id: id(), sectionId: section.id, revision: 0, editorState: '', plainText: '',
      wordCount: 0, createdAt: now(), updatedAt: now(), schemaVersion: 1,
    };
    if (!found) await database.documents.add(manuscript);
    setActiveSection(section);
    setDocument(manuscript);
    setDraft(manuscript.plainText);
    setDraftEditorState(manuscript.editorState);
    setSaveState('saved');
  }

  const saveNow = useCallback(async () => {
    const current = latestDocument.current;
    if (!current) return;
    const text = latestDraft.current;
    setSaveState('saving');
    try {
      const timestamp = now();
      await database.documents.put({
        ...current, plainText: text, editorState: latestEditorState.current || text,
        wordCount: countWords(text), revision: current.revision + 1, updatedAt: timestamp,
      });
      latestDocument.current = { ...current, plainText: text, editorState: latestEditorState.current || text, wordCount: countWords(text), revision: current.revision + 1, updatedAt: timestamp };
      setDocument(latestDocument.current);
      if (activeProject) {
        await database.projects.update(activeProject.id, { updatedAt: timestamp });
        setActiveProject((previous) => previous ? { ...previous, updatedAt: timestamp } : previous);
      }
      setSaveState('saved');
    } catch {
      setSaveState('error');
    }
  }, [activeProject?.id]);

  useEffect(() => {
    const flushWhenHidden = () => { if (window.document.visibilityState === 'hidden') void saveNow(); };
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveNow();
      }
      if (event.key === 'Escape' && focusMode) setFocusMode(false);
    };
    window.document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('keydown', handleShortcut);
    return () => {
      window.document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('keydown', handleShortcut);
    };
  }, [saveNow, focusMode]);

  useEffect(() => {
    if (!document || !activeProject) return;
    setSaveState('saving');
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { void saveNow(); }, 700);
    return () => { if (saveTimer.current) clearTimeout(saveTimer.current); };
  }, [draft, document?.id, activeProject?.id, saveNow]);

  async function addChapter() {
    if (!activeProject) return;
    const title = chapterTitle.trim() || `第${sections.length + 1}章`;
    const timestamp = now();
    const section: StorySection = {
      id: id(), projectId: activeProject.id, parentId: null, kind: 'chapter',
      title, sortKey: String(sections.length + 1).padStart(6, '0'),
      createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1,
    };
    await database.sections.add(section);
    setSections((items) => [...items, section]);
    setChapterTitle('');
    await openSection(section);
  }

  async function makeSnapshot() {
    const current = latestDocument.current;
    if (!current) return;
    await saveNow();
    const text = latestDraft.current;
    const snapshot: Snapshot = {
      id: id(), documentId: current.id, revision: current.revision + 1,
      label: `手動保存 · ${new Date().toLocaleString()}`,
      editorState: latestEditorState.current || text, plainText: text, createdAt: now(), updatedAt: now(), schemaVersion: 1,
    };
    await database.snapshots.add(snapshot);
    setSnapshotHistory((items) => [snapshot, ...items].sort((left, right) => right.revision - left.revision));
    setMessage('已建立一份版本快照。');
    window.setTimeout(() => setMessage(''), 2600);
  }

  async function openSnapshotHistory() {
    const current = latestDocument.current;
    if (!current) return;
    await saveNow();
    const items = await database.snapshots.where('documentId').equals(current.id).toArray();
    setSnapshotHistory(items.sort((left, right) => right.revision - left.revision));
    setSnapshotOpen(true);
  }

  async function restoreSnapshot(snapshot: Snapshot) {
    const current = latestDocument.current;
    if (!current) return;
    if (!window.confirm('要以這份快照取代目前章節內容嗎？目前內容會先保留在自動儲存中。')) return;
    const timestamp = now();
    const restored = {
      ...current,
      plainText: snapshot.plainText,
      editorState: snapshot.editorState,
      wordCount: countWords(snapshot.plainText),
      revision: current.revision + 1,
      updatedAt: timestamp,
    };
    await database.documents.put(restored);
    latestDocument.current = restored;
    setDocument(restored);
    latestDraft.current = snapshot.plainText;
    setDraft(snapshot.plainText);
    setDraftEditorState(snapshot.editorState);
    setEditorGeneration((generation) => generation + 1);
    setSaveState('saved');
    setSnapshotOpen(false);
    setMessage('已從快照還原。');
  }

  const wordCount = useMemo(() => countWords(draft), [draft]);
  const characterCount = countCharacters(draft);

  if (activeProject && activeSection) {
    return (
      <main className={`writing-app${focusMode ? ' focus-mode' : ''}${showFocusChapters ? ' show-focus-chapters' : ''}`}>
        <header className="writing-header">
          <button className="quiet-button back-button" onClick={() => { void saveNow(); setActiveProject(null); setActiveSection(null); setDocument(null); void refreshProjects(); }}>← 作品列表</button>
          <div className="writing-heading"><strong>{activeProject.title}</strong><span>{activeSection.title}</span></div>
          <div className="writing-actions">
            <button className="quiet-button" onClick={() => void openSnapshotHistory()}>版本</button>
            <button className="quiet-button snapshot-button" onClick={() => setFocusMode((value) => !value)}>{focusMode ? '退出專注' : '專注寫作'}</button><button className="theme-toggle compact" onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}>{theme === "dark" ? "☀" : "☾"}</button>
          </div>
        </header>
        <div className="writing-layout">
          <aside className="chapter-rail" aria-label="章節列表">
            <div className="rail-heading"><span>章節</span><span>{sections.length}</span></div>
            <nav>{sections.map((section, index) => (
              <div className="chapter-row" key={section.id}><button className={section.id === activeSection.id ? 'chapter-link active' : 'chapter-link'} onClick={() => void openSection(section)}><small>{String(index + 1).padStart(2, '0')}</small><span>{section.title}</span></button><button className="delete-inline" aria-label="刪除章節" onClick={() => void deleteSection(section)}>×</button></div>
            ))}</nav>
            <form className="add-chapter" onSubmit={(event) => { event.preventDefault(); void addChapter(); }}>
              <input aria-label="新章節名稱" value={chapterTitle} onChange={(event) => setChapterTitle(event.target.value)} placeholder="新章節名稱" />
              <button type="submit" aria-label="新增章節">＋</button>
            </form>
          </aside>
          <section className="manuscript" aria-label="正文編輯區">
            <div className="manuscript-topline"><span>正在寫作</span><span className={`save-indicator ${saveState}`}>{saveState === 'saving' ? '儲存中…' : saveState === 'error' ? '儲存失敗，請重試' : '已儲存'}</span></div>
            <input className="chapter-title-input" aria-label="章節標題" value={activeSection.title} onChange={async (event) => {
              const title = event.target.value;
              setActiveSection((section) => section ? { ...section, title } : section);
              setSections((items) => items.map((section) => section.id === activeSection.id ? { ...section, title } : section));
              await database.sections.update(activeSection.id, { title, updatedAt: now() });
            }} />
            <ManuscriptEditor
              key={`${document?.id ?? activeSection.id}-${editorGeneration}`}
              value={draftEditorState || draft}
              onChange={(plainText, serializedState) => {
                setDraft(plainText);
                setDraftEditorState(serializedState);
              }}
              placeholder="從第一句開始。不必急著寫好，先讓故事往前走。"
            />
            <div className="manuscript-status"><span>{wordCount.toLocaleString()} 個詞 · {characterCount.toLocaleString()} 字元</span><span>{message || '內容會自動儲存在本機'}</span></div>
          </section>
        </div>
        {snapshotOpen && <div className="snapshot-overlay">
          <section className="snapshot-panel" role="dialog" aria-modal="true" aria-labelledby="snapshot-heading">
            <header className="snapshot-panel-header">
              <div><strong id="snapshot-heading">版本紀錄</strong><small>目前章節的手動快照</small></div>
              <button className="quiet-button" onClick={() => setSnapshotOpen(false)}>關閉</button>
            </header>
            {snapshotHistory.length === 0 ? <p className="snapshot-empty">還沒有手動快照。按「建立快照」保存目前版本。</p> :
              <ul className="snapshot-list">{snapshotHistory.map((snapshot) => <li key={snapshot.id}>
                <div><strong>{snapshot.label}</strong><small>版本 {snapshot.revision} · {countWords(snapshot.plainText).toLocaleString()} 詞</small></div>
                <button onClick={() => void restoreSnapshot(snapshot)}>還原</button>
              </li>)}</ul>}
          </section>
        </div>}
        {focusMode && <div className="focus-toolbar" role="toolbar" aria-label="專注寫作工具列">
          <button className="focus-tool" onClick={() => setShowFocusChapters((value) => !value)}>{showFocusChapters ? '收起章節' : '章節'}</button>
          <span className="focus-toolbar-title">{activeSection.title}</span>
          <span className={`focus-save ${saveState}`}>{saveState === 'saving' ? '儲存中' : saveState === 'error' ? '儲存失敗' : '已儲存'}</span>
          <button className="focus-tool" onClick={() => void saveNow()}>立即儲存</button>
          <button className="focus-tool primary" onClick={() => void makeSnapshot()}>建立快照</button>
          <button className="focus-tool" onClick={() => setFocusMode(false)}>完成</button>
        </div>}
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="app-header"><a className="wordmark" href={import.meta.env.BASE_URL} aria-label="雲朵手稿首頁">雲朵手稿</a><span className="header-note">故事，從這裡慢慢成形。</span><button className="theme-toggle" onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}>{theme === "dark" ? "☀ 日間" : "☾ 夜間"}</button></header>
      <section className="desk" aria-labelledby="desk-title">
        <div className="desk-intro"><p className="eyebrow">YOUR WRITING DESK</p><h1 id="desk-title">回到你的故事。</h1><p className="intro-copy">每個故事都有自己的節奏。選擇一部作品，繼續寫下去；或從一個新想法開始。</p></div>
        <form className="new-project" onSubmit={(event) => { event.preventDefault(); void createProject(); }}>
          <label htmlFor="project-title">開一個新的故事</label><div className="create-row"><input id="project-title" value={newProjectTitle} onChange={(event) => setNewProjectTitle(event.target.value)} placeholder="輸入作品名稱" maxLength={100} /><button type="submit" disabled={!newProjectTitle.trim()}>建立作品</button></div>
        </form>
        <section className="project-list" aria-labelledby="projects-title"><div className="section-heading"><h2 id="projects-title">你的作品</h2><div className="library-actions"><label className="import-backup">匯入備份<input type="file" accept="application/json,.json" onChange={(event) => void handleBackupImport(event)} /></label><span>{ready ? `${projects.length} 部` : '讀取中'}</span></div></div>{libraryNotice && <p className="library-notice" role="status">{libraryNotice}</p>}
          {!ready ? <p className="empty-state">正在整理你的書桌…</p> : projects.length === 0 ? <p className="empty-state">這裡還很安靜。建立第一部作品，讓故事有個起點。</p> :
            <ul>{projects.map((project) => <li key={project.id}><button className="project-open" onClick={() => void openProject(project)}><span>{project.title}</span><small>開啟作品 →</small></button><button className="export-backup" onClick={() => void downloadPlainText(project)}>匯出 TXT</button><button className="export-backup" onClick={() => void downloadBackup(project)}>備份 JSON</button><button className="delete-project" onClick={() => void deleteProject(project)}>刪除</button><time>{new Date(project.updatedAt).toLocaleDateString()}</time></li>)}</ul>}
        </section>
      </section>
      <footer className="app-footer">作品預設保存在這台裝置。你的故事，由你掌握。</footer>
    </main>
  );
}
