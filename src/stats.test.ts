import { describe, expect, it } from 'vitest';
import { onRequest, taipeiDate, parseBrowser, parseDevice, parseReferrer } from '../functions/api/stats';

function mockDb() {
  const stats = new Map<string, any>();
  const visitors = new Set<string>();
  const dimensions = new Map<string, number>();
  return {
    stats, visitors, dimensions,
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          return {
            async run() {
              if (sql.includes('INSERT INTO daily_stats')) {
                const column = sql.includes('visits') ? 'visits' : sql.includes('opens') ? 'opens' : 'writes';
                const row = stats.get(args[0]) || { date: args[0], visits: 0, opens: 0, writes: 0 };
                row[column] += 1;
                stats.set(args[0], row);
              } else if (sql.includes('INSERT INTO daily_dimensions')) {
                const key = args.join('|');
                dimensions.set(key, (dimensions.get(key) || 0) + 1);
              } else if (sql.includes('INSERT OR IGNORE INTO daily_visitors')) {
                visitors.add(args[0] + '|' + args[1]);
              } else if (sql.includes('DELETE FROM daily_stats')) {
                for (const key of [...stats.keys()]) if (key < args[0]) stats.delete(key);
              } else if (sql.includes('DELETE FROM daily_visitors')) {
                for (const key of [...visitors]) if (key.slice(0, 10) < args[0]) visitors.delete(key);
              }
              return {};
            },
            async all() {
              const rows = [...dimensions.entries()]
                .filter(([k]) => k.slice(0, 10) >= args[0] && k.slice(0, 10) <= args[1])
                .map(([k, n]) => { const [, kind, value] = k.split('|'); return { kind, value, n }; });
              return { results: rows };
            },
            async first() {
              if (sql.includes('FROM daily_stats')) {
                const rows = [...stats.values()].filter((r) => r.date >= args[0] && r.date <= args[1]);
                return {
                  visits: rows.reduce((n, r) => n + r.visits, 0),
                  opens: rows.reduce((n, r) => n + r.opens, 0),
                  writes: rows.reduce((n, r) => n + r.writes, 0),
                };
              }
              return { n: [...visitors].filter((k) => k.slice(0, 10) >= args[0] && k.slice(0, 10) <= args[1]).length };
            },
          };
        },
        async run() { return {}; },
      };
    },
  };
}

const env = () => ({ DB: mockDb(), ADMIN_PASSWORD: 'test-pass' });
const post = (event: string, ip = '1.2.3.4') => new Request('https://example.test/api/stats', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, 'cf-ipcountry': 'TW', 'accept-language': 'zh-TW', 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0 Mobile Safari/537.36' },
  body: JSON.stringify({ event, referrer: 'forum.gamer.com.tw' }),
});

describe('stats function', () => {
  it('counts visit/open/write and dedupes visitors per day', async () => {
    const e = env();
    await onRequest({ request: post('visit'), env: e });
    await onRequest({ request: post('visit'), env: e });
    await onRequest({ request: post('visit', '5.6.7.8'), env: e });
    await onRequest({ request: post('open'), env: e });
    await onRequest({ request: post('write'), env: e });
    const denied = await onRequest({ request: new Request('https://example.test/api/stats'), env: e });
    expect(denied.status).toBe(401);
    const listed = await onRequest({
      request: new Request('https://example.test/api/stats', { headers: { 'x-admin-password': 'test-pass' } }), env: e,
    });
    const data = await listed.json();
    expect(data.today).toEqual({ visitors: 2, visits: 3, opens: 1, writes: 1 });
    expect(data.last7.visits).toBe(3);
    expect(data.last30.writes).toBe(1);
    expect(data.dimensionsToday.country).toEqual([{ value: 'TW', count: 3 }]);
    expect(data.dimensionsToday.referrer).toEqual([{ value: '巴哈姆特', count: 3 }]);
    expect(data.dimensions30.browser).toEqual([{ value: 'Chrome', count: 3 }]);
  });

  it('parses browser/device/referrer', () => {
    expect(parseBrowser('Mozilla Firefox/121.0')).toBe('Firefox');
    expect(parseDevice('Mozilla (iPhone) Safari')).toBe('手機');
    expect(parseReferrer('')).toBe('直接輸入');
    expect(parseReferrer('www.facebook.com')).toBe('Facebook');
  });

  it('rejects unknown events', async () => {
    const e = env();
    expect((await onRequest({ request: post('hack'), env: e })).status).toBe(400);
  });

  it('uses Taipei date', () => {
    expect(taipeiDate(new Date('2026-12-23T16:30:00Z'))).toBe('2026-12-24');
    expect(taipeiDate(new Date('2026-12-23T02:00:00Z'))).toBe('2026-12-23');
  });
});
