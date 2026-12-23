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
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS daily_dimensions (
      date TEXT NOT NULL,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, kind, value)
    )`,
  ).run();
}

// 維度統計（站長 2026-12-23 定案）：只記國家/瀏覽器/裝置/系統/語言/來源的每日總數，
// 不記 IP、不記是誰；每裝置每天 visit 只報一次，所以維度數約等於訪客數。
export function parseBrowser(ua: string) {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/CriOS\//.test(ua)) return 'Chrome';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return '其他';
}
export function parseDevice(ua: string) {
  if (/iPad|Tablet/.test(ua)) return '平板';
  if (/Mobi|Android|iPhone/.test(ua)) return '手機';
  return '電腦';
}
export function parseOs(ua: string) {
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac OS/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return '其他';
}
export function parseReferrer(host: string) {
  const h = (host || '').toLowerCase();
  if (!h) return '直接輸入';
  if (h.includes('gamer.com.tw')) return '巴哈姆特';
  if (h.includes('facebook.com') || h.includes('fb.com')) return 'Facebook';
  if (h.includes('threads.net') || h.includes('threads.com')) return 'Threads';
  if (h.includes('github.com')) return 'GitHub';
  if (h.includes('google.')) return 'Google';
  if (h.includes('drrr.com')) return 'drrr';
  if (h.includes('errorh.pages.dev')) return '站內';
  return h.slice(0, 40);
}
function parseLanguage(header: string) {
  const first = (header || '').split(',')[0].trim().toLowerCase();
  if (first.startsWith('zh-tw') || first.startsWith('zh-hant') || first.startsWith('zh-hk')) return '繁體中文';
  if (first.startsWith('zh')) return '簡體中文';
  if (first.startsWith('en')) return '英文';
  if (first.startsWith('ja')) return '日文';
  return first ? '其他' : '未知';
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
      const country = (request as any).cf?.country || request.headers.get('cf-ipcountry') || '未知';
      const dimensions: Array<[string, string]> = [
        ['country', String(country).slice(0, 8)],
        ['browser', parseBrowser(userAgent)],
        ['device', parseDevice(userAgent)],
        ['os', parseOs(userAgent)],
        ['language', parseLanguage(request.headers.get('accept-language') || '')],
        ['referrer', parseReferrer(typeof body?.referrer === 'string' ? body.referrer : '')],
      ];
      for (const [kind, value] of dimensions) {
        await env.DB.prepare(
          `INSERT INTO daily_dimensions (date, kind, value, count) VALUES (?, ?, ?, 1)
           ON CONFLICT(date, kind, value) DO UPDATE SET count = count + 1`,
        ).bind(today, kind, value).run();
      }
    }
    // 順手清理舊資料，不需另外設定時器
    await env.DB.prepare('DELETE FROM daily_stats WHERE date < ?')
      .bind(daysAgo(today, STATS_RETENTION_DAYS)).run();
    await env.DB.prepare('DELETE FROM daily_visitors WHERE date < ?')
      .bind(daysAgo(today, VISITOR_RETENTION_DAYS)).run();
    await env.DB.prepare('DELETE FROM daily_dimensions WHERE date < ?')
      .bind(daysAgo(today, STATS_RETENTION_DAYS)).run();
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
    for (const [key, from] of [['dimensionsToday', today], ['dimensions30', daysAgo(today, 29)]] as const) {
      const rows = await env.DB.prepare(
        'SELECT kind, value, SUM(count) AS n FROM daily_dimensions WHERE date >= ? AND date <= ? GROUP BY kind, value ORDER BY n DESC',
      ).bind(from, today).all();
      const grouped: Record<string, Array<{ value: string; count: number }>> = {};
      for (const row of rows?.results || []) {
        (grouped[row.kind] ||= []).push({ value: row.value, count: row.n });
      }
      result[key] = grouped;
    }
    return json(result);
  }

  if (request.method === 'DELETE') {
    if (!isAdmin(request, env)) return json({ error: '密碼錯誤。' }, 401);
    await env.DB.prepare('DELETE FROM daily_stats').run();
    await env.DB.prepare('DELETE FROM daily_visitors').run();
    await env.DB.prepare('DELETE FROM daily_dimensions').run();
    return json({ ok: true });
  }

  return json({ error: '不支援的方法。' }, 405);
}
