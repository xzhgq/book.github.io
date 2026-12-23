import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { database } from '../data/db/database';
import type { ManuscriptDocument, Project, Snapshot, StorySection } from '../domain/entities/types';
import { countCharacters, countWords } from '../domain/services/textMetrics';
import { exportProjectBackup, importProjectBackups } from '../domain/services/backup';
import { ManuscriptEditor } from '../editor/ManuscriptEditor';

type WritingStats = {
  daily: Record<string, number>;
  goal: number;
  goalConfigured: boolean;
  reminderEnabled: boolean;
  reminderTime: string;
  lastReminderDate: string;
};
const emptyWritingStats = (): WritingStats => ({ daily: {}, goal: 1000, goalConfigured: false, reminderEnabled: false, reminderTime: '20:00', lastReminderDate: '' });
const localDateKey = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const now = () => Date.now();
const id = () => crypto.randomUUID();

function createStoredZip(files: Array<{ name: string; content: string }>): Blob {
  const encoder = new TextEncoder();
  const crc32 = (bytes: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunks: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name), data = encoder.encode(file.content), crc = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true); lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true); lv.setUint16(26, name.length, true);
    local.set(name, 30); local.set(data, 30 + name.length); chunks.push(local);
    const entry = new Uint8Array(46 + name.length), cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true); cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true);
    entry.set(name, 46); central.push(entry); offset += local.length;
  }
  const centralSize = central.reduce((sum, item) => sum + item.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true); ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
  const archive = new Uint8Array(offset + centralSize + end.length);
  let position = 0;
  for (const part of [...chunks, ...central, end]) { archive.set(part, position); position += part.length; }
  return new Blob([archive.buffer as ArrayBuffer], { type: 'application/epub+zip' });
}

function htmlDocumentToText(source: string): string {
  const parsed = new DOMParser().parseFromString(source, 'text/html');
  parsed.querySelectorAll('script,style,head,nav,footer').forEach((node) => node.remove());
  const blockSelector = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,div';
  const blocks = Array.from(parsed.body.querySelectorAll(blockSelector))
    .filter((node) => !Array.from(node.children).some((child) => child.matches(blockSelector)));
  const extractBlock = (node: Element) => {
    const copy = node.cloneNode(true) as Element;
    copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n\n'));
    return (copy.textContent ?? '').replace(/[\\t\\u00A0\\u3000]+/g, ' ').trim();
  };
  const text = blocks.map(extractBlock).filter(Boolean).join('\n\n');
  if (text) return text;
  const body = parsed.body.cloneNode(true) as HTMLElement;
  body.querySelectorAll('br').forEach((br) => br.replaceWith('\n\n'));
  return body.textContent ?? '';
}


async function readZipTextEntries(file: File): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('EPUB 壓縮檔結構錯誤，無法讀取。');
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const entries = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error('EPUB 目錄資料損毀。');
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.slice(dataStart, dataStart + compressedSize);
    if (!name.endsWith('/')) {
      let content: Uint8Array;
      if (method === 0) content = compressed;
      else if (method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('此瀏覽器不支援 EPUB 解壓，請改用最新版 Chrome。');
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        content = new Uint8Array(await new Response(stream).arrayBuffer());
      } else throw new Error('EPUB 使用不支援的壓縮格式。');
      entries.set(name, decoder.decode(content));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}



async function epubToBook(file: File): Promise<{ title: string; chapters: Array<{ title: string; text: string }> }> {
  const entries = await readZipTextEntries(file);
  const container = entries.get('META-INF/container.xml');
  if (!container) throw new Error('EPUB 缺少 container.xml，檔案不是有效 EPUB。');
  const containerDoc = new DOMParser().parseFromString(container, 'application/xml');
  const opfPath = containerDoc.getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB 找不到書籍目錄。');
  const opf = entries.get(opfPath);
  if (!opf) throw new Error('EPUB 書籍目錄檔遺失。');
  const opfDoc = new DOMParser().parseFromString(opf, 'application/xml');
  if (opfDoc.getElementsByTagName('parsererror').length) throw new Error('EPUB 書籍目錄格式無法解析。');
  const title = opfDoc.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim() || file.name.replace(/\.epub$/i, '');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const manifestItems = Array.from(opfDoc.getElementsByTagNameNS('*', 'item'));
  const manifest = new Map(manifestItems.map((item) => [item.getAttribute('id') ?? '', item]));
  const resolveEntryPath = (href: string) => {
    const cleanHref = href.split(/[?#]/, 1)[0].replace(/\\/g, '/');
    const parts = (base + cleanHref).split('/').reduce<string[]>((result, segment) => {
      let decoded = segment;
      try { decoded = decodeURIComponent(segment); } catch { /* keep the original path segment */ }
      if (decoded === '..') result.pop();
      else if (decoded !== '.' && decoded) result.push(decoded);
      return result;
    }, []);
    return parts.join('/');
  };
  const orderedItems: Element[] = [];
  for (const itemref of Array.from(opfDoc.getElementsByTagNameNS('*', 'itemref'))) {
    const item = manifest.get(itemref.getAttribute('idref') ?? '');
    if (item) orderedItems.push(item);
  }
  // Some EPUB creators produce an incomplete spine. Fall back to manifest XHTML files.
  for (const item of manifestItems) {
    const mediaType = item.getAttribute('media-type') ?? '';
    const properties = item.getAttribute('properties') ?? '';
    if ((mediaType === 'application/xhtml+xml' || mediaType === 'text/html') &&
        !properties.split(/\s+/).includes('nav') && !orderedItems.includes(item)) {
      orderedItems.push(item);
    }
  }
  const chapters: Array<{ title: string; text: string }> = [];
  const seenPaths = new Set<string>();
  for (const item of orderedItems) {
    const href = item.getAttribute('href') ?? '';
    if (!href) continue;
    const path = resolveEntryPath(href);
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    const html = entries.get(path);
    if (!html) continue;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const chapterTitle = (doc.querySelector('h1,h2,h3,h4,title')?.textContent || '章節 ' + (chapters.length + 1)).trim();
    const text = htmlDocumentToText(html);
    if (text.trim()) chapters.push({ title: chapterTitle, text: normalizeImportedManuscript(text) });
  }
  if (!chapters.length) {
    const contentFiles = Array.from(entries.entries()).filter(([path, content]) =>
      /\.(xhtml|html|htm)$/i.test(path) && /<body[\s>]/i.test(content)
    );
    for (const [, html] of contentFiles) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const text = htmlDocumentToText(html);
      if (text.trim()) {
        const chapterTitle = (doc.querySelector('h1,h2,h3,h4,title')?.textContent || '章節 ' + (chapters.length + 1)).trim();
        chapters.push({ title: chapterTitle, text: normalizeImportedManuscript(text) });
      }
    }
  }
  if (!chapters.length) throw new Error('EPUB 目錄已讀取，但找不到可擷取的 XHTML/HTML 正文；可能是此 EPUB 的章節格式較特殊。');
  return { title, chapters };
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob), link = window.document.createElement('a');
  link.href = url; link.download = filename; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}


