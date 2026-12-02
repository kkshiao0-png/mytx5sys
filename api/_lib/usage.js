// api/_lib/usage.js —— 管理員：讀取「這個網站所在 Vercel 帳號」近 30 天用量與剩餘額度
//   由 api/site.js?usage=1 呼叫（不另外佔用 Serverless Function 名額；Hobby 方案上限 12 個）
//   需要在這個 Vercel 專案設定環境變數：
//     VERCEL_TOKEN    （必填）Vercel → Account Settings → Tokens 建立的 Token
//     VERCEL_TEAM_ID  （選填）Team ID（team_ 開頭）；個人帳號通常不用填
//   後台會從「各個網站」呼叫這支 API，所以允許 SITE_URLS 裡的網站跨站讀取
//   結果快取 10 分鐘，避免頻繁呼叫 Vercel
import { requireUser, isAdmin } from './auth.js';
import { SITES, requestOrigin } from './sites.js';

// Hobby 方案每 30 天額度（和 Vercel 後台 Usage 頁一致）；可用環境變數 USAGE_LIMITS 覆蓋，格式 JSON
const LIMITS = Object.assign({
  'Fluid Active CPU':         { limit: 4 * 3600, unit: 's' },     // 4 小時
  'Function Invocations':     { limit: 1e6, unit: 'n' },
  'Fast Origin Transfer':     { limit: 10 * 1e9, unit: 'B' },     // 10 GB
  'Edge Requests':            { limit: 1e6, unit: 'n' },
  'Fluid Provisioned Memory': { limit: 360, unit: 'GBh' },        // 360 GB-Hrs
  'Fast Data Transfer':       { limit: 100 * 1e9, unit: 'B' },    // 100 GB
}, (() => { try { return JSON.parse(process.env.USAGE_LIMITS || '{}'); } catch (e) { return {}; } })());

// 把 Vercel 回傳的數量換成統一單位（秒 / 次 / Bytes / GB-Hrs）
function toBase(qty, unit, want) {
  const u = String(unit || '').toLowerCase(), q = +qty || 0;
  if (want === 's') {
    if (/ms|millisecond/.test(u)) return q / 1000;
    if (/min/.test(u)) return q * 60;
    if (/hour|hr/.test(u)) return q * 3600;
    return q;                                                         // seconds
  }
  if (want === 'B') {
    if (/^tb|terabyte/.test(u)) return q * 1e12;
    if (/^gb|gigabyte/.test(u)) return q * 1e9;
    if (/^mb|megabyte/.test(u)) return q * 1e6;
    if (/^kb|kilobyte/.test(u)) return q * 1e3;
    return q;                                                         // bytes
  }
  if (want === 'GBh') {
    if (/mb/.test(u)) return q / 1000;
    if (/sec|gb-s/.test(u)) return q / 3600;
    return q;                                                         // GB-Hrs
  }
  return q;
}

let cache = { at: 0, data: null };
const CACHE_MS = 10 * 60 * 1000;

export async function handleUsage(req, res) {
  // 允許其他網站的後台讀取（只限 SITE_URLS 清單裡的網站）
  const origin = String(req.headers.origin || '');
  if (SITES.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  res.setHeader('Cache-Control', 'private, no-store');

  const user = await requireUser(req, res);
  if (!user) return;
  if (!isAdmin(user)) return res.status(403).json({ error: 'forbidden' });

  const site = requestOrigin(req);
  const token = process.env.VERCEL_TOKEN;
  if (!token) return res.status(200).json({ site, ok: false, error: 'no_token' });

  const force = String((req.query && req.query.force) || '') === '1';
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return res.status(200).json(Object.assign({}, cache.data, { site, cached: true }));

  const to = new Date(), from = new Date(to.getTime() - 30 * 86400e3);
  const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
  if (process.env.VERCEL_TEAM_ID) q.set('teamId', process.env.VERCEL_TEAM_ID);

  let text = '';
  try {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
    const r = await fetch('https://api.vercel.com/v1/billing/charges?' + q, {
      headers: { Authorization: 'Bearer ' + token }, signal: ctl.signal,
    }).finally(() => clearTimeout(t));
    text = await r.text();
    if (!r.ok) {
      console.warn('usage: vercel api', r.status, text.slice(0, 300));
      return res.status(200).json({ site, ok: false, error: 'vercel_' + r.status, detail: text.slice(0, 200) });
    }
  } catch (e) {
    return res.status(200).json({ site, ok: false, error: 'fetch_failed', detail: String(e && e.message || e) });
  }

  // JSONL：一行一筆（每天、每項服務），加總近 30 天
  const sum = {}, seen = {};
  text.split('\n').forEach(line => {
    if (!line.trim()) return;
    let row; try { row = JSON.parse(line); } catch (e) { return; }
    const name = row.ServiceName || row.ChargeDescription;
    if (!name || row.ConsumedQuantity == null) return;
    const lim = LIMITS[name];
    seen[name] = row.ConsumedUnit || '';
    sum[name] = (sum[name] || 0) + (lim ? toBase(row.ConsumedQuantity, row.ConsumedUnit, lim.unit) : (+row.ConsumedQuantity || 0));
  });
  const items = Object.keys(LIMITS).map(name => {
    const lim = LIMITS[name], used = sum[name] || 0;
    return { name, used, limit: lim.limit, unit: lim.unit, pct: lim.limit ? used / lim.limit : 0, rawUnit: seen[name] || null };
  });
  const top = items.slice().sort((a, b) => b.pct - a.pct)[0] || null;
  const data = { ok: true, from: from.toISOString(), to: to.toISOString(), items, top, at: new Date().toISOString() };
  cache = { at: Date.now(), data };
  res.status(200).json(Object.assign({}, data, { site }));
}
