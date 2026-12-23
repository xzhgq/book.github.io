// Cloudflare Pages Function: 匿名流量統計（站長 2026-12-23 定案）
// 只記三個計數：打開網站 visit、打開作品 open、有打字 write。
// 不記是誰、不記作品內容；訪客以「日期＋IP＋瀏覽器」雜湊去重，隔天自動換一組，無法跨日追蹤。
interface StatsEnv {
  DB?: any;
  ADMIN_PASSWORD?: string;
}

const EVENTS = ['visit', 'open', 'write'] as const;
type StatEvent = (typeof EVENTS)[number];
// 每日總數保留 400 天，訪客雜湊只留 40 天（算近 30 天訪客用）
const STATS_RETENTION_DAYS = 400;
const VISITOR_RETENTION_DAYS = 40;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// 以台灣時間（UTC+8）切日，站長看的「今天」才是台灣的今天
export function taipeiDate(now = new Date()) {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function daysAgo(dateKey: string, days: number) {
  const date = new Date(dateKey + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

async function ensureTables(db: any) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS daily_stats (
      date TEXT PRIMARY KEY,
      visits INTEGER NOT NULL DEFAULT 0,
      opens INTEGER NOT NULL DEFAULT 0,
      writes INTEGER NOT NULL DEFAULT 0
    )`,
  ).run();
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS daily_visitors (
      date TEXT NOT NULL,
      visitor_hash TEXT NOT NULL,
      PRIMARY KEY (date, visitor_hash)
    )`,
  ).run();
}

async function hashVisitor(date: string, ip: string, userAgent: string, salt: string) {
  const bytes = new TextEncoder().encode([salt, date, ip, userAgent].join('|'));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isAdmin(request: Request, env: StatsEnv) {
  const given = request.headers.get('x-admin-password') || '';
  return Boolean(env.ADMIN_PASSWORD) && given.length > 0 && given === env.ADMIN_PASSWORD;
}

export async function onRequest(context: { request: Request; env: StatsEnv }) {
  const { request, env } = context;
  if (!env.DB || !env.ADMIN_PASSWORD) {
    return json({ error: '統計功能尚未設定完成。' }, 503);
  }
  await ensureTables(env.DB);
  const today = taipeiDate();

  if (request.method === 'POST') {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return json({ error: '格式錯誤。' }, 400);
    }
    const event = body?.event as StatEvent;
    if (!EVENTS.includes(event)) return json({ error: '未知事件。' }, 400);
    const column = event === 'visit' ? 'visits' : event === 'open' ? 'opens' : 'writes';
    await env.DB.prepare(
      `INSERT INTO daily_stats (date, ${column}) VALUES (?, 1)
       ON CONFLICT(date) DO UPDATE SET ${column} = ${column} + 1`,
    ).bind(today).run();
    if (event === 'visit') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const userAgent = request.headers.get('user-agent') || '';
      const visitorHash = await hashVisitor(today, ip, userAgent, env.ADMIN_PASSWORD);
      await env.DB.prepare(
        'INSERT OR IGNORE INTO daily_visitors (date, visitor_hash) VALUES (?, ?)',
      ).bind(today, visitorHash).run();
    }
    // 順手清理舊資料，不需另外設定時器
    await env.DB.prepare('DELETE FROM daily_stats WHERE date < ?')
      .bind(daysAgo(today, STATS_RETENTION_DAYS)).run();
    await env.DB.prepare('DELETE FROM daily_visitors WHERE date < ?')
      .bind(daysAgo(today, VISITOR_RETENTION_DAYS)).run();
    return json({ ok: true });
  }

  if (request.method === 'GET') {
    if (!isAdmin(request, env)) return json({ error: '密碼錯誤。' }, 401);
    const ranges = [
      { key: 'today', from: today },
      { key: 'last7', from: daysAgo(today, 6) },
      { key: 'last30', from: daysAgo(today, 29) },
    ];
    const result: Record<string, unknown> = { date: today };
    for (const range of ranges) {
      const sums = await env.DB.prepare(
        'SELECT COALESCE(SUM(visits),0) AS visits, COALESCE(SUM(opens),0) AS opens, COALESCE(SUM(writes),0) AS writes FROM daily_stats WHERE date >= ? AND date <= ?',
      ).bind(range.from, today).first();
      const visitors = await env.DB.prepare(
        'SELECT COUNT(*) AS n FROM daily_visitors WHERE date >= ? AND date <= ?',
      ).bind(range.from, today).first();
      result[range.key] = {
        visitors: visitors?.n ?? 0,
        visits: sums?.visits ?? 0,
        opens: sums?.opens ?? 0,
        writes: sums?.writes ?? 0,
      };
    }
    return json(result);
  }

  if (request.method === 'DELETE') {
    if (!isAdmin(request, env)) return json({ error: '密碼錯誤。' }, 401);
    await env.DB.prepare('DELETE FROM daily_stats').run();
    await env.DB.prepare('DELETE FROM daily_visitors').run();
    return json({ ok: true });
  }

  return json({ error: '不支援的方法。' }, 405);
}