// 匿名流量統計：每天每種事件每台裝置只報一次（sessionStorage 去重），
// 後端只記計數與當日雜湊，不記是誰、不記作品內容（站長 2026-12-23 定案）。
function reportStat(event: 'visit' | 'open' | 'write') {
  try {
    // 站長自己的裝置不列入計算（站長 2026-12-23 定案）：
    // 成功輸入站長密碼的裝置會被標記，之後不再回報統計。
    if (window.localStorage.getItem('cloud-manuscript-owner') === '1') return;
    const key = 'cloud-manuscript-stat-' + event + '-' + localDateKey();
    if (window.sessionStorage.getItem(key)) return;
    window.sessionStorage.setItem(key, '1');
    void fetch('/api/stats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // 統計失敗不影響寫作
  }
}

interface FeedbackItem { id: number; category: string; nickname: string; contact: string; message: string; created_at: string }

function FeedbackPanel() {
  const [category, setCategory] = useState('使用問題');
  const [nickname, setNickname] = useState('');
  const [contact, setContact] = useState('');
  const [message, setMessage] = useState('');
  const [website, setWebsite] = useState('');
  const [status, setStatus] = useState<'idle' | 'sending' | 'done' | 'error'>('idle');
  const [errorText, setErrorText] = useState('');
  const [showAdmin, setShowAdmin] = useState(false);
  const [adminPassword, setAdminPassword] = useState('');
  const [items, setItems] = useState<FeedbackItem[] | null>(null);
  const [adminError, setAdminError] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [adminTab, setAdminTab] = useState<'stats' | 'messages'>('stats');
  const [confirmResetStats, setConfirmResetStats] = useState(false);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('cloud-manuscript-admin-password');
      if (saved) setAdminPassword(saved);
    } catch { /* 忽略 */ }
  }, []);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function submit() {
    if (status === 'sending') return;
    setStatus('sending'); setErrorText('');
    try {
      const response = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category, nickname, contact, message, website }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || '送出失敗，請稍後再試。');
      setStatus('done'); setMessage('');
    } catch (error) {
      setStatus('error');
      setErrorText(error instanceof Error ? error.message : '送出失敗，請稍後再試。');
    }
  }

  async function loadItems(passwordOverride?: string) {
    const password = passwordOverride ?? adminPassword;
    setAdminError('');
    try {
      const response = await fetch('/api/feedback', { headers: { 'x-admin-password': password } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || '讀取失敗。');
      try {
        window.localStorage.setItem('cloud-manuscript-owner', '1');
        window.localStorage.setItem('cloud-manuscript-admin-password', password);
      } catch { /* 忽略 */ }
      setItems(data.items || []);
      setSelected([]); setConfirmDelete(false);
      const statsResponse = await fetch('/api/stats', { headers: { 'x-admin-password': password } });
      if (statsResponse.ok) setStats(await statsResponse.json().catch(() => null));
    } catch (error) {
      setAdminError(error instanceof Error ? error.message : '讀取失敗。');
    }
  }

  async function removeItems(ids: number[]) {
    if (!ids.length) return;
    await fetch('/api/feedback?ids=' + ids.join(','), { method: 'DELETE', headers: { 'x-admin-password': adminPassword } });
    setItems((current) => (current ? current.filter((item) => !ids.includes(item.id)) : current));
    setSelected((current) => current.filter((id) => !ids.includes(id)));
    setConfirmDelete(false);
  }

  function toggleSelected(id: number) {
    setConfirmDelete(false);
    setSelected((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  }

  return (
    <section className="about-section feedback-panel">
      <h3>💬 聯絡我們</h3>
      <p>遇到問題、有功能建議，或想聊聊寫作，都可以在這裡留言，不用註冊。送出後站長會看到；想收到回覆的話，留下聯絡方式即可。</p>
      <label>類別
        <select value={category} onChange={(event) => setCategory(event.target.value)}>
          <option>使用問題</option><option>功能建議</option><option>錯誤回報</option><option>其他</option>
        </select>
      </label>
      <label>暱稱（可留空）
        <input value={nickname} maxLength={30} onChange={(event) => setNickname(event.target.value)} placeholder="怎麼稱呼你" />
      </label>
      <label>聯絡方式（可留空，想收到回覆再填）
        <input value={contact} maxLength={100} onChange={(event) => setContact(event.target.value)} placeholder="Email 或其他聯絡方式" />
      </label>
      <label>反饋內容
        <textarea value={message} maxLength={2000} rows={6} onChange={(event) => setMessage(event.target.value)} placeholder="請描述你遇到的問題或建議（至少 5 個字）" />
      </label>
      <input className="feedback-honeypot" value={website} onChange={(event) => setWebsite(event.target.value)} tabIndex={-1} autoComplete="off" aria-hidden="true" />
      {status === 'done' && <p className="feedback-success">已送出，謝謝你的反饋！</p>}
      {status === 'error' && <p className="feedback-error">{errorText}</p>}
      <button type="button" className="feedback-submit" disabled={status === 'sending' || message.trim().length < 5} onClick={() => void submit()}>
        {status === 'sending' ? '送出中…' : '送出反饋'}
      </button>
      <p><small>請勿在反饋中填寫密碼或私人作品內容。也可以到 IRC 聊天室即時交流：<a href="https://web.libera.chat/##zhtwq" target="_blank" rel="noreferrer">Libera Chat ##zhtwq</a></small></p>
      <button type="button" className="feedback-admin-toggle" onClick={() => { window.location.hash = 'admin'; }}>站長查看</button>
      <button type="button" className="feedback-admin-toggle" hidden onClick={() => {
        setShowAdmin(true);
        try {
          const saved = window.localStorage.getItem('cloud-manuscript-admin-password');
          if (saved && !items && !stats) { setAdminPassword(saved); void loadItems(saved); }
        } catch { /* 忽略 */ }
      }}>站長查看</button>
      {showAdmin && (
        <div className="feedback-admin-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowAdmin(false); }}>
          <section className="feedback-admin-dialog" role="dialog" aria-modal="true" aria-label="站長查看留言">
            <header className="feedback-admin-header">
              <h3>站長查看</h3>
              <button type="button" className="quiet-button" aria-label="關閉站長查看" onClick={() => setShowAdmin(false)}>×</button>
            </header>
            <div className="feedback-admin">
              <label>管理員密碼
                <input type="password" value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} autoComplete="current-password" />
              </label>
              <button type="button" className="feedback-submit" disabled={!adminPassword} onClick={() => void loadItems()}>進入站長查看</button>
              {(stats || items) && <button type="button" className="feedback-admin-toggle" onClick={() => {
                try { window.localStorage.removeItem('cloud-manuscript-admin-password'); } catch { /* 忽略 */ }
                setAdminPassword(''); setItems(null); setStats(null); setAdminError('');
              }}>站長登出</button>}
              {adminError && <p className="feedback-error">{adminError}</p>}
              {(stats || items) && (
                <div className="feedback-admin-tabs" role="tablist" aria-label="站長查看分類">
                  <button type="button" role="tab" aria-selected={adminTab === 'stats'} className={adminTab === 'stats' ? 'active' : ''} onClick={() => setAdminTab('stats')}>📊 流量統計</button>
                  <button type="button" role="tab" aria-selected={adminTab === 'messages'} className={adminTab === 'messages' ? 'active' : ''} onClick={() => setAdminTab('messages')}>💬 留言{items ? `（${items.length}）` : ''}</button>
                </div>
              )}
              {adminTab === 'stats' && stats && (
                <div className="feedback-stats">
                  <h4>流量統計（匿名計數）</h4>
                  <table>
                    <thead><tr><th></th><th>訪客</th><th>打開網站</th><th>打開作品</th><th>有打字</th></tr></thead>
                    <tbody>
                      <tr><th>今日</th><td>{stats.today.visitors}</td><td>{stats.today.visits}</td><td>{stats.today.opens}</td><td>{stats.today.writes}</td></tr>
                      <tr><th>近 7 天</th><td>{stats.last7.visitors}</td><td>{stats.last7.visits}</td><td>{stats.last7.opens}</td><td>{stats.last7.writes}</td></tr>
                      <tr><th>近 30 天</th><td>{stats.last30.visitors}</td><td>{stats.last30.visits}</td><td>{stats.last30.opens}</td><td>{stats.last30.writes}</td></tr>
                    </tbody>
                  </table>
                  <small>只記人數，不記是誰、不記作品內容；訪客以當日雜湊去重，無法跨日追蹤。</small>
                  <button type="button" className="feedback-batch-delete" onClick={() => {
                    if (!confirmResetStats) { setConfirmResetStats(true); return; }
                    void fetch('/api/stats', { method: 'DELETE', headers: { 'x-admin-password': adminPassword } })
                      .then(() => { setConfirmResetStats(false); return loadItems(); });
                  }}>{confirmResetStats ? '確認清空全部統計？' : '清空歸零'}</button>
                </div>
              )}
              {adminTab === 'messages' && items && (items.length === 0 ? <p>目前沒有留言。</p> : (
                <>
                  <div className="feedback-batch-bar">
                    <label className="feedback-check-all">
                      <input type="checkbox" checked={selected.length === items.length} onChange={(event) => { setConfirmDelete(false); setSelected(event.target.checked ? items.map((item) => item.id) : []); }} />
                      全選
                    </label>
                    <span>已勾選 {selected.length} 則</span>
                    <button type="button" className="feedback-batch-delete" disabled={!selected.length} onClick={() => { if (confirmDelete) void removeItems(selected); else setConfirmDelete(true); }}>
                      {confirmDelete ? `確認刪除 ${selected.length} 則？` : '刪除已勾選'}
                    </button>
                  </div>
                  <ul className="feedback-list">
                    {items.map((item) => (
                      <li key={item.id}>
                        <div className="feedback-item-head">
                          <input type="checkbox" aria-label="勾選這則留言" checked={selected.includes(item.id)} onChange={() => toggleSelected(item.id)} />
                          <strong>{item.category}</strong>
                          <span>{item.nickname || '匿名'}{item.contact ? ' · ' + item.contact : ''}</span>
                          <time>{new Date(item.created_at).toLocaleString('zh-TW')}</time>
                          <button type="button" onClick={() => void removeItems([item.id])}>刪除</button>
                        </div>
                        <p>{item.message}</p>
                      </li>
                    ))}
                  </ul>
                </>
              ))}
            </div>
          </section>
        </div>
      )}
    </section>
  );
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const [activeTab, setActiveTab] = useState<'about' | 'updates' | 'feedback'>('about');
  return (
    <div className="about-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="about-dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <header className="about-header">
          <div className="about-brand">
            <span className="about-eyebrow">CLOUD MANUSCRIPT · BOOK CLUB</span>
            <h2 id="about-title">✦ 雲朵手稿</h2>
            <p>為長篇故事而生，讓寫作回到簡單。<br />不用註冊、不用安裝，打開網頁，就能開始寫下你的故事。</p>
          </div>
          <button className="quiet-button about-close" aria-label="關閉關於我" onClick={onClose}>×</button>
        </header>
        <nav className="about-tabs" aria-label="關於資訊">
          <button type="button" className={activeTab === 'about' ? 'active' : ''} aria-current={activeTab === 'about' ? 'page' : undefined} onClick={() => setActiveTab('about')}>關於</button>
          <button type="button" className={activeTab === 'updates' ? 'active' : ''} aria-current={activeTab === 'updates' ? 'page' : undefined} onClick={() => setActiveTab('updates')}>更新日誌</button>
          <button type="button" className={activeTab === 'feedback' ? 'active' : ''} aria-current={activeTab === 'feedback' ? 'page' : undefined} onClick={() => setActiveTab('feedback')}>聯絡我們</button>
          <a className="about-feedback-link" href="https://github.com/xzhgq/book.github.io" target="_blank" rel="noreferrer">我們開源碼</a>
        </nav>
        {activeTab === 'about' ? <div className="about-body">
          <section className="about-section">
            <h3>🌌 關於雲朵手稿</h3>
            <p>雲朵手稿是一款專為小說作者打造的輕量化網頁寫作工具。</p>
            <p>我們相信，寫故事不應該被複雜的操作打斷。創作本身已經需要足夠的時間與心力，因此寫作工具應該簡單、直覺，打開就能使用，而不是要求作者先註冊帳號、研究繁瑣的功能，或花時間適應複雜的操作流程。</p>
            <p>選擇作品、打開章節，便能開始寫下自己的故事。</p>
            <p>從作品管理、章節編排，到文字編輯、詞彙整理、大綱規劃與版本保存，雲朵手稿希望將長篇小說創作所需要的工具整合在一起，讓作者能夠更有條理地整理故事，也能把更多注意力留給創作本身。</p>
            <p><strong>你的作品，由你掌握；你的故事，值得被好好保存。</strong></p>
          </section>
          <section className="about-section">
            <h3>✨ 目前版本功能</h3>
            <h4>📚 一、作品與章節管理</h4>
            <p>為長篇小說與多部作品提供清楚的管理方式。</p>
            <ul>
              <li>建立及管理多部小說作品。</li><li>新增、編輯、切換與刪除作品。</li><li>新增及管理小說章節。</li><li>透過左側作品選單快速切換作品。</li><li>方便整理不同作品的創作內容。</li><li>顯示章節字數，掌握每個章節的寫作進度。</li>
            </ul>
            <h4>✍️ 二、寫作與文字編輯</h4>
            <p>提供日常小說創作所需的基本文字工具。</p>
            <ul>
              <li>自動儲存，並顯示目前儲存狀態。</li><li>支援粗體、斜體、底線及刪除線。</li><li>首行縮排，讓小說段落更整齊。</li><li>一鍵排版，整理文字格式。</li><li>清理多餘空白行。</li><li>簡體中文轉繁體中文、繁體中文轉簡體中文。</li><li>自訂字型與字級，調整閱讀及寫作體驗。</li><li>閱讀模式，方便檢視正文內容。</li><li>保留適合長時間寫作的編輯空間。</li>
            </ul>
            <h4>🧭 三、創作輔助工具</h4>
            <p><strong>作品大綱</strong></p>
            <ul><li>記錄故事主線、重要事件與發展方向。</li><li>整理故事架構，方便規劃後續情節。</li><li>寫作時可隨時查看故事方向。</li></ul>
            <p><strong>詞彙庫</strong></p>
            <ul><li>整理角色名稱、地名、專有名詞及自訂用語。</li><li>記錄小說中的特殊設定與詞彙。</li><li>減少長篇創作中名稱或設定前後不一致的情況。</li></ul>
            <p><strong>每日目標</strong></p>
            <ul><li>自訂每日寫作字數目標。</li><li>查看目前寫作進度。</li><li>透過每日累積，逐步完成長篇作品。</li></ul>
            <p><strong>版本紀錄</strong></p>
            <ul><li>為章節建立版本快照。</li><li>保存不同階段的文字內容。</li><li>需要時可以查看或還原先前版本，降低誤改內容的風險。</li></ul>
            <p><strong>專注模式</strong></p>
            <ul><li>收起不必要的介面。</li><li>保留精簡的寫作工具。</li><li>減少畫面干擾，讓注意力回到正文。</li></ul>
            <h4>💾 四、備份與匯出</h4>
            <p>作品是作者長時間累積的心血，因此備份與資料保存同樣重要。</p>
            <ul>
              <li>匯出全部作品的 JSON 完整備份。</li><li>匯入 JSON 備份。</li><li>還原備份時建立新的作品，不直接覆蓋原有作品。</li><li>匯入 TXT 到目前章節，或匯入 EPUB 建立完整作品。</li><li>匯出整本作品 TXT。</li><li>匯出整本作品 EPUB。</li><li>匯出整本作品 Word。</li>
            </ul>
            <p><strong>備份建議：</strong>建議定期匯出 JSON 完整備份，尤其是在完成重要章節、進行大量修改，或更換裝置之前，為自己的作品多留一份保障。</p>
            <h4>🌙 五、主題與跨裝置介面</h4>
            <ul>
              <li>日間與夜間主題。</li><li>支援手機、平板及 Windows 電腦瀏覽器。</li><li>支援 iOS 系統瀏覽器使用。</li><li>依照螢幕尺寸調整介面與寫作空間。</li><li>手機鍵盤彈出時，盡可能維持編輯區的可用空間。</li><li>針對不同螢幕尺寸調整操作方式，讓寫作更加方便。</li>
            </ul>
          </section>
          <section className="about-section">
            <h3>🚀 如何開始使用</h3>
            <ol><li>開啟官方網站：<a href="https://errorh.pages.dev/" target="_blank" rel="noreferrer">https://errorh.pages.dev/</a></li><li>在首頁選擇作品類型，輸入作品名稱，按「建立作品」。</li><li>進入作品後即可在第一章開始寫作，也可以新增章節。</li><li>之後回來時，在首頁「最近作品」點作品，或點頂部「作品」選單，就能繼續寫。</li><li>可依照需要使用大綱、詞彙庫、每日目標及其他寫作工具。</li></ol>
            <p>不需要一次學會所有功能，也不必為了開始寫作做太多準備。<strong>從第一句開始就好。</strong></p>
          </section>
          <section className="about-section">
            <h3>🔐 六、作品資料與隱私</h3>
            <p><strong>你的作品，應該由你自己掌握。</strong></p>
            <p>雲朵手稿採用本機優先的資料保存方式。</p>
            <p>作品、章節、正文、大綱及詞彙等資料，預設保存在目前使用的瀏覽器本機資料庫（IndexedDB）中，不會因為單純切換作品而自動上傳到雲端。</p>
            <p>目前不提供跨裝置自動同步。不同手機、電腦或瀏覽器之間的資料不會自動互通，如需轉移作品，請使用 JSON 備份及匯入功能。</p>
            <p><strong>重要提醒：</strong></p>
            <ul><li>清除瀏覽器網站資料，可能導致作品及相關設定遺失。</li><li>更換手機、電腦或瀏覽器之前，請先匯出 JSON 備份。</li><li>不要在沒有備份的情況下移除網站儲存空間。</li><li>建議定期保存備份，避免意外造成無法挽回的損失。</li></ul>
            <p>雲朵手稿希望讓作者安心創作，也希望每一份用心寫下的內容都能得到妥善保存。</p>
          </section>
          <section className="about-section">
            <h3>📜 七、使用條款與隱私說明</h3>
            <p><strong>免費使用與帳號：</strong>雲朵手稿目前提供免費網頁寫作功能，不要求註冊帳號。使用者應自行保管作品備份，並確保上傳或匯入的內容具有合法使用權。</p>
            <p><strong>資料保存：</strong>作品、章節及相關設定預設儲存在目前裝置的瀏覽器本機資料庫。雲朵手稿不會因你單純編輯作品而自動將正文傳送至開發者的伺服器；清除瀏覽器資料、重設裝置或更換瀏覽器可能造成資料遺失，請定期匯出備份。只有在你主動使用 AI 助手並按下送出時，輸入內容才會送往外部 AI 服務處理。</p>
            <p><strong>使用者責任：</strong>請勿利用本服務從事違法活動、侵害他人著作權或干擾網站正常運作。請在備份作品前確認內容及資料的安全性。</p>
            <p><strong>服務現況與變更：</strong>本服務持續更新，功能、相容性或可用性可能調整；在法律允許範圍內，開發者不保證服務永不中斷。重要作品請保留自行匯出的備份。</p>
            <p><strong>聯絡方式：</strong>如有隱私、資料或使用問題，請用上方「聯絡我們」分頁留言，送出後站長會看到。請勿提交私人作品內容、密碼或其他敏感資料。</p>
            <p><small>本說明反映目前網站的資料處理方式；若未來新增帳號、分析或伺服器同步功能，應同步更新本頁內容。</small></p>
          </section>
          <section className="about-section">
            <h3>🗺️ 八、聯絡與交流</h3>
            <p>如果你在使用過程中遇到問題、有功能建議，或希望雲朵手稿增加更實用的寫作工具，請用上方「聯絡我們」分頁留言，不用註冊，送出後站長會看到。想即時聊天交流，也可以來 IRC 聊天室，取一個暱稱就能進入，不用註冊帳號；站長不一定隨時在線上。</p>
            <p><strong>IRC 聊天室（Libera Chat ##zhtwq）：</strong><br/><a href="https://web.libera.chat/##zhtwq" target="_blank" rel="noreferrer">https://web.libera.chat/##zhtwq</a></p>
            <p><strong>專案 README：</strong><br/><a href="https://github.com/xzhgq/book.github.io" target="_blank" rel="noreferrer">https://github.com/xzhgq/book.github.io</a></p>
            <p><strong>官方網站：</strong><br/><a href="https://errorh.pages.dev/" target="_blank" rel="noreferrer">https://errorh.pages.dev/</a></p>
            <p>你的回饋，會成為雲朵手稿持續改善的重要參考。</p>
          </section>
          <section className="about-section">
            <h3>❤️ 致每一位創作者</h3>
            <p>謝謝每一個仍然願意寫長篇故事的人。</p>
            <p>有時候靈感會停下來，有時候故事會走得很慢，也許一個章節要修改很多次，才能找到真正想表達的樣子。</p>
            <p>但只要你還願意寫，故事就還有繼續的可能。</p>
            <p>雲朵手稿不追求複雜，也不希望讓工具成為創作的負擔。我們希望它是一個安靜、簡單、可靠的寫作空間，陪伴你整理設定、編排章節、保存文字，一步一步完成自己的作品。</p>
            <p>願每一個開始的故事，都有機會走到最後一章。</p>
            <p><strong>✦ Cloud Manuscript — 讓每個故事，都有自己的天空。</strong></p>
          </section>

        </div> : activeTab === 'updates' ? <div className="about-body">
          <section className="about-section about-update">
            <div className="about-update-heading"><h3>🛠️ 更新版本</h3><span>v2.1.9</span></div>
            <p className="about-update-date">2026 年 12 月 23 日｜v2.1.9</p>
            <ul>
              <li><strong>中文字數修正：</strong>字數改為中日韓文字逐字計算，英文與數字以詞計算，標點與空白不計，寫中文時字數不再只顯示 1。</li>
              <li><strong>確認對話框修復：</strong>清空文字、刪除作品與章節、永久刪除、匯入、還原備份、快照還原與改名，全部改用站內對話框，不再依賴可能被瀏覽器擋下的原生確認框；危險操作預設停在「取消」，降低誤觸。</li>
              <li><strong>工具列：</strong>維持單排左右滑動，右緣加上漸層提示，暗示後面還有更多工具，不佔寫作空間。</li>
              <li><strong>AI 助手隱私提醒：</strong>使用 AI 助手前明確提醒，送出後文字會離開這台裝置、送往外部 AI 服務；關於頁隱私說明同步補充。</li>
              <li><strong>每日目標修正：</strong>近七日統計改為過去七日（含今天），不再出現未來日期；每日提醒勾選框版面修正，不再跑版。</li>
              <li><strong>首頁最近作品：</strong>首頁直接顯示最近 5 部作品與更新日期，點一下就能繼續寫，不必先打開作品選單。</li>
              <li><strong>作品搜尋整理：</strong>搜尋框只保留一個清除按鈕；找不到作品時顯示「找不到符合的作品」。</li>
              <li><strong>刪除按鈕整理：</strong>作品清單的刪除按鈕改為與改名相同大小的紅色外框按鈕，作品名稱斷行更自然，減少誤觸。</li>
              <li><strong>文字對比改善：</strong>輸入提示字與停用中按鈕加深，日間與夜間模式都更容易閱讀。</li>
              <li><strong>關於頁整理：</strong>移除重複列出的匯出 EPUB 說明，「如何開始」改為與首頁實際建立流程一致。</li>
              <li><strong>閱讀模式沉浸化：</strong>開啟閱讀模式時隱藏頂欄、章節列與工具列，右下角保留明顯的「退出閱讀」按鈕。</li>
              <li><strong>首次備份提醒：</strong>第一次建立作品時提醒一次，作品只保存在這台裝置，換裝置或清除瀏覽器資料前請先備份 JSON，之後不再重複跳出。</li>
              <li><strong>版本快照入口：</strong>版本紀錄標題列與空狀態都加上明顯的「建立快照」按鈕。</li>
              <li><strong>分享說明調整：</strong>移除關於頁容易誤解的分享字句，維持免註冊、本機保存的定位，不新增分享功能。</li>
              <li><strong>專案連結修正：</strong>關於頁與 README 的專案連結改為正確的專案位置。</li>
              <li><strong>聯絡方式白話化：</strong>聯絡說明改為 IRC 聊天室介紹，取暱稱即可進入留言、不用註冊，連結不變。</li>
              <li><strong>網站內建聯絡表單：</strong>關於頁新增「聯絡我們」分頁，不用註冊即可留言，送出後站長會看到；IRC 改為即時交流用途。</li>
            </ul>
          </section>
          <section className="about-section about-update">
            <div className="about-update-heading"><h3>🛠️ 更新版本</h3><span>v2.1.8</span></div>
            <p className="about-update-date">2026 年 12 月 10 日｜v2.1.8</p>
            <ul>
              <li><strong>專注模式工具列：</strong>捲動正文或輸入文字時自動收起上方與下方工具列，停止操作後約 2.2 秒重新顯示，減少介面遮擋。</li>
              <li><strong>Android 與手機相容：</strong>手機及觸控裝置改用頁面內專注模式，不強制呼叫原生全螢幕，降低部分瀏覽器全黑、鍵盤無法輸入的問題；瀏覽器上下控制列仍由瀏覽器自行管理。</li>
              <li><strong>桌面全螢幕與安全退出：</strong>桌面瀏覽器支援時才嘗試原生全螢幕；請求失敗會退回頁面專注模式，並可透過「完成」退出。</li>
              <li><strong>回到頂端修復：</strong>恢復右側懸浮按鈕，支援一般頁面及全螢幕捲動容器，點擊可返回正文頂端；輸入時暫時隱藏。</li>
              <li><strong>專注模式架構重建：</strong>移除舊版工具列自動隱藏計時器與全頁捲動事件監聽，改用一般網頁排版，降低不同瀏覽器因事件與畫面狀態互相干擾而出現黑屏或無法輸入的風險。</li>
              <li><strong>工具列與手機版面重設：</strong>工具列改為頁面頂部的黏性導覽列，不再使用固定底部工具列或原生全螢幕 API；依螢幕寬度調整按鈕配置，並保留章節切換、儲存、快照及退出功能。</li>
              <li><strong>既有寫作操作整合：</strong>保留立即儲存、建立快照、章節選單及先前的專注模式工具列自動隱藏調整。</li>
            </ul>
          </section>
          <section className="about-section about-update">
            <div className="about-update-heading"><h3>🛠️ 更新版本</h3><span>v2.1.7</span></div>
            <p className="about-update-date">2026 年 12 月 7 日｜v2.1.7</p>
            <ul>
              <li><strong>寫作數據中心：</strong>整合每日字數目標與寫作統計，顯示今日新增字數、目標完成率及剩餘字數。</li>
              <li><strong>每日目標與提醒：</strong>可自訂每日目標、啟用或關閉提醒及設定提醒時間；網站開啟時依設定時間顯示提醒。</li>
              <li><strong>每日自動歸零：</strong>依裝置當地日期於 00:00 切換新的一天，保留過往每日紀錄。</li>
              <li><strong>週與月統計：</strong>新增本週、本月新增字數、連續寫作天數及近七日寫作圖表。</li>
              <li><strong>匿名本機保存：</strong>統計資料保存在目前作品的瀏覽器本機，不需要註冊登入，也不增加伺服器請求。</li>
              <li><strong>搜尋作品：</strong>在「我的作品」面板新增即時搜尋，可依作品名稱的完整或部分文字快速篩選，不區分英文字母大小寫。</li>
              <li><strong>搜尋操作：</strong>提供一鍵清除搜尋，快速回到完整作品清單；沒有符合項目時顯示清楚提示。</li>
              <li><strong>跨裝置支援：</strong>手機、平板及電腦版共用搜尋功能，不影響原有的繼續寫作、改名及刪除操作。</li>
              <li><strong>搜尋載入修正：</strong>調整搜尋狀態與篩選計算的初始化順序，修正頁面載入時的 JavaScript 錯誤，恢復首頁及作品編輯器正常載入。</li>
            </ul>
          </section>
          <section className="about-section about-update">
            <div className="about-update-heading"><h3>🛠️ 更新版本</h3><span>v2.1.4</span></div>
            <p className="about-update-date">2026 年 12 月 5 日｜v2.1.4</p>
            <ul>
              <li><strong>作品管理：</strong>修正作品書名修改功能，可從「我的作品」選單直接重新命名，更新後會立即同步顯示並自動儲存。</li>
              <li><strong>主題配色：</strong>日間主題調整為柔和奶黃色；夜間主題改為較明亮的暖灰綠色，降低背景過暗造成的閱讀負擔。</li>
              <li><strong>電腦版章節選單：</strong>左側章節欄預設收起，點擊寫作頁的「章節」按鈕即可從左側展開；可按關閉或點擊遮罩收起，讓正文保有更寬敞的編輯空間，手機版維持原有章節列操作。</li>
              <li><strong>跨裝置視窗定位：</strong>修正從電腦版切回手機版後，工具與設定小視窗可能向下偏移的問題；同步更新可視畫面尺寸與位置，讓視窗重新對齊目前螢幕。</li>
              <li><strong>稿子回收桶：</strong>在「匯出本書 Word」下方新增回收桶入口，可查看已刪除的作品及章節，支援還原與永久刪除，避免誤刪稿件無法找回。</li>
              <li><strong>跨裝置介面整理：</strong>統一手機、電腦與 iOS Safari 的操作層次；改善窄螢幕頂部導覽、工具列瀏覽、桌面編輯寬度，以及 iOS 安全區、鍵盤與彈窗的使用體驗。</li>
              <li><strong>AI 助手：</strong>以 AI 助手取代原有排版工具，支援自訂 API 網址與模型、系統提示、輸入內容及結果框架；提供 1,200 至 5,000 tokens 輸出上限，預設連接 Vexa 免 API Key 免費 AI 服務，API Key 改為選填。</li>
            </ul>
          </section>
          <section className="about-section about-update">
            <div className="about-update-heading"><h3>🛠️ 更新版本</h3><span>v2.1.3</span></div>
            <p className="about-update-date">2026 年 12 月 5 日｜v2.1.3</p>
            <ul><li><strong>功能調整：</strong>移除 Google OAuth 授權與 Google Drive 雲端備份，保留本機自動儲存及 JSON 匯入／匯出。</li></ul>
            <ul>
              <li><strong>寫作資訊：</strong>在「正在寫作」旁同步顯示字數與字元數。</li>
              <li><strong>自動儲存提示：</strong>明確顯示自動儲存中、已自動儲存或儲存失敗，並提示定期備份。</li>
              <li><strong>跨裝置版面：</strong>調整寫作區底部分隔線，讓線條延伸填滿編輯區寬度，兼顧電腦與 iOS 螢幕。</li>
            </ul>
            <ul>
              <li><strong>寫作休息：</strong>新增定時休息提醒，可開啟或關閉，並設定 15 至 60 分鐘的提醒間隔。</li>
              <li><strong>語音朗讀：</strong>新增目前章節朗讀、暫停、繼續及停止操作，並可調整朗讀速度；使用瀏覽器內建語音功能。</li>
              <li><strong>寫作工具：</strong>整合簡繁轉換、大綱、詞彙、清空文字、排版、每日目標、字型及閱讀模式。</li>
              <li><strong>編輯操作：</strong>提供版本紀錄、專注模式，以及粗體、斜體、底線、刪除線。</li>
              <li><strong>作品管理：</strong>加入左側作品選單，方便切換及管理作品。</li>
              <li><strong>跨裝置介面：</strong>調整手機鍵盤彈出時的編輯區配置，並改善 Windows 與 iOS 瀏覽器的版面適配。</li>
              <li><strong>寫作頁恢復：</strong>透過網址保留目前作品與章節，重新整理後可嘗試回到原寫作位置。</li>
              <li><strong>資料保存：</strong>以瀏覽器本機資料庫保存作品，並提供備份匯出與還原，降低資料遺失風險。</li>
            </ul>
          </section>
        </div> : <div className="about-body"><FeedbackPanel /></div>}
        <footer className="about-footer">
          <button type="button" onClick={() => setActiveTab('feedback')}>聯絡我們</button>
          <span>作品資料預設保存在目前裝置的瀏覽器中。清除網站資料前，請先匯出備份。</span>
        </footer>
      </section>
    </div>
  );
}

function normalizeImportedManuscript(value: string): string {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    .split(/\n[\t \u00A0\u3000\u200B\uFEFF]*\n+/)
    .map((paragraph) => paragraph.replace(/\n/g, ' ').replace(/[\t \u00A0\u3000]+/g, ' ').trim())
    .filter(Boolean).join('\n');
}


function BackToTopButton() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let typingTimer: number | undefined;
    let typingUntil = 0;

    const update = () => {
      const scrollTop = Math.max(window.scrollY, document.scrollingElement?.scrollTop ?? 0, document.documentElement.scrollTop, document.body.scrollTop);
      setVisible(scrollTop > 320 && Date.now() >= typingUntil);
    };

    const handleTyping = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('.manuscript')) return;
      typingUntil = Date.now() + 1500;
      setVisible(false);
      if (typingTimer !== undefined) window.clearTimeout(typingTimer);
      typingTimer = window.setTimeout(update, 1500);
    };

    update();
    window.addEventListener('scroll', update, { passive: true });
    document.addEventListener('scroll', update, { passive: true, capture: true });
    window.addEventListener('resize', update);
    document.addEventListener('input', handleTyping, true);

    return () => {
      if (typingTimer !== undefined) window.clearTimeout(typingTimer);
      window.removeEventListener('scroll', update);
      document.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      document.removeEventListener('input', handleTyping, true);
    };
  }, []);

  if (!visible) return null;

  return (
    <button
      type="button"
      className="back-to-top"
      aria-label="回到頁面頂端"
      title="回到頂端"
      onClick={() => {
        const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        window.scrollTo({ top: 0, behavior });
      }}
    >
      <span aria-hidden="true">↑</span>
    </button>
  );
}

