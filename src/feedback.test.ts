import { describe, expect, it } from 'vitest';
import { onRequest } from '../functions/api/feedback';

function mockDb() {
  const rows: any[] = [];
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          return {
            async run() {
              if (sql.startsWith('INSERT')) {
                rows.push({ id: rows.length + 1, category: args[0], nickname: args[1], contact: args[2], message: args[3], ip_hash: args[4], created_at: args[5] });
              } else if (sql.includes('created_at <')) {
                for (let i = rows.length - 1; i >= 0; i--) {
                  if (rows[i].created_at < args[0]) rows.splice(i, 1);
                }
              } else if (sql.startsWith('DELETE')) {
                for (let i = rows.length - 1; i >= 0; i--) {
                  if (args.includes(rows[i].id)) rows.splice(i, 1);
                }
              }
              return {};
            },
            async first() {
              return { n: rows.filter((row) => row.ip_hash === args[0] && row.created_at >= args[1]).length };
            },
          };
        },
        async run() { return {}; },
        async all() { return { results: [...rows].reverse() }; },
      };
    },
  };
}

const env = () => ({ DB: mockDb(), ADMIN_PASSWORD: 'test-pass' });
const post = (body: unknown) => new Request('https://example.test/api/feedback', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(body),
});

describe('feedback function', () => {
  it('stores a valid submission and lists it for admin', async () => {
    const e = env();
    const created = await onRequest({ request: post({ category: '功能建議', nickname: '小明', message: '希望有夜間模式' }), env: e });
    expect(created.status).toBe(200);
    expect(e.DB.rows).toHaveLength(1);
    const denied = await onRequest({ request: new Request('https://example.test/api/feedback'), env: e });
    expect(denied.status).toBe(401);
    const listed = await onRequest({
      request: new Request('https://example.test/api/feedback', { headers: { 'x-admin-password': 'test-pass' } }), env: e,
    });
    const data = await listed.json();
    expect(data.items[0].message).toBe('希望有夜間模式');
  });

  it('rejects short messages and silently drops honeypot spam', async () => {
    const e = env();
    expect((await onRequest({ request: post({ message: '短' }), env: e })).status).toBe(400);
    const spam = await onRequest({ request: post({ message: '這是垃圾訊息內容', website: 'http://spam' }), env: e });
    expect(spam.status).toBe(200);
    expect(e.DB.rows).toHaveLength(0);
  });

  it('auto-cleans feedback older than 90 days on submit', async () => {
    const e = env();
    e.DB.rows.push({ id: 1, category: '其他', nickname: '', contact: '', message: '很久以前的反饋', ip_hash: 'x', created_at: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString() });
    e.DB.rows.push({ id: 2, category: '其他', nickname: '', contact: '', message: '最近的反饋內容', ip_hash: 'y', created_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString() });
    const created = await onRequest({ request: post({ message: '新的反饋內容在這裡' }), env: e });
    expect(created.status).toBe(200);
    expect(e.DB.rows.map((row: any) => row.message)).toEqual(['最近的反饋內容', '新的反饋內容在這裡']);
  });

  it('batch-deletes checked items by ids', async () => {
    const e = env();
    for (const message of ['第一則留言內容', '第二則留言內容', '第三則留言內容']) {
      await onRequest({ request: post({ message }), env: e });
    }
    const ids = e.DB.rows.slice(0, 2).map((row: any) => row.id).join(',');
    const removed = await onRequest({
      request: new Request('https://example.test/api/feedback?ids=' + ids, { method: 'DELETE', headers: { 'x-admin-password': 'test-pass' } }), env: e,
    });
    expect(removed.status).toBe(200);
    expect(e.DB.rows.map((row: any) => row.message)).toEqual(['第三則留言內容']);
  });

  it('returns 503 when not configured', async () => {
    const response = await onRequest({ request: post({ message: '測試反饋內容' }), env: {} });
    expect(response.status).toBe(503);
  });
});
