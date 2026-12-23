// Cloudflare Pages Function: 網站內建反饋表單
// 需要在 Cloudflare Pages 專案設定：
//   1. D1 資料庫綁定，變數名稱 DB
//   2. 環境變數 ADMIN_PASSWORD（管理員查看／刪除反饋用，不要寫進程式碼）
interface FeedbackEnv {
  DB?: any;
  ADMIN_PASSWORD?: string;
}

const CATEGORIES = ['使用問題', '功能建議', '錯誤回報', '其他'];
const MAX_PER_HOUR = 5;
// 反饋保留 90 天，超過自動清掉，避免資料庫堆垃圾（站長 2026-12-23 定案）
const RETENTION_DAYS = 90;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function ensureTable(db: any) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      ip_hash TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`,
  ).run();
}

// 順手清理：有人送反饋或站長查看時，刪掉超過保留期限的舊反饋，不需另外設定時器
async function cleanupOld(db: any) {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.prepare('DELETE FROM feedback WHERE created_at < ?').bind(cutoff).run();
}

async function hashIp(ip: string, salt: string) {
  const bytes = new TextEncoder().encode(salt + '|' + ip);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isAdmin(request: Request, env: FeedbackEnv) {
  const given = request.headers.get('x-admin-password') || '';
  return Boolean(env.ADMIN_PASSWORD) && given.length > 0 && given === env.ADMIN_PASSWORD;
}

export async function onRequest(context: { request: Request; env: FeedbackEnv }) {
  const { request, env } = context;
  if (!env.DB || !env.ADMIN_PASSWORD) {
    return json({ error: '反饋功能尚未設定完成，請稍後再試。' }, 503);
  }
  await ensureTable(env.DB);

  if (request.method === 'POST') {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: '格式錯誤。' }, 400);
    }
    // 蜜罐欄位：真人看不到，機器人填了就假裝成功、不存
    if (body && typeof body.website === 'string' && body.website.trim()) {
      return json({ ok: true });
    }
    const category = CATEGORIES.includes(body?.category) ? body.category : '其他';
    const nickname = String(body?.nickname || '').trim().slice(0, 30);
    const contact = String(body?.contact || '').trim().slice(0, 100);
    const message = String(body?.message || '').trim();
    if (message.length < 5) return json({ error: '反饋內容太短，至少寫 5 個字。' }, 400);
    if (message.length > 2000) return json({ error: '反饋內容太長，最多 2000 字。' }, 400);

    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const ipHash = await hashIp(ip, env.ADMIN_PASSWORD);
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recent = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM feedback WHERE ip_hash = ? AND created_at >= ?',
    ).bind(ipHash, since).first();
    if (recent && Number(recent.n) >= MAX_PER_HOUR) {
      return json({ error: '送出太頻繁了，請一小時後再試。' }, 429);
    }
    await cleanupOld(env.DB);
    await env.DB.prepare(
      'INSERT INTO feedback (category, nickname, contact, message, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(category, nickname, contact, message, ipHash, new Date().toISOString()).run();
    return json({ ok: true });
  }

  if (request.method === 'GET') {
    if (!isAdmin(request, env)) return json({ error: '密碼錯誤。' }, 401);
    await cleanupOld(env.DB);
    const rows = await env.DB.prepare(
      'SELECT id, category, nickname, contact, message, created_at FROM feedback ORDER BY id DESC LIMIT 200',
    ).all();
    return json({ items: rows.results || [] });
  }

  if (request.method === 'DELETE') {
    if (!isAdmin(request, env)) return json({ error: '密碼錯誤。' }, 401);
    const params = new URL(request.url).searchParams;
    // 支援單筆 ?id= 與勾選批次 ?ids=1,2,3
    const raw = params.get('ids') || params.get('id') || '';
    const ids = raw.split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0);
    if (!ids.length || ids.length > 200) return json({ error: '編號錯誤。' }, 400);
    const placeholders = ids.map(() => '?').join(',');
    await env.DB.prepare(`DELETE FROM feedback WHERE id IN (${placeholders})`).bind(...ids).run();
    return json({ ok: true, deleted: ids.length });
  }

  return json({ error: '不支援的方法。' }, 405);
}