// 站長專屬頁面（#admin）：唯一有密碼的地方，統計與留言分類整合（站長 2026-12-23 定案）。
// 登入記住裝置，重新整理不用重輸；站長裝置不列入流量計算。
function AdminPage() {
  const [password, setPassword] = useState('');
  const [loggedIn, setLoggedIn] = useState(false);
  const [tab, setTab] = useState<'stats' | 'messages'>('stats');
  const [stats, setStats] = useState<any>(null);
  const [items, setItems] = useState<FeedbackItem[] | null>(null);
  const [errorText, setErrorText] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  async function loadAll(pw: string) {
    setErrorText('');
    try {
      const [feedbackRes, statsRes] = await Promise.all([
        fetch('/api/feedback', { headers: { 'x-admin-password': pw } }),
        fetch('/api/stats', { headers: { 'x-admin-password': pw } }),
      ]);
      if (!feedbackRes.ok) throw new Error('密碼錯誤。');
      const feedbackData = await feedbackRes.json().catch(() => ({}));
      setItems(feedbackData.items || []);
      if (statsRes.ok) setStats(await statsRes.json().catch(() => null));
      setSelected([]); setConfirmDelete(false); setConfirmReset(false);
      setLoggedIn(true);
      try {
        window.localStorage.setItem('cloud-manuscript-owner', '1');
        window.localStorage.setItem('cloud-manuscript-admin-password', pw);
      } catch { /* 忽略 */ }
    } catch (error) {
      setLoggedIn(false);
      setErrorText(error instanceof Error ? error.message : '讀取失敗。');
    }
  }

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('cloud-manuscript-admin-password');
      if (saved) { setPassword(saved); void loadAll(saved); }
    } catch { /* 忽略 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function removeItems(ids: number[]) {
    if (!ids.length) return;
    await fetch('/api/feedback?ids=' + ids.join(','), { method: 'DELETE', headers: { 'x-admin-password': password } });
    setItems((current) => (current ? current.filter((item) => !ids.includes(item.id)) : current));
    setSelected((current) => current.filter((id) => !ids.includes(id)));
    setConfirmDelete(false);
  }

  function logout() {
    try { window.localStorage.removeItem('cloud-manuscript-admin-password'); } catch { /* 忽略 */ }
    setPassword(''); setLoggedIn(false); setItems(null); setStats(null);
  }

  return (
    <main className="app-shell admin-page">
      <header className="app-header">
        <a className="wordmark" href={import.meta.env.BASE_URL} aria-label="雲朵手稿首頁">雲朵手稿</a>
        <span className="header-note">站長頁面</span>
        {loggedIn && <button type="button" className="header-info-link" onClick={logout}>站長登出</button>}
      </header>
      <section className="creation-card admin-card">
        <h1>站長查看</h1>
        {!loggedIn ? (
          <>
            <label>管理員密碼
              <input type="password" value={password} onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                onKeyDown={(event) => { if (event.key === 'Enter' && password) void loadAll(password); }} />
            </label>
            {errorText && <p className="feedback-error">{errorText}</p>}
            <button type="button" className="feedback-submit" disabled={!password} onClick={() => void loadAll(password)}>登入</button>
            <p><small>登入後這台裝置會記住，重新整理不用重輸；站長裝置不列入流量計算。</small></p>
          </>
        ) : (
          <>
            <div className="feedback-admin-tabs" role="tablist" aria-label="站長查看分類">
              <button type="button" role="tab" aria-selected={tab === 'stats'} className={tab === 'stats' ? 'active' : ''} onClick={() => setTab('stats')}>📊 流量統計</button>
              <button type="button" role="tab" aria-selected={tab === 'messages'} className={tab === 'messages' ? 'active' : ''} onClick={() => setTab('messages')}>💬 留言{items ? `（${items.length}）` : ''}</button>
            </div>
            {tab === 'stats' && stats && (
              <div className="feedback-stats">
                <h4>流量統計（匿名計數）</h4>
                <table>
                  <thead><tr><th></th><th>訪客</th><th>打開網站</th><th>打開作品</th><th>有打字</th></tr></thead>
                  <tbody>
                    <tr><th>今日</th><td>{stats.today.visitors}</td><td>{stats.today.visits}</td><td>{stats.today.opens}</td><td>{stats.today.writes}</td></tr>
                    <tr><th>近 7 天</th><td>{stats.last7.visitors}</td><td>{stats.last7.visits}</td><td>{stats.last7.opens}</td><td>{stats.last7.writes}</td></tr>
                    <tr><th>近 30 天</th><td>{stats.last30.visitors}</td><td>{stats.last30.visits}</td><td>{stats.last30.opens}</td><td>{stats.last30.writes}</td></tr>
                  </tbody>
                </table>
                <small>只記人數，不記是誰、不記作品內容；訪客以當日雜湊去重，無法跨日追蹤。</small>
                <button type="button" className="feedback-batch-delete" onClick={() => {
                  if (!confirmReset) { setConfirmReset(true); return; }
                  void fetch('/api/stats', { method: 'DELETE', headers: { 'x-admin-password': password } })
                    .then(() => { setConfirmReset(false); return loadAll(password); });
                }}>{confirmReset ? '確認清空全部統計？' : '清空歸零'}</button>
              </div>
            )}
            {tab === 'messages' && items && (items.length === 0 ? <p>目前沒有留言。</p> : (
              <>
                <div className="feedback-batch-bar">
                  <label className="feedback-check-all">
                    <input type="checkbox" checked={selected.length === items.length}
                      onChange={(event) => { setConfirmDelete(false); setSelected(event.target.checked ? items.map((item) => item.id) : []); }} />
                    全選
                  </label>
                  <span>已勾選 {selected.length} 則</span>
                  <button type="button" className="feedback-batch-delete" disabled={!selected.length}
                    onClick={() => { if (confirmDelete) void removeItems(selected); else setConfirmDelete(true); }}>
                    {confirmDelete ? `確認刪除 ${selected.length} 則？` : '刪除已勾選'}
                  </button>
                </div>
                <ul className="feedback-list">
                  {items.map((item) => (
                    <li key={item.id}>
                      <div className="feedback-item-head">
                        <input type="checkbox" aria-label="勾選這則留言" checked={selected.includes(item.id)}
                          onChange={() => { setConfirmDelete(false); setSelected((current) => (current.includes(item.id) ? current.filter((v) => v !== item.id) : [...current, item.id])); }} />
                        <strong>{item.category}</strong>
                        <span>{item.nickname || '匿名'}{item.contact ? ' · ' + item.contact : ''}</span>
                        <time>{new Date(item.created_at).toLocaleString('zh-TW')}</time>
                        <button type="button" onClick={() => void removeItems([item.id])}>刪除</button>
                      </div>
                      <p>{item.message}</p>
                    </li>
                  ))}
                </ul>
              </>
            ))}
          </>
        )}
      </section>
    </main>
  );
}

function ChristmasSnow() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const today = new Date();
  const inSeason = today.getMonth() === 11 && today.getDate() >= 20 && today.getDate() <= 26;
  useEffect(() => {
    if (!inSeason) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    let width = window.innerWidth;
    let height = window.innerHeight;
    canvas.width = width;
    canvas.height = height;
    const flakes = Array.from({ length: 110 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      radius: 1 + Math.random() * 2.4,
      speed: 0.35 + Math.random() * 0.9,
      drift: Math.random() * Math.PI * 2,
      opacity: 0.35 + Math.random() * 0.55,
    }));
    let frame = 0;
    let last = performance.now();
    const tick = (time: number) => {
      const delta = Math.min(50, time - last) / 16.7;
      last = time;
      context.clearRect(0, 0, width, height);
      for (const flake of flakes) {
        flake.y += flake.speed * delta;
        flake.drift += 0.008 * delta;
        flake.x += Math.sin(flake.drift) * 0.35 * delta;
        if (flake.y > height + 4) { flake.y = -4; flake.x = Math.random() * width; }
        if (flake.x > width + 4) flake.x = -4;
        if (flake.x < -4) flake.x = width + 4;
        context.beginPath();
        context.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
        context.fillStyle = `rgba(255,255,255,${flake.opacity})`;
        context.shadowColor = 'rgba(170,195,220,0.9)';
        context.shadowBlur = 3;
        context.fill();
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const onResize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = width;
      canvas.height = height;
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
    };
  }, [inSeason]);
  if (!inSeason) return null;
  return (
    <>
      <canvas ref={canvasRef} className="christmas-snow" aria-hidden="true" />
      <div className="christmas-badge" aria-hidden="true">🎄 聖誕快樂</div>
    </>
  );
}

export function App() {
  const [isAdminPage, setIsAdminPage] = useState(() => window.location.hash === '#admin');
  useEffect(() => {
    const onHash = () => setIsAdminPage(window.location.hash === '#admin');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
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
  const [newProjectType, setNewProjectType] = useState<'long' | 'medium' | 'short'>('long');
  const [inspirationIndex, setInspirationIndex] = useState(0);
  const [ready, setReady] = useState(false);
  const [worksMenuOpen, setWorksMenuOpen] = useState(false);
  const [worksSearch, setWorksSearch] = useState('');
  const filteredWorks = projects.filter((project) => project.title.toLocaleLowerCase().includes(worksSearch.trim().toLocaleLowerCase()));
  const [chaptersMenuOpen, setChaptersMenuOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  // 站內確認對話框：不依賴 window.confirm / prompt（部分瀏覽器或內嵌環境會擋下原生對話框，導致按鈕看似無反應）。
  const [confirmRequest, setConfirmRequest] = useState<{
    message: string; confirmLabel: string; danger: boolean; hideCancel: boolean;
    inputValue: string | null; action: (value: string) => void | Promise<void>;
  } | null>(null);
  const [confirmInput, setConfirmInput] = useState('');
  function askConfirm(message: string, action: (value: string) => void | Promise<void>,
    options?: { confirmLabel?: string; danger?: boolean; hideCancel?: boolean; inputValue?: string }) {
    setConfirmInput(options?.inputValue ?? '');
    setConfirmRequest({
      message, action,
      confirmLabel: options?.confirmLabel ?? '確定',
      danger: options?.danger ?? false,
      hideCancel: options?.hideCancel ?? false,
      inputValue: options?.inputValue ?? null,
    });
  }
  const [focusMode, setFocusMode] = useState(false);

  const leaveFocusMode = () => setFocusMode(false);
  const toggleFocusMode = () => setFocusMode((current) => !current);
  const [toolPanel, setToolPanel] = useState<string | null>(null);
  const [readingMode, setReadingMode] = useState(false);
  const [fontFamily, setFontFamily] = useState('inherit');
  const [fontSize, setFontSize] = useState(17);
  const [lineHeight, setLineHeight] = useState(1.8);
  const [paragraphSpacing, setParagraphSpacing] = useState(0.7);
  const [dailyGoal, setDailyGoal] = useState(1000);
  const [writingStats, setWritingStats] = useState<WritingStats>(emptyWritingStats);
  const [statsToday, setStatsToday] = useState(localDateKey());
  const statsDraftRef = useRef('');
  const statsDocumentRef = useRef<string | null>(null);
  const statsReminderMinuteRef = useRef('');
  const [outlineText, setOutlineText] = useState('');
  const [vocabulary, setVocabulary] = useState<string[]>([]);
  const [vocabularyDraft, setVocabularyDraft] = useState('');
  const formatHandler = useRef<((format: 'bold' | 'italic' | 'underline' | 'strikethrough') => void) | null>(null);
  const [showFocusChapters, setShowFocusChapters] = useState(false);
  const [snapshotHistory, setSnapshotHistory] = useState<Snapshot[]>([]);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [trashProjects, setTrashProjects] = useState<Project[]>([]);
  const [trashSections, setTrashSections] = useState<Array<{ section: StorySection; projectTitle: string }>>([]);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'error'>('saved');
  const [message, setMessage] = useState('');
  const [libraryNotice, setLibraryNotice] = useState('');
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [breakEnabled, setBreakEnabled] = useState(false);
  const [breakMinutes, setBreakMinutes] = useState(30);
  const [speechRate, setSpeechRate] = useState(1);
  const [speechStatus, setSpeechStatus] = useState<'idle' | 'speaking' | 'paused'>('idle');
  const [speechGender, setSpeechGender] = useState<'female' | 'male'>('female');
  const [speechVoices, setSpeechVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [speechHintVisible, setSpeechHintVisible] = useState(true);
  const speechQueueRef = useRef<string[]>([]);
  const speechIndexRef = useRef(0);
  const speechPausedRef = useRef(false);
  const speechOffsetRef = useRef(0);
  const speechUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const [aiEndpoint, setAiEndpoint] = useState('https://vexa-ai.pages.dev/chat');
  const [aiApiKey, setAiApiKey] = useState('');
  const [aiModel, setAiModel] = useState('vexa');
  const [aiPrompt, setAiPrompt] = useState('你是一位專業小說編輯。請依照我的要求協助處理文字，保留人物設定、世界觀與原文語氣。若未特別要求，請直接輸出可使用的正文，不要附加解說。');
  const [aiInput, setAiInput] = useState('');
  const [aiOutputLimit, setAiOutputLimit] = useState(2000);
  const [aiOutput, setAiOutput] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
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

  useEffect(() => { reportStat('visit'); }, []);

  useEffect(() => {
    if (activeProject) reportStat('open');
  }, [activeProject]);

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
    const syncViewport = () => { update(); window.requestAnimationFrame(update); };
    viewport.addEventListener('resize', syncViewport);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    window.addEventListener('pageshow', syncViewport);
    return () => {
      viewport.removeEventListener('resize', syncViewport);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
      window.removeEventListener('pageshow', syncViewport);
    };
  }, []);

  async function handleDocumentImport(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    const extension = file.name.toLowerCase().split('.').pop();
    try {
      if (extension === 'epub') {
        const book = await epubToBook(file);
        const chapters = book.chapters.map((chapter) => ({ title: chapter.title.trim() || '未命名章節', text: chapter.text.trim() })).filter((chapter) => chapter.text);
        if (!chapters.length) throw new Error('EPUB 沒有可匯入的章節正文。');
        if (!activeProject) throw new Error('請先開啟要覆蓋章節的作品，再匯入 EPUB。');
        askConfirm('將 EPUB「' + book.title + '」依章節順序匯入目前作品「' + activeProject.title + '」：已有的同順位章節會被覆蓋，缺少的章節會新增；多出的原有章節會保留。確定繼續嗎？', async () => {
        const timestamp = now();
        const existingSections = (await database.sections.where('projectId').equals(activeProject.id).sortBy('sortKey')).filter((section) => !section.deletedAt && section.kind === 'chapter' && !section.parentId);
        const sectionsToAdd: StorySection[] = [];
        const documentsToAdd: ManuscriptDocument[] = [];
        const documentsToUpdate: ManuscriptDocument[] = [];
        for (let index = 0; index < chapters.length; index += 1) {
          const chapter = chapters[index];
          const existing = existingSections[index];
          if (existing) {
            const currentDocument = await database.documents.where('sectionId').equals(existing.id).first();
            const updatedSection: StorySection = { ...existing, title: chapter.title, updatedAt: timestamp };
            const updatedDocument: ManuscriptDocument = currentDocument
              ? { ...currentDocument, plainText: chapter.text, editorState: '', wordCount: countWords(chapter.text), revision: currentDocument.revision + 1, updatedAt: timestamp }
              : { id: id(), sectionId: existing.id, revision: 0, editorState: '', plainText: chapter.text, wordCount: countWords(chapter.text), createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 };
            sectionsToAdd.push(updatedSection);
            if (currentDocument) documentsToUpdate.push(updatedDocument);
            else documentsToAdd.push(updatedDocument);
          } else {
            const lastSortNumber = existingSections.reduce((maximum, section) => {
              const value = Number.parseInt(section.sortKey, 10);
              return Number.isFinite(value) ? Math.max(maximum, value) : maximum;
            }, 0);
            const section: StorySection = { id: id(), projectId: activeProject.id, parentId: null, kind: 'chapter', title: chapter.title, sortKey: String(lastSortNumber + index - existingSections.length + 1).padStart(6, '0'), createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 };
            sectionsToAdd.push(section);
            documentsToAdd.push({ id: id(), sectionId: section.id, revision: 0, editorState: '', plainText: chapter.text, wordCount: countWords(chapter.text), createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 });
          }
        }
        await database.transaction('rw', [database.projects, database.sections, database.documents], async () => {
          for (const section of sectionsToAdd) {
            if (existingSections.some((item) => item.id === section.id)) await database.sections.put(section);
            else await database.sections.add(section);
          }
          if (documentsToUpdate.length) await database.documents.bulkPut(documentsToUpdate);
          if (documentsToAdd.length) await database.documents.bulkAdd(documentsToAdd);
          await database.projects.update(activeProject.id, { updatedAt: timestamp });
        });
        const refreshedSections = await database.sections.where('projectId').equals(activeProject.id).sortBy('sortKey');
        const liveSections = refreshedSections.filter((section) => !section.deletedAt);
        setSections(liveSections);
        setActiveProject((current) => current ? { ...current, updatedAt: timestamp } : current);
        const activeUpdatedSection = liveSections.find((section) => section.id === activeSection?.id);
        const activeUpdatedDocument = activeUpdatedSection ? await database.documents.where('sectionId').equals(activeUpdatedSection.id).first() : undefined;
        if (activeUpdatedSection && activeUpdatedDocument) {
          setActiveSection(activeUpdatedSection);
          latestDocument.current = activeUpdatedDocument;
          setDocument(activeUpdatedDocument);
          setDraft(activeUpdatedDocument.plainText);
          setDraftEditorState(activeUpdatedDocument.editorState);
          replaceManuscriptText(activeUpdatedDocument.plainText);
        }
        await refreshProjects();
        setMessage(file.name + ' 已依章節順序匯入目前作品：覆蓋 ' + Math.min(chapters.length, existingSections.length) + ' 個章節，新增 ' + Math.max(0, chapters.length - existingSections.length) + ' 個章節。');
        }, { confirmLabel: '匯入' });
        return;
      }
      if (extension !== 'txt') throw new Error('目前支援 TXT 與 EPUB 檔案匯入。');
      const bytes = await file.arrayBuffer(), view = new Uint8Array(bytes);
      let importedText = '';
      if (view[0] === 0xff && view[1] === 0xfe) importedText = new TextDecoder('utf-16le').decode(bytes);
      else if (view[0] === 0xfe && view[1] === 0xff) importedText = new TextDecoder('utf-16be').decode(bytes);
      else { try { importedText = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { importedText = new TextDecoder('big5').decode(bytes); } }
      importedText = normalizeImportedManuscript(importedText);
      if (!importedText) throw new Error('TXT 檔案沒有可匯入的文字內容。');
      if (!activeProject || !activeSection || !latestDocument.current) throw new Error('TXT 匯入前請先開啟要寫入的作品與章節。');
      askConfirm('匯入 TXT 會取代目前章節正文，確定繼續嗎？', async () => {
      const currentDocument = latestDocument.current, timestamp = now();
      if (!currentDocument) return;
      const updatedDocument: ManuscriptDocument = { ...currentDocument, plainText: importedText, editorState: '', wordCount: countWords(importedText), revision: currentDocument.revision + 1, updatedAt: timestamp };
      await database.documents.put(updatedDocument); replaceManuscriptText(importedText); latestDocument.current = updatedDocument; setDocument(updatedDocument);
      await database.projects.update(activeProject.id, { updatedAt: timestamp });
      setActiveProject((previous) => previous ? { ...previous, updatedAt: timestamp } : previous); setSaveState('saved');
      setMessage(file.name + ' 已匯入目前章節。');
      }, { confirmLabel: '匯入' });
    } catch (error) { setMessage(error instanceof Error ? error.message : '檔案讀取失敗，請確認檔案格式。'); }
    finally { input.value = ''; }
  }

  async function downloadAllBackup() {
    try {
      const liveProjects = await database.projects.toArray();
      const backups = await Promise.all(liveProjects.map(async (project) => JSON.parse(await exportProjectBackup(project.id))));
      const source = JSON.stringify({ format: 'cloud-manuscript-library', version: 1, exportedAt: now(), projects: backups }, null, 2);
      downloadBlob(new Blob([source], { type: 'application/json;charset=utf-8' }), '雲朵手稿-全部作品備份.json');
      setMessage('全部作品備份已匯出。');
    } catch { setMessage('全部作品備份失敗，請稍後再試。'); }
  }

  async function handleBackupImport(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const source = await file.text();
      let sources = [source];
      const parsed = JSON.parse(source) as { format?: unknown; version?: unknown; projects?: unknown };
      if (parsed.format === 'cloud-manuscript-library' && parsed.version === 1) {
        if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
          throw new Error('備份檔內沒有可還原的作品。');
        }
        sources = parsed.projects.map((project) => JSON.stringify(project));
      }
      askConfirm('還原備份會以新作品建立完整副本，不會覆蓋現有作品。確定繼續嗎？', async () => {
      const imported = await importProjectBackups(sources);
      await refreshProjects();
      if (imported[0]) await openProject(imported[0]);
      setMessage('已還原 ' + imported.length + ' 部作品；原有作品未受影響。');
      }, { confirmLabel: '還原' });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '備份還原失敗，請確認 JSON 檔案格式。');
    } finally {
      input.value = '';
    }
  }

  async function exportCurrentBook(format: 'txt' | 'epub') {
    if (!activeProject || !activeSection) return;
    try {
      await saveNow();
      const chapters = (await database.sections.where('projectId').equals(activeProject.id).sortBy('sortKey')).filter((item) => !item.deletedAt);
      const docs = await database.documents.where('sectionId').anyOf(chapters.map((item) => item.id)).toArray();
      const byId = new Map(docs.map((item) => [item.sectionId, item.plainText]));
      const safeName = activeProject.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 60) || 'novel';
      const esc = (value: string) => value.replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));
      if (format === 'txt') {
        const text = activeProject.title + chapters.map((chapter) => '\n\n' + chapter.title + '\n\n' + (byId.get(chapter.id) ?? '')).join('');
        downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), safeName + '.txt');
      } else {
        const chapterFiles = chapters.map((chapter, index) => ({ name: 'text/chapter-' + (index + 1) + '.xhtml', title: chapter.title, body: byId.get(chapter.id) ?? '' }));
        const manifest = chapterFiles.map((_, index) => '<item id="c' + index + '" href="chapter-' + (index + 1) + '.xhtml" media-type="application/xhtml+xml"/>').join('');
        const spine = chapterFiles.map((_, index) => '<itemref idref="c' + index + '"/>').join('');
        const nav = chapterFiles.map((file, index) => '<li><a href="chapter-' + (index + 1) + '.xhtml">' + esc(file.title) + '</a></li>').join('');
        const files = [
          { name: 'mimetype', content: 'application/epub+zip' },
          { name: 'META-INF/container.xml', content: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' },
          { name: 'OEBPS/content.opf', content: '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-Hant"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bookid">' + activeProject.id + '</dc:identifier><dc:title>' + esc(activeProject.title) + '</dc:title><dc:language>zh-TW</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>' + manifest + '</manifest><spine>' + spine + '</spine></package>' },
          { name: 'OEBPS/nav.xhtml', content: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>目錄</title></head><body><nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops"><h1>' + esc(activeProject.title) + '</h1><ol>' + nav + '</ol></nav></body></html>' },
          ...chapterFiles.map((file) => ({ name: 'OEBPS/' + file.name, content: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-Hant"><head><title>' + esc(file.title) + '</title></head><body><h1>' + esc(file.title) + '</h1>' + file.body.split(/\n{2,}/).map((p) => '<p>' + esc(p).replace(/\n/g, '<br/>') + '</p>').join('') + '</body></html>' }))
        ];
        downloadBlob(createStoredZip(files), safeName + '.epub');
      }
      setMessage('本書匯出完成。');
    } catch { setMessage('本書匯出失敗，請稍後再試。'); }
  }

  async function refreshTrash() {
    const [allProjects, allSections] = await Promise.all([database.projects.toArray(), database.sections.toArray()]);
    const deletedProjects = allProjects.filter((item) => Boolean(item.deletedAt)).sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
    const deletedProjectIds = new Set(deletedProjects.map((item) => item.id));
    const liveProjectNames = new Map(allProjects.filter((item) => !item.deletedAt).map((item) => [item.id, item.title]));
    const deletedChapters = allSections.filter((item) => Boolean(item.deletedAt) && !deletedProjectIds.has(item.projectId) && liveProjectNames.has(item.projectId))
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
      .map((section) => ({ section, projectTitle: liveProjectNames.get(section.projectId) ?? '未命名作品' }));
    setTrashProjects(deletedProjects);
    setTrashSections(deletedChapters);
  }

  async function restoreProject(project: Project) {
    const timestamp = now();
    await database.transaction('rw', [database.projects, database.sections, database.documents, database.storyEntities, database.storyRelations, database.snapshots], async () => {
      const projectSections = await database.sections.where('projectId').equals(project.id).toArray();
      const sectionIds = projectSections.map((item) => item.id);
      const docs = sectionIds.length ? await database.documents.where('sectionId').anyOf(sectionIds).toArray() : [];
      const documentIds = docs.map((item) => item.id);
      await database.projects.update(project.id, { deletedAt: undefined, updatedAt: timestamp });
      await database.sections.where('projectId').equals(project.id).modify({ deletedAt: undefined, updatedAt: timestamp });
      if (sectionIds.length) await database.documents.where('sectionId').anyOf(sectionIds).modify({ deletedAt: undefined, updatedAt: timestamp });
      await database.storyEntities.where('projectId').equals(project.id).modify({ deletedAt: undefined, updatedAt: timestamp });
      await database.storyRelations.where('projectId').equals(project.id).modify({ deletedAt: undefined, updatedAt: timestamp });
      if (documentIds.length) await database.snapshots.where('documentId').anyOf(documentIds).modify({ deletedAt: undefined, updatedAt: timestamp });
    });
    await refreshProjects(); await refreshTrash();
    setLibraryNotice('已從稿子回收桶還原作品「' + project.title + '」。');
  }

  async function permanentlyDeleteProject(project: Project) {
    askConfirm('確定要永久刪除「' + project.title + '」及其所有章節、正文與版本紀錄？此操作無法復原。', async () => {
    await database.transaction('rw', [database.projects, database.sections, database.documents, database.storyEntities, database.storyRelations, database.snapshots], async () => {
      const projectSections = await database.sections.where('projectId').equals(project.id).toArray();
      const sectionIds = projectSections.map((item) => item.id);
      const docs = sectionIds.length ? await database.documents.where('sectionId').anyOf(sectionIds).toArray() : [];
      const documentIds = docs.map((item) => item.id);
      if (documentIds.length) await database.snapshots.where('documentId').anyOf(documentIds).delete();
      if (sectionIds.length) await database.documents.where('sectionId').anyOf(sectionIds).delete();
      await database.sections.where('projectId').equals(project.id).delete();
      await database.storyRelations.where('projectId').equals(project.id).delete();
      await database.storyEntities.where('projectId').equals(project.id).delete();
      await database.projects.delete(project.id);
    });
    await refreshTrash();
    setLibraryNotice('已永久刪除作品「' + project.title + '」。');
    }, { confirmLabel: '永久刪除', danger: true });
  }

  async function restoreTrashedSection(section: StorySection) {
    const timestamp = now();
    const doc = await database.documents.where('sectionId').equals(section.id).first();
    await database.transaction('rw', [database.sections, database.documents, database.snapshots], async () => {
      await database.sections.update(section.id, { deletedAt: undefined, updatedAt: timestamp });
      if (doc) {
        await database.documents.update(doc.id, { deletedAt: undefined, updatedAt: timestamp });
        await database.snapshots.where('documentId').equals(doc.id).modify({ deletedAt: undefined, updatedAt: timestamp });
      }
    });
    if (activeProject?.id === section.projectId) {
      const restored = await database.sections.where('projectId').equals(section.projectId).sortBy('sortKey');
      setSections(restored.filter((item) => !item.deletedAt));
    }
    await refreshTrash();
    setLibraryNotice('已還原章節「' + section.title + '」。');
  }

  async function permanentlyDeleteSection(section: StorySection) {
    askConfirm('確定要永久刪除章節「' + section.title + '」及其正文、版本紀錄？此操作無法復原。', async () => {
    const doc = await database.documents.where('sectionId').equals(section.id).first();
    await database.transaction('rw', [database.sections, database.documents, database.snapshots], async () => {
      if (doc) {
        await database.snapshots.where('documentId').equals(doc.id).delete();
        await database.documents.delete(doc.id);
      }
      await database.sections.delete(section.id);
    });
    await refreshTrash();
    setLibraryNotice('已永久刪除章節「' + section.title + '」。');
    }, { confirmLabel: '永久刪除', danger: true });
  }

  function renameProject(project: Project) {
    askConfirm('請輸入新的作品名稱：', async (entered) => {
      const title = entered.trim();
      if (!title) { setMessage('作品名稱不可空白。'); return; }
      if (title === project.title) return;
      const timestamp = now();
      await database.projects.update(project.id, { title, updatedAt: timestamp });
      if (activeProject?.id === project.id) setActiveProject((current) => current ? { ...current, title, updatedAt: timestamp } : current);
      await refreshProjects();
      setLibraryNotice('作品名稱已更新為「' + title + '」。');
    }, { confirmLabel: '改名', inputValue: project.title });
  }

  async function deleteProject(project: Project) {
    askConfirm('確定將作品「' + project.title + '」移至稿子回收桶？你之後可以還原或永久刪除。', async () => {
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
    }, { confirmLabel: '刪除', danger: true });
  }

  async function deleteSection(section: StorySection) {
    if (!activeProject) return;
    if (sections.length <= 1) { setMessage('每部作品至少保留一個章節。'); return; }
    askConfirm('確定將章節「' + section.title + '」移至稿子回收桶？你之後可以還原或永久刪除。', async () => {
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
    }, { confirmLabel: '刪除', danger: true });
  }

  async function createProject() {
    const title = newProjectTitle.trim();
    if (!title) return;
    const isFirstProject = projects.length === 0;
    const timestamp = now();
    const project: Project = {
      id: id(), title, author: '', synopsis: '', language: 'zh-Hant', lengthType: newProjectType,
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
    if (isFirstProject && !window.localStorage.getItem('cloud-manuscript:backup-reminder-shown')) {
      try { window.localStorage.setItem('cloud-manuscript:backup-reminder-shown', '1'); } catch { /* reminder only */ }
      askConfirm('作品只保存在這台裝置的瀏覽器裡，換裝置或清除瀏覽器資料會遺失。建議定期到「更多工具」匯出備份 JSON，替作品多留一份。',
        () => undefined, { confirmLabel: '知道了', hideCancel: true });
    }
  }

  function writeEditorLocation(projectId?: string, sectionId?: string, replace = false) {
    const url = new URL(window.location.href);
    if (projectId && sectionId) {
      url.searchParams.set('project', projectId);
      url.searchParams.set('section', sectionId);
    } else {
      url.searchParams.delete('project');
      url.searchParams.delete('section');
    }
    if (replace) window.history.replaceState({ writing: Boolean(projectId) }, '', url);
    else window.history.pushState({ writing: Boolean(projectId) }, '', url);
  }

  async function openProject(project: Project, preferredSectionId?: string, updateAddress = true) {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const items = await database.sections.where('projectId').equals(project.id).sortBy('sortKey');
    const liveSections = items.filter((item) => !item.deletedAt);
    let selected = liveSections.find((item) => item.id === preferredSectionId) ?? liveSections[0];
    if (!selected) {
      const timestamp = now();
      selected = { id: id(), projectId: project.id, parentId: null, kind: 'chapter', title: '第一章', sortKey: '000001', createdAt: timestamp, updatedAt: timestamp, schemaVersion: 1 };
      await database.sections.add(selected);
    }
    const found = await database.documents.where('sectionId').equals(selected.id).first();
    const manuscript: ManuscriptDocument = found ?? {
      id: id(), sectionId: selected.id, revision: 0, editorState: '', plainText: '',
      wordCount: 0, createdAt: now(), updatedAt: now(), schemaVersion: 1,
    };
    if (!found) await database.documents.add(manuscript);
    const savedFont = JSON.parse(window.localStorage.getItem(`cloud-manuscript:${project.id}:font`) || 'null') as { fontFamily?: string; fontSize?: number } | null;
    setFontFamily(savedFont?.fontFamily || 'inherit');
    setFontSize(Number.isFinite(savedFont?.fontSize) ? Math.min(28, Math.max(14, Number(savedFont?.fontSize))) : 17);
    const savedSpacing = JSON.parse(window.localStorage.getItem(`cloud-manuscript:${project.id}:spacing`) || 'null') as { lineHeight?: number; paragraphSpacing?: number } | null;
    setLineHeight(Number.isFinite(savedSpacing?.lineHeight) ? Math.min(2.2, Math.max(1.3, Number(savedSpacing?.lineHeight))) : 1.8);
    setParagraphSpacing(Number.isFinite(savedSpacing?.paragraphSpacing) ? Math.min(1.5, Math.max(0, Number(savedSpacing?.paragraphSpacing))) : 0.7);
    setActiveProject(project);
    setSections(liveSections.length ? liveSections : [selected]);
    setActiveSection(selected);
    setDocument(manuscript);
    setDraft(manuscript.plainText);
    setDraftEditorState(manuscript.editorState);
    setSaveState('saved');
    setMessage('');
    if (updateAddress) writeEditorLocation(project.id, selected.id);
  }

  async function openSection(section: StorySection, updateAddress = true) {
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
    if (updateAddress && activeProject) writeEditorLocation(activeProject.id, section.id);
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
    askConfirm('要以這份快照取代目前章節內容嗎？目前內容會先保留在自動儲存中。', async () => {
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
    }, { confirmLabel: '還原' });
  }

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const restoreFromAddress = async () => {
      const params = new URLSearchParams(window.location.search);
      const projectId = params.get('project');
      const sectionId = params.get('section');
      if (!projectId || !sectionId) {
        if (latestDocument.current) {
          await saveNow();
          if (cancelled) return;
          setActiveProject(null);
          setActiveSection(null);
          setDocument(null);
          await refreshProjects();
        }
        return;
      }
      try {
        const project = await database.projects.get(projectId);
        const section = await database.sections.get(sectionId);
        if (cancelled) return;
        if (project && !project.deletedAt && section && !section.deletedAt && section.projectId === project.id) {
          if (latestDocument.current && latestDocument.current.sectionId !== section.id) await saveNow();
          if (cancelled) return;
          await openProject(project, section.id, false);
        } else {
          writeEditorLocation(undefined, undefined, true);
        }
      } catch {
        if (!cancelled) setLibraryNotice('無法恢復上次開啟的寫作頁，請從作品列表重新開啟。');
      }
    };
    const handlePopState = () => { void restoreFromAddress(); };
    void restoreFromAddress();
    window.addEventListener('popstate', handlePopState);
    return () => {
      cancelled = true;
      window.removeEventListener('popstate', handlePopState);
    };
  }, [ready]);

  useEffect(() => {
    if (!activeProject) { setWritingStats(emptyWritingStats()); return; }
    const key = `cloud-manuscript:${activeProject.id}:writing-stats`;
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) || 'null') as Partial<WritingStats> | null;
      const legacyGoal = Number(window.localStorage.getItem(`cloud-manuscript:${activeProject.id}:goal`) || 1000);
      setWritingStats({ ...emptyWritingStats(), goal: Number.isFinite(legacyGoal) && legacyGoal > 0 ? legacyGoal : 1000, ...saved, daily: saved?.daily && typeof saved.daily === 'object' ? saved.daily : {} });
    } catch { setWritingStats(emptyWritingStats()); }
  }, [activeProject?.id]);

  useEffect(() => {
    const refreshDateAndReminder = () => {
      const today = localDateKey();
      setStatsToday(today);
      if (!activeProject || !writingStats.reminderEnabled || !writingStats.goalConfigured) return;
      const currentTime = new Date();
      const minute = `${String(currentTime.getHours()).padStart(2,'0')}:${String(currentTime.getMinutes()).padStart(2,'0')}`;
      if (minute !== writingStats.reminderTime || statsReminderMinuteRef.current === `${today} ${minute}`) return;
      statsReminderMinuteRef.current = `${today} ${minute}`;
      if (writingStats.lastReminderDate !== today) {
        setMessage(`每日寫作提醒：今日目標 ${writingStats.goal.toLocaleString()} 字，目前已新增 ${(writingStats.daily[today] || 0).toLocaleString()} 字。`);
        const key = `cloud-manuscript:${activeProject.id}:writing-stats`;
        const next = { ...writingStats, lastReminderDate: today };
        setWritingStats(next);
        try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep this reminder for the current session. */ }
      }
    };
    refreshDateAndReminder();
    const timer = window.setInterval(refreshDateAndReminder, 30000);
    return () => window.clearInterval(timer);
  }, [activeProject?.id, writingStats]);

  useEffect(() => {
    statsDraftRef.current = draft;
    statsDocumentRef.current = document?.id ?? null;
  }, [document?.id]);

  const wordCount = useMemo(() => countWords(draft), [draft]);
  const characterCount = countCharacters(draft);
  const todayWritingCount = writingStats.daily[statsToday] || 0;
  const weekStart = (() => { const date = new Date(); date.setHours(0,0,0,0); date.setDate(date.getDate() - ((date.getDay() + 6) % 7)); return date; })();
  const weekKeys = Array.from({ length: 7 }, (_, index) => { const date = new Date(weekStart); date.setDate(date.getDate() + index); return localDateKey(date); });
  const recentKeys = Array.from({ length: 7 }, (_, index) => { const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - (6 - index)); return localDateKey(date); });
  const weekWritingCount = weekKeys.reduce((sum, key) => sum + (writingStats.daily[key] || 0), 0);
  const monthPrefix = statsToday.slice(0, 7);
  const monthWritingCount = Object.entries(writingStats.daily).reduce((sum, [key, value]) => sum + (key.startsWith(monthPrefix) ? value : 0), 0);
  const writingStreak = (() => { let streak = 0; const date = new Date(); if ((writingStats.daily[localDateKey(date)] || 0) === 0) date.setDate(date.getDate() - 1); while ((writingStats.daily[localDateKey(date)] || 0) > 0) { streak++; date.setDate(date.getDate() - 1); } return streak; })();
  const recordWriting = (addedCharacters: number) => {
    if (!activeProject || addedCharacters <= 0) return;
    const key = `cloud-manuscript:${activeProject.id}:writing-stats`;
    const today = localDateKey();
    const next = { ...writingStats, daily: { ...writingStats.daily, [today]: (writingStats.daily[today] || 0) + addedCharacters } };
    setWritingStats(next);
    try { window.localStorage.setItem(key, JSON.stringify(next)); } catch { setMessage('寫作統計無法儲存，請檢查瀏覽器儲存空間。'); }
  };
  const toolStorageKey = (name: string) => `cloud-manuscript:${activeProject?.id ?? 'global'}:${name}`;
  function saveToolPreference(name: string, value: unknown) {
    try { window.localStorage.setItem(toolStorageKey(name), JSON.stringify(value)); } catch { setMessage('無法儲存設定，請檢查裝置儲存空間。'); }
  }
  function openTool(name: string) {
    if (name === 'outline') setOutlineText(window.localStorage.getItem(toolStorageKey('outline')) ? JSON.parse(window.localStorage.getItem(toolStorageKey('outline'))!) : '');
    if (name === 'vocabulary') setVocabulary(window.localStorage.getItem(toolStorageKey('vocabulary')) ? JSON.parse(window.localStorage.getItem(toolStorageKey('vocabulary'))!) : []);
    if (name === 'goal') {
      setDailyGoal(writingStats.goal || Number(window.localStorage.getItem(toolStorageKey('goal')) || 1000));
    }
    if (name === 'settings') {
      const breakSaved = JSON.parse(window.localStorage.getItem(toolStorageKey('break-reminder')) || 'null') as { enabled?: boolean; minutes?: number } | null;
      setBreakEnabled(Boolean(breakSaved?.enabled));
      setBreakMinutes([15, 20, 25, 30, 45, 60].includes(Number(breakSaved?.minutes)) ? Number(breakSaved?.minutes) : 30);
      const savedRate = Number(window.localStorage.getItem(toolStorageKey('speech-rate')) || 1);
      setSpeechRate(Number.isFinite(savedRate) ? Math.min(1.5, Math.max(0.8, savedRate)) : 1);
    }
    if (name === 'font') {
      const saved = JSON.parse(window.localStorage.getItem(toolStorageKey('font')) || 'null') as { fontFamily?: string; fontSize?: number } | null;
      if (saved) { setFontFamily(saved.fontFamily || 'inherit'); setFontSize(saved.fontSize || 17); }
    }
    if (name === 'spacing') {
      const saved = JSON.parse(window.localStorage.getItem(toolStorageKey('spacing')) || 'null') as { lineHeight?: number; paragraphSpacing?: number } | null;
      setLineHeight(Number.isFinite(saved?.lineHeight) ? Number(saved?.lineHeight) : 1.8);
      setParagraphSpacing(Number.isFinite(saved?.paragraphSpacing) ? Number(saved?.paragraphSpacing) : 0.7);
    }
    if (name === 'ai') {
      const saved = JSON.parse(window.localStorage.getItem(toolStorageKey('ai-config')) || 'null') as { endpoint?: string; apiKey?: string; model?: string; prompt?: string; outputLimit?: number } | null;
      const savedEndpoint = saved?.endpoint === 'https://openrouter.ai/api/v1/chat/completions' ? '' : saved?.endpoint;
      const savedModel = saved?.model === 'openrouter/free' ? '' : saved?.model;
      setAiEndpoint(savedEndpoint || 'https://vexa-ai.pages.dev/chat');
      setAiApiKey(saved?.apiKey || '');
      setAiModel(savedModel || 'vexa');
      setAiPrompt(saved?.prompt || '你是一位專業小說編輯。請依照我的要求協助處理文字，保留人物設定、世界觀與原文語氣。若未特別要求，請直接輸出可使用的正文，不要附加解說。');
      setAiOutputLimit([1200, 2000, 3000, 4000, 5000].includes(Number(saved?.outputLimit)) ? Number(saved?.outputLimit) : 2000);
      setAiInput(draft);
    }
    setToolPanel(name);
  }
  function getSelectedSpeechVoice() {
    const voices = window.speechSynthesis.getVoices();
    const genderPattern = speechGender === 'female' ? /female|woman|girl|女|hsiao.?chen|xiaoxiao|ting.?ting/i : /male|man|boy|男|yun.?jhe|yunxi|kangkang/i;
    return voices.find((voice) => /^zh-TW/i.test(voice.lang) && genderPattern.test(voice.name))
      ?? voices.find((voice) => /^zh/i.test(voice.lang) && genderPattern.test(voice.name))
      ?? voices.find((voice) => /^zh-TW/i.test(voice.lang))
      ?? voices.find((voice) => /^zh/i.test(voice.lang));
  }
  function speakNextSpeechChunk() {
    if (speechPausedRef.current) return;
    const chunk = speechQueueRef.current[speechIndexRef.current];
    if (!chunk) {
      speechUtteranceRef.current = null;
      setSpeechStatus('idle');
      return;
    }
    const utterance = new SpeechSynthesisUtterance(chunk);
    speechUtteranceRef.current = utterance;
    utterance.lang = 'zh-TW';
    utterance.rate = speechRate;
    const voice = getSelectedSpeechVoice();
    if (voice) utterance.voice = voice;
    utterance.onboundary = (event) => {
      if (event.name === 'word' || event.name === 'sentence') speechOffsetRef.current = event.charIndex;
    };
    utterance.onstart = () => setSpeechStatus('speaking');
    utterance.onend = () => {
      if (speechPausedRef.current) return;
      speechIndexRef.current += 1;
      speechOffsetRef.current = 0;
      speechUtteranceRef.current = null;
      speakNextSpeechChunk();
    };
    utterance.onerror = (event) => {
      if (event.error === 'canceled' || event.error === 'interrupted') return;
      speechPausedRef.current = false;
      speechUtteranceRef.current = null;
      setSpeechStatus('idle');
      setMessage('語音朗讀中斷，請重新點擊朗讀。');
    };
    window.speechSynthesis.speak(utterance);
  }
  function startSpeech() {
    if (!draft.trim() || !('speechSynthesis' in window)) {
      setMessage(draft.trim() ? '目前瀏覽器不支援語音朗讀。' : '目前章節沒有可朗讀的文字。');
      return;
    }
    window.speechSynthesis.cancel();
    speechPausedRef.current = false;
    speechOffsetRef.current = 0;
    const sentences = draft.match(/[^。！？.!?\n]+[。！？.!?\n]*/g) ?? [draft];
    speechQueueRef.current = sentences.flatMap((sentence) => {
      const chars = Array.from(sentence.trim());
      const parts: string[] = [];
      for (let offset = 0; offset < chars.length; offset += 120) {
        const part = chars.slice(offset, offset + 120).join('').trim();
        if (part) parts.push(part);
      }
      return parts;
    });
    speechIndexRef.current = 0;
    speakNextSpeechChunk();
  }
  function toggleSpeechPause() {
    if (speechStatus === 'paused') {
      const current = speechQueueRef.current[speechIndexRef.current] ?? '';
      const remaining = current.slice(speechOffsetRef.current).trim();
      if (remaining) speechQueueRef.current[speechIndexRef.current] = remaining;
      else { speechIndexRef.current += 1; }
      speechOffsetRef.current = 0;
      speechPausedRef.current = false;
      window.speechSynthesis.cancel();
      speakNextSpeechChunk();
    } else if (speechStatus === 'speaking') {
      speechPausedRef.current = true;
      window.speechSynthesis.cancel();
      speechUtteranceRef.current = null;
      setSpeechStatus('paused');
    }
  }
  function previewSpeechVoice() {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const preview = new SpeechSynthesisUtterance('你好，歡迎使用雲朵手稿，現在播放語音試聽。');
    preview.lang = 'zh-TW';
    preview.rate = speechRate;
    const voice = getSelectedSpeechVoice();
    if (voice) preview.voice = voice;
    window.speechSynthesis.speak(preview);
  }
  function stopSpeech() {
    speechPausedRef.current = false;
    speechQueueRef.current = [];
    speechIndexRef.current = 0;
    speechOffsetRef.current = 0;
    speechUtteranceRef.current = null;
    window.speechSynthesis?.cancel();
    setSpeechStatus('idle');
  }
  useEffect(() => {
    if (!('speechSynthesis' in window)) return;
    const refreshSpeechVoices = () => setSpeechVoices(window.speechSynthesis.getVoices());
    refreshSpeechVoices();
    window.speechSynthesis.addEventListener('voiceschanged', refreshSpeechVoices);
    return () => window.speechSynthesis.removeEventListener('voiceschanged', refreshSpeechVoices);
  }, []);
  function replaceManuscriptText(next: string) {
    latestDraft.current = next; latestEditorState.current = ''; setDraft(next); setDraftEditorState('');
    setEditorGeneration((value) => value + 1);
  }
  function saveAiConfig() {
    saveToolPreference('ai-config', { endpoint: aiEndpoint.trim(), apiKey: aiApiKey, model: aiModel.trim(), prompt: aiPrompt, outputLimit: aiOutputLimit });
    setMessage('AI 助手設定已儲存於此瀏覽器。');
  }
  async function runAiAssistant() {
    if (!aiEndpoint.trim() || !aiModel.trim()) {
      setMessage('請確認 API 網址與模型名稱。');
      return;
    }
    if (!aiInput.trim()) { setMessage('請先輸入要交給 AI 處理的內容。'); return; }
    saveToolPreference('ai-config', { endpoint: aiEndpoint.trim(), apiKey: aiApiKey, model: aiModel.trim(), prompt: aiPrompt, outputLimit: aiOutputLimit });
    setAiBusy(true); setAiOutput('');
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
      if (aiApiKey.trim()) headers.Authorization = `Bearer ${aiApiKey.trim()}`;
      const response = await fetch(aiEndpoint.trim(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: aiModel.trim(),
          messages: [{ role: 'system', content: aiPrompt }, { role: 'user', content: aiInput }],
          max_tokens: aiOutputLimit,
          stream: true,
        }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(detail || `API 回應錯誤（${response.status}）`);
      }
      if (!response.body) throw new Error('API 沒有提供串流回應，請稍後再試。');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let result = '';
      let finished = false;
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') { if (data === '[DONE]') finished = true; return; }
        try {
          const event = JSON.parse(data) as {
            error?: { message?: string } | string;
            choices?: Array<{ delta?: { content?: string | Array<{ text?: string }> }; message?: { content?: string } }>;
          };
          if (event.error) {
            const detail = typeof event.error === 'string' ? event.error : event.error.message;
            throw new Error(detail || 'AI 服務回傳錯誤。');
          }
          const content = event.choices?.[0]?.delta?.content ?? event.choices?.[0]?.message?.content;
          const chunk = Array.isArray(content) ? content.map((part) => part.text || '').join('') : content;
          if (chunk) {
            result += chunk;
            setAiOutput(result);
          }
        } catch (error) {
          if (error instanceof Error && error.message !== 'Unexpected end of JSON input') throw error;
        }
      };
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      if (buffer.trim()) processLine(buffer);
      if (!result.trim()) throw new Error('AI 沒有回傳可讀取的文字，請確認模型或免費服務目前是否可用。');
      setAiOutput(result);
    } catch (error) {
      setAiOutput('請求失敗：' + (error instanceof Error ? error.message : '未知錯誤'));
    } finally { setAiBusy(false); }
  }
  function convertChinese(mode: 'simplified' | 'traditional') {
    const pairs: Record<string, string> = mode === 'simplified'
      ? { '後':'后','發':'发','現':'现','說':'说','這':'这','個':'个','們':'们','為':'为','與':'与','會':'会','學':'学','書':'书','寫':'写','體':'体','簡':'简','轉':'转','換':'换','詞':'词','語':'语','開':'开','關':'关','進':'进','還':'还','時':'时','間':'间','長':'长','點':'点','頭':'头','裡':'里','臺':'台','灣':'湾','國':'国','萬':'万','億':'亿','無':'无','對':'对','過':'过','從':'从','來':'来','東':'东','門':'门','問':'问','題':'题','實':'实','線':'线','網':'网','頁':'页','讀':'读','閱':'阅','聽':'听','見':'见','讓':'让','動':'动','靜':'静','記':'记','錄':'录','標':'标','準':'准','確':'确','選':'选','擇':'择','處':'处','輸':'输','儲':'储','檔':'档','刪':'删','復':'复','貼':'贴','編':'编','輯':'辑','創':'创','設':'设','係':'系','組':'组','織':'织','場':'场','節':'节','構':'构','圖':'图','畫':'画','順':'顺','結':'结','變':'变','沒':'没','錯':'错','應':'应','該':'该','當':'当','總':'总','數':'数','據':'据','邊':'边','樣':'样' }
      : { '后':'後','发':'發','现':'現','说':'說','这':'這','个':'個','们':'們','为':'為','与':'與','会':'會','学':'學','书':'書','写':'寫','体':'體','简':'簡','转':'轉','换':'換','词':'詞','语':'語','开':'開','关':'關','进':'進','还':'還','时':'時','间':'間','长':'長','点':'點','头':'頭','里':'裡','台':'臺','湾':'灣','国':'國','万':'萬','亿':'億','无':'無','对':'對','过':'過','从':'從','来':'來','东':'東','门':'門','问':'問','题':'題','实':'實','线':'線','网':'網','页':'頁','读':'讀','阅':'閱','听':'聽','见':'見','让':'讓','动':'動','静':'靜','记':'記','录':'錄','标':'標','准':'準','确':'確','选':'選','择':'擇','处':'處','输':'輸','储':'儲','档':'檔','删':'刪','复':'復','贴':'貼','编':'編','辑':'輯','创':'創','设':'設','系':'係','组':'組','织':'織','场':'場','节':'節','构':'構','图':'圖','画':'畫','顺':'順','结':'結','变':'變','没':'沒','错':'錯','应':'應','该':'該','当':'當','总':'總','数':'數','据':'據','边':'邊','样':'樣' };
    const convertText = (value: string) => Array.from(value).map((char) => pairs[char] ?? char).join('');
    const convertedPlainText = convertText(draft);
    // Transform only Lexical text-node values; keep paragraph, line-break and formatting nodes intact.
    try {
      const state = JSON.parse(draftEditorState || '{}') as Record<string, unknown>;
      if (state && typeof state === 'object' && state.root) {
        const transform = (node: unknown): unknown => {
          if (Array.isArray(node)) return node.map(transform);
          if (!node || typeof node !== 'object') return node;
          const next: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
            next[key] = key === 'text' && typeof value === 'string' ? convertText(value) : transform(value);
          }
          return next;
        };
        const convertedState = JSON.stringify(transform(state));
        latestDraft.current = convertedPlainText; latestEditorState.current = convertedState;
        setDraft(convertedPlainText); setDraftEditorState(convertedState);
        setEditorGeneration((value) => value + 1);
      } else replaceManuscriptText(convertedPlainText);
    } catch { replaceManuscriptText(convertedPlainText); }
    setMessage(mode === 'simplified' ? '已轉為簡體，原有段落與換行均已保留。' : '已轉為繁體，原有段落與換行均已保留。');
  }

  const confirmDialog = confirmRequest && (
    <div className="confirm-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirmRequest(null); }}>
      <section className="confirm-dialog" role="alertdialog" aria-modal="true" aria-label="請確認">
        <p>{confirmRequest.message}</p>
        {confirmRequest.inputValue !== null && (
          <input autoFocus aria-label="輸入內容" value={confirmInput}
            onChange={(event) => setConfirmInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { const action = confirmRequest.action; const value = confirmInput; setConfirmRequest(null); void action(value); } }} />
        )}
        <div className="confirm-actions">
          {!confirmRequest.hideCancel && <button type="button" className="confirm-cancel" autoFocus={confirmRequest.inputValue === null} onClick={() => setConfirmRequest(null)}>取消</button>}
          <button type="button" className={confirmRequest.danger ? 'confirm-ok danger' : 'confirm-ok'}
            onClick={() => { const action = confirmRequest.action; const value = confirmInput; setConfirmRequest(null); void action(value); }}>
            {confirmRequest.confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );

  if (isAdminPage) return <AdminPage />;

  if (activeProject && activeSection) {
    return (
      <main className={`writing-app${readingMode ? ' reading-mode' : ''}${focusMode ? ' focus-mode' : ''}${showFocusChapters ? ' show-focus-chapters' : ''}${chaptersMenuOpen ? ' chapters-menu-open' : ''}`}><ChristmasSnow />
        <header className="writing-header">
          <button className="quiet-button works-menu-trigger" aria-label="開啟我的作品選單" aria-expanded={worksMenuOpen} onClick={() => { void refreshProjects(); setWorksMenuOpen(true); }}><span aria-hidden="true">☰</span><span>我的作品</span></button>
          <button type="button" className="quiet-button chapter-menu-trigger" aria-label="開啟章節選單" aria-expanded={chaptersMenuOpen} onClick={() => setChaptersMenuOpen(true)}><span aria-hidden="true">☰</span><span>章節</span></button>
          <button className="quiet-button writing-home-button" onClick={() => { void saveNow().finally(() => { writeEditorLocation(undefined, undefined, true); setActiveProject(null); setActiveSection(null); setDocument(null); setWorksMenuOpen(false); leaveFocusMode(); setShowFocusChapters(false); setToolPanel(null); setSnapshotOpen(false); }); }}>回首頁</button>
          <div className="writing-heading"><strong>{activeProject.title}</strong><span>{activeSection.title}</span></div>
          <div className="writing-actions"><button className="gear-button" aria-label="更多工具與設定" onClick={() => setToolPanel('settings')}>⚙</button><button className="header-info-link" onClick={() => setAboutOpen(true)}>關於雲朵手稿</button></div>
        </header>
        {focusMode && <nav className="focus-toolbar" aria-label="專注寫作工具列">
          <button type="button" className="focus-tool" aria-pressed={showFocusChapters} onClick={() => setShowFocusChapters((value) => !value)}>{showFocusChapters ? '收起章節' : '章節'}</button>
          <span className="focus-toolbar-title">{activeSection.title}</span>
          <span className={`focus-save ${saveState}`} role="status">{saveState === 'saving' ? '儲存中' : saveState === 'error' ? '儲存失敗' : '已儲存'}</span>
          <button type="button" className="focus-tool" onClick={() => void saveNow()}>儲存</button>
          <button type="button" className="focus-tool primary" onClick={() => void makeSnapshot()}>建立快照</button>
          <button type="button" className="focus-tool" onClick={leaveFocusMode}>退出</button>
        </nav>}
        {chaptersMenuOpen && <button type="button" className="chapter-menu-backdrop" aria-label="關閉章節選單" onClick={() => setChaptersMenuOpen(false)} />}
        {worksMenuOpen && <div className="works-menu-layer">
          <button className="works-menu-backdrop" aria-label="關閉作品選單" onClick={() => setWorksMenuOpen(false)} />
          <aside className="works-menu-drawer" aria-label="作品選單">
            <div className="works-menu-heading"><strong>我的作品</strong><button className="quiet-button" aria-label="關閉作品選單" onClick={() => setWorksMenuOpen(false)}>×</button></div>
            <div className="works-search"><span aria-hidden="true">⌕</span><input type="text" inputMode="search" aria-label="搜尋作品名稱" placeholder="搜尋作品名稱…" value={worksSearch} onChange={(event) => setWorksSearch(event.target.value)} /><button type="button" aria-label="清除搜尋" title="清除搜尋" onClick={() => setWorksSearch('')} disabled={!worksSearch}>×</button></div>
            <div className="works-menu-current"><small>目前正在寫作</small><strong>{activeProject.title}</strong><span>{activeSection.title}</span></div>
            <div className="works-menu-list">
              {!ready ? <p className="empty-state">讀取中…</p> : projects.length === 0 ? <p className="empty-state">尚無作品</p> : filteredWorks.length === 0 ? <p className="empty-state">找不到符合的作品</p> : filteredWorks.map((project) =>
                <div className="works-menu-entry" key={project.id}><button className={project.id === activeProject.id ? 'works-menu-item active' : 'works-menu-item'} onClick={() => { setWorksMenuOpen(false); if (project.id !== activeProject.id) void openProject(project); }}>
                  <span>{project.title}</span><small>{project.id === activeProject.id ? '目前作品' : '繼續寫作 →'}</small>
                </button><button className="works-menu-rename" aria-label={'修改書名 ' + project.title} onClick={() => void renameProject(project)}>改名</button><button className="works-menu-delete" aria-label={'刪除作品 ' + project.title} onClick={() => void deleteProject(project)}>刪除</button></div>
              )}
            </div>
            <button className="works-menu-create" onClick={() => { setWorksMenuOpen(false); writeEditorLocation(undefined, undefined, true); setActiveProject(null); setActiveSection(null); setDocument(null); void refreshProjects(); }}>＋ 新增／管理作品</button>
          </aside>
        </div>}
        {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
        <div className="writing-layout">
          <aside className="chapter-rail" aria-label="章節列表">
            <div className="rail-heading"><span>章節</span><span>{sections.length}</span><button type="button" className="chapter-menu-close" aria-label="關閉章節選單" onClick={() => setChaptersMenuOpen(false)}>×</button></div>
            <nav>{sections.map((section, index) => (
              <div className="chapter-row" key={section.id}><button className={section.id === activeSection.id ? 'chapter-link active' : 'chapter-link'} onClick={() => { setChaptersMenuOpen(false); void openSection(section); }}><small>{String(index + 1).padStart(2, '0')}</small><span>{section.title}</span></button><button className="delete-inline" aria-label="刪除章節" onClick={() => void deleteSection(section)}>×</button></div>
            ))}</nav>
            <form className="add-chapter" onSubmit={(event) => { event.preventDefault(); void addChapter(); }}>
              <input aria-label="新章節名稱" value={chapterTitle} onChange={(event) => setChapterTitle(event.target.value)} placeholder="新章節名稱" />
              <button type="submit" aria-label="新增章節">＋</button>
            </form>
          </aside>
          <section className="manuscript" aria-label="正文編輯區">
            <div className="manuscript-topline"><div className="manuscript-writing-meta"><span>{readingMode ? '閱讀模式' : '正在寫作'}</span><span className="manuscript-counts">字數 {wordCount.toLocaleString()} · 字元 {characterCount.toLocaleString()}</span></div><span className={`save-indicator ${saveState}`}>{saveState === 'saving' ? '自動儲存中…' : saveState === 'error' ? '自動儲存失敗，請重試' : '已自動儲存'}</span></div>
            <nav className="writing-tool-row" aria-label="寫作工具"><button onClick={() => setToolPanel('convert')}>簡繁體轉換</button><button onClick={() => openTool('outline')}>大綱</button><button onClick={() => openTool('vocabulary')}>詞彙</button><button onClick={() => askConfirm('確定清空目前章節的全部正文？此操作無法直接復原。', () => replaceManuscriptText(''), { confirmLabel: '清空', danger: true })}>清空文字</button><button onClick={() => openTool('ai')}>AI 助手</button><button onClick={() => openTool('goal')}>每日目標</button><button onClick={() => setToolPanel('font')}>字型</button><button onClick={() => openTool('spacing')}>段落間距</button><button className={readingMode ? 'selected' : ''} onClick={() => setReadingMode((value) => !value)}>{readingMode ? '退出閱讀' : '閱讀模式'}</button></nav>
            <input className="chapter-title-input" aria-label="章節標題" readOnly={readingMode} value={activeSection.title} onChange={async (event) => {
              const title = event.target.value;
              setActiveSection((section) => section ? { ...section, title } : section);
              setSections((items) => items.map((section) => section.id === activeSection.id ? { ...section, title } : section));
              await database.sections.update(activeSection.id, { title, updatedAt: now() });
            }} />
            <ManuscriptEditor
              key={`${document?.id ?? activeSection.id}-${editorGeneration}`}
              value={draftEditorState || draft}
              onChange={(plainText, serializedState) => {
                if (statsDocumentRef.current === document?.id) {
                  const added = Math.max(0, countCharacters(plainText) - countCharacters(statsDraftRef.current));
                  if (added > 0) { recordWriting(added); reportStat('write'); }
                }
                statsDraftRef.current = plainText;
                setDraft(plainText);
                setDraftEditorState(serializedState);
              }}
              placeholder="從第一句開始。不必急著寫好，先讓故事往前走。"
              readOnly={readingMode} fontFamily={fontFamily} fontSize={fontSize} lineHeight={lineHeight} paragraphSpacing={paragraphSpacing}
              onRegisterFormat={(handler) => { formatHandler.current = handler; }}
            />
            <div className="manuscript-status"><span>{message || '內容會自動儲存至目前裝置的瀏覽器'}</span><span>請定期匯出備份</span></div>
          </section>
        </div>
        {toolPanel && <div className="tool-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) setToolPanel(null); }}>
          <section className="tool-panel" role="dialog" aria-modal="true" aria-label="寫作工具">
            <header className="tool-panel-header"><strong>{({settings:'更多工具',trash:'稿子回收桶','break-settings':'寫作休息','speech-settings':'語音朗讀',convert:'簡繁體轉換',outline:'作品大綱',vocabulary:'詞彙庫',ai:'AI 助手',goal:'每日目標',font:'字型設定',spacing:'段落間距設定'} as Record<string,string>)[toolPanel] ?? '寫作工具'}</strong><button className="quiet-button" onClick={() => setToolPanel(null)}>關閉</button></header>
            {toolPanel === 'settings' && <div className="settings-content">
              {(message || libraryNotice) && <p className="library-notice" role="status">{message || libraryNotice}</p>}
              <div className="settings-group"><strong>編輯工具</strong><div className="settings-grid">
                <button onClick={() => { setToolPanel(null); void openSnapshotHistory(); }}>版本紀錄</button>
                <button onClick={() => { toggleFocusMode(); setToolPanel(null); }}>{focusMode ? '退出專注模式' : '專注模式'}</button>
                <button onClick={() => openTool('break-settings')}>寫作休息</button>
                <button onClick={() => openTool('speech-settings')}>語音朗讀</button>
              </div></div>
              <div className="settings-group"><strong>備份與匯出</strong><div className="settings-grid"><label className="settings-import">匯入 TXT／EPUB<input type="file" accept=".txt,text/plain,.epub,application/epub+zip" onChange={(event) => void handleDocumentImport(event)} /></label><button onClick={() => void exportCurrentBook('epub')}>匯出本書 EPUB</button><button onClick={() => void exportCurrentBook('txt')}>匯出本書 TXT</button><button onClick={() => void downloadAllBackup()}>匯出備份 JSON（全部作品）</button><button onClick={() => { void refreshTrash(); setToolPanel('trash'); }}>稿子回收桶</button><label className="settings-import">還原備份<input type="file" accept=".json,application/json,text/json" onChange={(event) => void handleBackupImport(event)} /></label></div><small>還原會建立完整副本，保留正文格式、章節、設定資料、版本紀錄及回收桶狀態；不覆蓋現有作品。</small><small>作品預設只保存在目前裝置的瀏覽器中；更換裝置或清除網站資料前，請先匯出 JSON 備份。</small></div>
            </div>}
            {toolPanel === 'trash' && <div className="tool-content trash-content">
              <p>刪除的作品與章節會先移到這裡。還原後會回到原本作品；永久刪除後便無法復原。</p>
              <div className="trash-group"><strong>已刪除的作品</strong>
                {trashProjects.length === 0 ? <small>目前沒有已刪除的作品。</small> : <ul className="trash-list">{trashProjects.map((project) => <li key={project.id}><div><strong>{project.title}</strong><small>刪除於 {new Date(project.deletedAt ?? project.updatedAt).toLocaleString()}</small></div><div className="trash-actions"><button onClick={() => void restoreProject(project)}>還原</button><button className="trash-danger" onClick={() => void permanentlyDeleteProject(project)}>永久刪除</button></div></li>)}</ul>}
              </div>
              <div className="trash-group"><strong>已刪除的章節</strong>
                {trashSections.length === 0 ? <small>目前沒有已刪除的章節。</small> : <ul className="trash-list">{trashSections.map(({section,projectTitle}) => <li key={section.id}><div><strong>{section.title}</strong><small>{projectTitle} · 刪除於 {new Date(section.deletedAt ?? section.updatedAt).toLocaleString()}</small></div><div className="trash-actions"><button onClick={() => void restoreTrashedSection(section)}>還原</button><button className="trash-danger" onClick={() => void permanentlyDeleteSection(section)}>永久刪除</button></div></li>)}</ul>}
              </div>
              <button type="button" onClick={() => void refreshTrash()}>重新整理回收桶</button>
            </div>}
            {toolPanel === 'break-settings' && <div className="tool-content">
              <label className="settings-check"><input type="checkbox" checked={breakEnabled} onChange={(event) => { const enabled = event.target.checked; setBreakEnabled(enabled); saveToolPreference('break-reminder', { enabled, minutes: breakMinutes }); }} /> 開啟定時休息提醒</label>
              <label>提醒間隔</label><select value={breakMinutes} onChange={(event) => { const minutes = Number(event.target.value); setBreakMinutes(minutes); saveToolPreference('break-reminder', { enabled: breakEnabled, minutes }); }}>
                <option value={15}>15 分鐘</option><option value={20}>20 分鐘</option><option value={25}>25 分鐘</option><option value={30}>30 分鐘</option><option value={45}>45 分鐘</option><option value={60}>60 分鐘</option>
              </select>
              <small>開啟後，寫作頁每隔指定時間會顯示休息提醒。</small>
            </div>}
            {toolPanel === 'speech-settings' && <div className="tool-content speech-settings-content">
              {speechHintVisible && <div className="speech-hint" role="note"><span>朗讀提示：點擊「朗讀目前章節」聆聽時，可以將此小視窗關閉。</span><button type="button" className="speech-hint-close" aria-label="關閉提示" onClick={() => setSpeechHintVisible(false)}>×</button></div>}
              <label>朗讀速度：{speechRate.toFixed(1)} 倍</label><input type="range" min="0.8" max="1.5" step="0.1" value={speechRate} onChange={(event) => { const rate = Number(event.target.value); setSpeechRate(rate); saveToolPreference('speech-rate', rate); }} />
              <div className="settings-grid"><button onClick={startSpeech}>朗讀目前章節</button><button onClick={toggleSpeechPause} disabled={speechStatus === 'idle'}>{speechStatus === 'paused' ? '繼續朗讀' : '暫停朗讀'}</button><button onClick={stopSpeech} disabled={speechStatus === 'idle'}>停止朗讀</button><div className="speech-voice-slot" role="group" aria-label="選擇朗讀聲音"><span>朗讀聲音</span><div className="speech-gender-buttons"><button type="button" className={speechGender === 'female' ? 'selected' : ''} aria-pressed={speechGender === 'female'} onClick={() => setSpeechGender('female')}>女聲</button><button type="button" className={speechGender === 'male' ? 'selected' : ''} aria-pressed={speechGender === 'male'} onClick={() => setSpeechGender('male')}>男聲</button></div><button type="button" className="speech-preview-button" onClick={previewSpeechVoice} disabled={speechStatus !== 'idle'}>試聽聲音</button></div></div>
              <small>使用裝置／瀏覽器提供的語音，不會上傳章節文字。男女聲選項會依可用語音名稱嘗試配對；若裝置沒有相應聲音，會使用可用的繁體中文語音。</small>
              <small>{speechVoices.length ? `目前偵測到 ${speechVoices.length} 種語音。` : '正在偵測裝置可用語音；語音清單可能需要稍候載入。'}</small>
            </div>}
            {toolPanel === 'convert' && <div className="tool-content"><p>轉換目前章節全文。轉換後可使用版本紀錄還原。</p><div className="tool-actions"><button onClick={() => { convertChinese('traditional'); setToolPanel(null); }}>轉為繁體</button><button onClick={() => { convertChinese('simplified'); setToolPanel(null); }}>轉為簡體</button></div><small>內建常用字對照，部分異體字、詞彙及專有名詞請自行校對。</small></div>}
            {toolPanel === 'outline' && <div className="tool-content"><label>本作品大綱／故事概要</label><textarea rows={9} value={outlineText} onChange={(event) => setOutlineText(event.target.value)} placeholder="記錄故事主線、核心衝突與結局方向…" /><button onClick={() => { saveToolPreference('outline', outlineText); setToolPanel(null); setMessage('大綱已儲存。'); }}>儲存大綱</button></div>}
            {toolPanel === 'vocabulary' && <div className="tool-content"><p>記錄作品專有名詞、人名、地名與自訂用語。</p><div className="tool-inline"><input value={vocabularyDraft} onChange={(event) => setVocabularyDraft(event.target.value)} placeholder="輸入詞彙" /><button onClick={() => { const next = [...vocabulary, vocabularyDraft.trim()].filter(Boolean); setVocabulary(next); saveToolPreference('vocabulary', next); setVocabularyDraft(''); }}>新增</button></div><ul className="vocabulary-list">{vocabulary.map((word, index) => <li key={index}><span>{word}</span><button onClick={() => { const next = vocabulary.filter((_, i) => i !== index); setVocabulary(next); saveToolPreference('vocabulary', next); }}>移除</button></li>)}</ul></div>}
            {toolPanel === 'ai' && <div className="tool-content ai-assistant-content">
              <p className="ai-privacy-warning" role="note">⚠ 提醒：按下「送出給 AI」後，輸入內容（包含自動帶入的目前章節文字）會離開這台裝置，送往外部 AI 服務（預設為 Vexa，或你自訂的 API 網址）處理，不再只保存在本機。請勿送出不想外傳的內容。</p>
              <p>預設使用 Vexa 免費 AI 服務，不需要 API Key。服務可能有流量限制，免費額度與可用性依服務狀態而異；也可自行更換相容服務。</p>
              <label>API 網址</label><input value={aiEndpoint} onChange={(event) => setAiEndpoint(event.target.value)} placeholder="https://vexa-ai.pages.dev/chat" />
              <label>API Key（選填）</label><input type="password" autoComplete="off" value={aiApiKey} onChange={(event) => setAiApiKey(event.target.value)} placeholder="預設免 Key；使用其他服務時才需要填寫" />
              <label>模型名稱</label><input value={aiModel} onChange={(event) => setAiModel(event.target.value)} placeholder="預設 vexa" />
              <label>系統指令／提示框架</label><textarea rows={4} value={aiPrompt} onChange={(event) => setAiPrompt(event.target.value)} placeholder="設定 AI 的角色、語氣與處理規則…" />
              <label>輸入內容／任務</label><textarea rows={8} value={aiInput} onChange={(event) => setAiInput(event.target.value)} placeholder="貼上要續寫、潤稿、分析或整理的內容…" />
              <label>輸出上限：{aiOutputLimit.toLocaleString()} tokens</label><select value={aiOutputLimit} onChange={(event) => setAiOutputLimit(Number(event.target.value))}><option value={1200}>1,200</option><option value={2000}>2,000</option><option value={3000}>3,000</option><option value={4000}>4,000</option><option value={5000}>5,000</option></select>
              <div className="tool-actions"><button onClick={saveAiConfig}>儲存設定</button><button disabled={aiBusy} onClick={() => void runAiAssistant()}>{aiBusy ? 'AI 生成中…' : '送出給 AI'}</button></div>
              <label>AI 結果</label><textarea className="ai-result" rows={10} readOnly value={aiOutput} placeholder="AI 回覆會顯示在這裡，可自行複製後貼回正文。" />
              {aiOutput && <div className="tool-actions"><button onClick={() => { void navigator.clipboard?.writeText(aiOutput); setMessage('AI 結果已複製。'); }}>複製結果</button><button onClick={() => { replaceManuscriptText(aiOutput); setToolPanel(null); setMessage('已將 AI 結果放入正文，請確認後儲存。'); }}>以結果取代正文</button></div>}
              <small>輸出上限是 token 參數，不等於保證中文字數；Vexa 免費服務可能依 IP 流量限制，未公布固定每日次數或字數額度。實際可用長度與服務穩定性依供應商及模型決定。預設 Vexa 使用免 Key 串流格式；自訂服務需支援相容的 SSE Chat 格式。</small>
            </div>}
            {toolPanel === 'goal' && <div className="tool-content writing-stats-panel">
              <section className="stats-today"><div><span>今日新增字數</span><strong>{todayWritingCount.toLocaleString()}</strong></div><div><span>每日目標</span><strong>{writingStats.goal.toLocaleString()}</strong></div><div className="goal-progress"><strong>{Math.min(100, Math.round(todayWritingCount / Math.max(1, writingStats.goal) * 100))}%</strong><div><i style={{width: Math.min(100, todayWritingCount / Math.max(1, writingStats.goal) * 100) + '%'}} /></div><small>{todayWritingCount >= writingStats.goal ? '今日目標已達成，做得好！' : `距離目標還差 ${(writingStats.goal - todayWritingCount).toLocaleString()} 字`}</small></div></section>
              <label>每日字數目標</label><input type="number" min="1" max="100000" value={dailyGoal} onChange={(event) => setDailyGoal(Math.max(1, Math.min(100000, Number(event.target.value) || 1)))} />
              <label className="stats-check"><input type="checkbox" checked={writingStats.reminderEnabled} onChange={(event) => setWritingStats((value) => ({...value, reminderEnabled:event.target.checked}))} /> 啟用每日寫作提醒</label>
              <label>每日提醒時間</label><input type="time" value={writingStats.reminderTime} onChange={(event) => setWritingStats((value) => ({...value, reminderTime:event.target.value}))} />
              <small>提醒只會在網站保持開啟時顯示；瀏覽器關閉或裝置休眠時不會在背景推播。每日統計依裝置當地時間於 00:00 自動切換新的一天。</small>
              <button onClick={() => { const next = {...writingStats, goal:dailyGoal, goalConfigured:true}; setWritingStats(next); try { window.localStorage.setItem(`cloud-manuscript:${activeProject?.id ?? 'global'}:writing-stats`, JSON.stringify(next)); } catch { setMessage('無法儲存每日目標設定。'); return; } saveToolPreference('goal', dailyGoal); setToolPanel(null); setMessage('每日目標與提醒設定已儲存。'); }}>儲存目標與提醒</button>
              <div className="stats-summary"><h4>寫作統計</h4><div className="stats-grid"><div><span>本週新增</span><strong>{weekWritingCount.toLocaleString()}</strong></div><div><span>本月新增</span><strong>{monthWritingCount.toLocaleString()}</strong></div><div><span>連續寫作</span><strong>{writingStreak} 天</strong></div></div></div>
              <div className="stats-summary"><h4>近七日紀錄</h4><div className="stats-bars">{recentKeys.map((key) => <div className="stats-bar-item" key={key}><span>{key.slice(5)}</span><i><b style={{height:`${Math.min(100, (writingStats.daily[key] || 0) / Math.max(1, ...recentKeys.map((day) => writingStats.daily[day] || 0)) * 100)}%`}} /></i><strong>{(writingStats.daily[key] || 0).toLocaleString()}</strong></div>)}</div></div>
            </div>}
            {toolPanel === 'spacing' && <div className="tool-content spacing-settings">
              <p>調整目前作品的正文行距與段落間距，只改變畫面排版，不會插入或刪除正文空行。</p>
              <label>行距：{lineHeight.toFixed(2)} 倍</label>
              <input type="range" min="1.3" max="2.2" step="0.05" value={lineHeight} onChange={(event) => { const next = Number(event.target.value); setLineHeight(next); saveToolPreference('spacing', {lineHeight:next,paragraphSpacing}); }} />
              <label>段落間距：{paragraphSpacing.toFixed(2)} em</label>
              <input type="range" min="0" max="1.5" step="0.05" value={paragraphSpacing} onChange={(event) => { const next = Number(event.target.value); setParagraphSpacing(next); saveToolPreference('spacing', {lineHeight,paragraphSpacing:next}); }} />
              <div className="tool-actions"><button onClick={() => { setLineHeight(1.8); setParagraphSpacing(0.7); saveToolPreference('spacing', {lineHeight:1.8,paragraphSpacing:0.7}); }}>恢復預設</button><button onClick={() => setToolPanel(null)}>完成</button></div>
              <small>設定會依作品分別保存，手機與電腦使用同一瀏覽器時會沿用相同設定。</small>
            </div>}
            {toolPanel === 'font' && <div className="tool-content"><div className="font-format-group"><strong>文字格式</strong><div className="font-format-tools"><button type="button" className="font-format-button" aria-label="套用粗體" title="粗體" onMouseDown={(event) => event.preventDefault()} onClick={() => formatHandler.current?.('bold')}><strong>B</strong></button><button type="button" className="font-format-button" aria-label="套用斜體" title="斜體" onMouseDown={(event) => event.preventDefault()} onClick={() => formatHandler.current?.('italic')}><em>I</em></button><button type="button" className="font-format-button" aria-label="套用底線" title="底線" onMouseDown={(event) => event.preventDefault()} onClick={() => formatHandler.current?.('underline')}><u>U</u></button><button type="button" className="font-format-button" aria-label="套用刪除線" title="刪除線" onMouseDown={(event) => event.preventDefault()} onClick={() => formatHandler.current?.('strikethrough')}><s>S</s></button></div></div><label>字型</label><select value={fontFamily} onChange={(event) => { const next = event.target.value; setFontFamily(next); saveToolPreference('font', {fontFamily:next,fontSize}); }}><option value="inherit">系統預設</option><option value="'Noto Serif TC', serif">明體／襯線</option><option value="'Noto Sans TC', sans-serif">黑體／無襯線</option><option value="serif">Serif</option><option value="sans-serif">Sans-serif</option><option value="monospace">等寬字</option></select><label>字級：{fontSize}px</label><input type="range" min="14" max="28" value={fontSize} onChange={(event) => { const next = Number(event.target.value); setFontSize(next); saveToolPreference('font', {fontFamily,fontSize:next}); }} /><button onClick={() => { saveToolPreference('font', {fontFamily,fontSize}); setToolPanel(null); }}>套用字型</button></div>}
          </section></div>}
        {snapshotOpen && <div className="snapshot-overlay">
          <section className="snapshot-panel" role="dialog" aria-modal="true" aria-labelledby="snapshot-heading">
            <header className="snapshot-panel-header">
              <div><strong id="snapshot-heading">版本紀錄</strong><small>目前章節的手動快照</small></div>
              <div className="snapshot-header-actions">
                <button type="button" className="snapshot-create" onClick={() => void makeSnapshot()}>建立快照</button>
                <button className="quiet-button" onClick={() => setSnapshotOpen(false)}>關閉</button>
              </div>
            </header>
            {snapshotHistory.length === 0 ? <div className="snapshot-empty"><p>還沒有手動快照。建立一份，保存目前版本，之後可以隨時還原。</p><button type="button" className="snapshot-create" onClick={() => void makeSnapshot()}>建立快照</button></div> :
              <ul className="snapshot-list">{snapshotHistory.map((snapshot) => <li key={snapshot.id}>
                <div><strong>{snapshot.label}</strong><small>版本 {snapshot.revision} · {countWords(snapshot.plainText).toLocaleString()} 字</small></div>
                <button onClick={() => void restoreSnapshot(snapshot)}>還原</button>
              </li>)}</ul>}
          </section>
        </div>}
        {readingMode && <button type="button" className="reading-exit" onClick={() => setReadingMode(false)}>退出閱讀</button>}
        <BackToTopButton />
        {confirmDialog}
      </main>
    );
  }

  return (
    <main className="app-shell"><ChristmasSnow />
      <header className="app-header"><button className="quiet-button works-menu-trigger" aria-label="開啟作品選單" aria-expanded={worksMenuOpen} onClick={() => { void refreshProjects(); setWorksMenuOpen(true); }}><span aria-hidden="true">☰</span><span>作品</span></button><a className="wordmark" href={import.meta.env.BASE_URL} aria-label="雲朵手稿首頁">雲朵手稿</a><span className="header-note">故事，從這裡慢慢成形。</span><button className="theme-toggle" onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}>{theme === "dark" ? "☀ 日間" : "☾ 夜間"}</button><button className="header-info-link" onClick={() => setAboutOpen(true)}>關於雲朵手稿</button></header>
      {worksMenuOpen && <div className="works-menu-layer"><button className="works-menu-backdrop" aria-label="關閉作品選單" onClick={() => setWorksMenuOpen(false)} /><aside className="works-menu-drawer" aria-label="作品選單"><div className="works-menu-heading"><strong>我的作品</strong><button className="quiet-button" aria-label="關閉作品選單" onClick={() => setWorksMenuOpen(false)}>×</button></div><div className="works-search"><span aria-hidden="true">⌕</span><input type="text" inputMode="search" aria-label="搜尋作品名稱" placeholder="搜尋作品名稱…" value={worksSearch} onChange={(event) => setWorksSearch(event.target.value)} /><button type="button" aria-label="清除搜尋" title="清除搜尋" onClick={() => setWorksSearch('')} disabled={!worksSearch}>×</button></div><div className="works-menu-list">{!ready ? <p className="empty-state">讀取中…</p> : projects.length === 0 ? <p className="empty-state">尚無作品</p> : filteredWorks.length === 0 ? <p className="empty-state">找不到符合的作品</p> : filteredWorks.map((project) => <div className="works-menu-entry" key={project.id}><button className="works-menu-item" onClick={() => { setWorksMenuOpen(false); void openProject(project); }}><span>{project.title}</span><small>繼續寫作 →</small></button><button className="works-menu-rename" aria-label={'修改書名 ' + project.title} onClick={() => void renameProject(project)}>改名</button><button className="works-menu-delete" aria-label={'刪除作品 ' + project.title} onClick={() => void deleteProject(project)}>刪除</button></div>)}</div><button className="works-menu-create" onClick={() => setWorksMenuOpen(false)}>＋ 建立新作品（在首頁）</button></aside></div>}
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
      <section className="desk desk-redesigned" aria-labelledby="desk-title">
        <div className="desk-hero">
          <p className="eyebrow">YOUR WRITING DESK <span aria-hidden="true">—</span></p>
          <div className="hero-ornament" aria-hidden="true"><span className="hero-cloud">☁</span><span className="hero-feather">✧</span><span className="hero-glow" /></div>
          <h1 id="desk-title">回到你的故事。</h1>
          <p className="intro-copy">每個故事都有自己的節奏。選擇一部作品，繼續寫下去；<br className="desktop-break" />或從一個新想法開始。</p>
        </div>
        {ready && projects.length > 0 && (
          <section className="creation-card recent-works" aria-labelledby="recent-heading">
            <div className="creation-heading"><span className="creation-heading-icon" aria-hidden="true">▤</span><div><h2 id="recent-heading">最近作品</h2><p>點一部作品，直接繼續寫下去</p></div></div>
            <ul className="recent-works-list">
              {projects.slice(0, 5).map((project) => (
                <li key={project.id}>
                  <button type="button" className="recent-work-item" onClick={() => void openProject(project)}>
                    <span className="recent-work-title">{project.title}</span>
                    <small>{project.lengthType === 'long' ? '長篇' : project.lengthType === 'medium' ? '中篇' : '短篇'} · {new Date(project.updatedAt).toLocaleDateString('zh-TW')} 更新</small>
                    <span className="recent-work-go">繼續寫作 →</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="creation-card type-card" aria-labelledby="type-heading">
          <div className="creation-heading"><span className="creation-heading-icon" aria-hidden="true">▱</span><div><h2 id="type-heading">選擇作品類型</h2><p>依照你的創作需求，開始新的篇章</p></div></div>
          <div className="type-options" role="group" aria-label="作品類型">
            <button type="button" className={newProjectType === 'long' ? 'type-option active' : 'type-option'} aria-pressed={newProjectType === 'long'} onClick={() => setNewProjectType('long')}>
              <span className="type-icon" aria-hidden="true">▤</span><strong>長篇</strong><small>完整故事・大篇幅</small>
            </button>
            <button type="button" className={newProjectType === 'medium' ? 'type-option active' : 'type-option'} aria-pressed={newProjectType === 'medium'} onClick={() => setNewProjectType('medium')}>
              <span className="type-icon" aria-hidden="true">▣</span><strong>中篇</strong><small>完整劇情・中等篇幅</small>
            </button>
            <button type="button" className={newProjectType === 'short' ? 'type-option active' : 'type-option'} aria-pressed={newProjectType === 'short'} onClick={() => setNewProjectType('short')}>
              <span className="type-icon feather-icon" aria-hidden="true">✦</span><strong>短篇</strong><small>靈感片段・簡短故事</small>
            </button>
          </div>
        </section>
        <form className="new-project creation-card" onSubmit={(event) => { event.preventDefault(); void createProject(); }}>
          <div className="creation-heading"><span className="creation-heading-icon" aria-hidden="true">✎</span><div><h2>開始一個新的故事</h2><p>輸入作品名稱，讓靈感有個起點</p></div></div>
          <div className="create-row"><input id="project-title" aria-label="作品名稱" value={newProjectTitle} onChange={(event) => setNewProjectTitle(event.target.value)} placeholder="✧  輸入作品名稱" maxLength={100} /><button type="submit" disabled={!newProjectTitle.trim()}><span aria-hidden="true">▣</span> 建立作品 <span className="create-arrow" aria-hidden="true">›</span></button></div>
        </form>
        <section className="creative-nudge" aria-label="寫作靈感">
          <div className="nudge-copy"><span className="nudge-icon" aria-hidden="true">✦</span><div><h2>靈感角落</h2><p aria-live="polite">「{['如果某天醒來，所有人都忘記了一段共同的記憶……','那封遲到了十年的信，終於在雨天抵達。','城市最安靜的角落，藏著一個不為人知的約定。','當最後一盞燈熄滅時，故事才真正開始。'][inspirationIndex]}」</p></div></div>
          <button type="button" className="inspiration-refresh" onClick={() => setInspirationIndex((value) => (value + 1) % 4)}>換個靈感 <span aria-hidden="true">↻</span></button>
        </section>
        {libraryNotice && <p className="library-notice" role="status">{libraryNotice}</p>}
        <p className="desk-signoff"><span>✦</span> 寫下第一個字，讓故事開始流動 <span>✦</span></p>
      </section>
      <footer className="app-footer">作品預設保存在這台裝置。你的故事，由你掌握。</footer>
      {confirmDialog}
    </main>
  );
}
