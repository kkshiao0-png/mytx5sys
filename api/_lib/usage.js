// api/_lib/usage.js —— 管理員：讀取「這個網站所在 Vercel 帳號」近 30 天用量與剩餘額度
//   由 api/site.js?usage=1 呼叫（不另外佔用 Serverless Function 名額；Hobby 方案上限 12 個）
//   需要在這個 Vercel 專案設定環境變數：
//     VERCEL_TOKEN    （必填）Vercel → Account Settings → Tokens 建立的 Token
//     VERCEL_TEAM_ID  （選填）Team ID（team_ 開頭）；沒填會用 Token 自動找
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

// ===== Team ID：免費帳號的用量也記在「團隊」底下（例如 txftrader），沒帶 teamId 會查無資料 =====
// 優先用環境變數 VERCEL_TEAM_ID；沒有就用 Token 自動查（帳號的預設團隊 → 團隊清單第一個）
let teamCache = null;
async function findTeamIds(token) {
  if (process.env.VERCEL_TEAM_ID) return [process.env.VERCEL_TEAM_ID];
  if (teamCache) return teamCache;
  const ids = [];
  const get = async u => { try { const r = await fetch(u, { headers: { Authorization: 'Bearer ' + token } }); return r.ok ? r.json() : null; } catch (e) { return null; } };
  const me = await get('https://api.vercel.com/v2/user');
  const dt = me && me.user && me.user.defaultTeamId; if (dt) ids.push(dt);
  const tl = await get('https://api.vercel.com/v2/teams?limit=10');
  ((tl && tl.teams) || []).forEach(t => { if (t && t.id && !ids.includes(t.id)) ids.push(t.id); });
  teamCache = ids;
  return ids;
}

// ===== 免費方案：/v2/usage?type=requests =====
// 回傳格式官方沒有公開文件，這裡把所有數字欄位加總，再依欄位名稱對應到 6 個主要項目；
// 對不上的欄位原樣列在 raw，後台「全部項目」看得到，方便日後調整對應
const V2_MAP = [
  { name: 'Fluid Active CPU',         re: /active.?cpu|cpu.?(time|duration)/i, conv: (k, v) => /_ms$|ms$|millis/i.test(k) ? v / 1000 : v },
  { name: 'Function Invocations',     re: /invocation/i,                          conv: (k, v) => v },
  { name: 'Fast Origin Transfer',     re: /origin/i,                              conv: (k, v) => v },
  { name: 'Edge Requests',            re: /(edge|cdn).?request(?!.*(cpu|duration))|^requests?(_count)?$/i, conv: (k, v) => v },
  { name: 'Fluid Provisioned Memory', re: /provisioned|memory|gb.?h/i,             conv: (k, v) => /mb/i.test(k) ? v / 1000 : /(_s|seconds?)$/i.test(k) ? v / 3600 : v },
  { name: 'Fast Data Transfer',       re: /(fast.?data|bandwidth|data.?transfer)(?!.*origin)/i, conv: (k, v) => v },
];
async function usageV2(token, from, to, teamIds) {
  // 依序嘗試：各個 Team ID ×（ISO 日期 / 毫秒時間戳），第一個成功的就用
  const tries = [];
  (teamIds.length ? teamIds : [null]).forEach(tid => {
    [[from.toISOString(), to.toISOString()], [String(from.getTime()), String(to.getTime())]].forEach(([f, t]) => tries.push({ tid, f, t }));
  });
  let j = null, lastErr = '';
  for (const x of tries.slice(0, 6)) {
    const q = new URLSearchParams({ type: 'requests', from: x.f, to: x.t });
    if (x.tid) q.set('teamId', x.tid);
    try {
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 15000);
      const r = await fetch('https://api.vercel.com/v2/usage?' + q, { headers: { Authorization: 'Bearer ' + token }, signal: ctl.signal }).finally(() => clearTimeout(tm));
      const txt = await r.text();
      if (r.ok) { j = JSON.parse(txt); break; }
      lastErr = 'v2 ' + r.status + ' ' + txt.slice(0, 120) + (x.tid ? '（team ' + x.tid.slice(0, 12) + '…）' : '（未帶 Team ID）');
      if (r.status === 401 || r.status === 403) break;
    } catch (e) { lastErr = 'v2 ' + String(e && e.message || e); }
  }
  if (!j) { console.warn('usage v2 failed', lastErr); return { ok: false, detail: lastErr }; }
  // 找出資料陣列（每天一筆），把數字欄位加總
  const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.usage) ? j.usage : [j];
  const raw = {};
  const skip = /time|date|day|start|end|period|^id$|team|project/i;
  const walk = (o, pre) => Object.keys(o || {}).forEach(k => {
    const v = o[k], key = pre ? pre + '.' + k : k;
    if (typeof v === 'number' && !skip.test(k)) raw[key] = (raw[key] || 0) + v;
    else if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) && !skip.test(k)) raw[key] = (raw[key] || 0) + +v;
    else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, key);
  });
  arr.forEach(row => walk(row, ''));
  const sum = {}, used = new Set();
  Object.keys(raw).forEach(k => {
    const m = V2_MAP.find(x => x.re.test(k)); if (!m) return;
    sum[m.name] = (sum[m.name] || 0) + m.conv(k, raw[k]); used.add(k);
  });
  const items = Object.keys(LIMITS).filter(n => n in sum).map(name => {
    const lim = LIMITS[name], u = sum[name] || 0;
    return { name, used: u, limit: lim.limit, unit: lim.unit, pct: lim.limit ? u / lim.limit : 0 };
  });
  const rawLeft = {}; Object.keys(raw).filter(k => !used.has(k)).slice(0, 30).forEach(k => { rawLeft[k] = raw[k]; });
  const top = items.slice().sort((a, b) => b.pct - a.pct)[0] || null;
  return { ok: true, source: 'v2', from: from.toISOString(), to: to.toISOString(), items, top, raw: rawLeft, at: new Date().toISOString() };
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
  const teamIds = await findTeamIds(token);
  const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
  if (teamIds[0]) q.set('teamId', teamIds[0]);

  // 1) 官方帳單 API（付費方案有資料；免費 Hobby 通常回 404）
  let text = '', billingErr = null;
  try {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
    const r = await fetch('https://api.vercel.com/v1/billing/charges?' + q, {
      headers: { Authorization: 'Bearer ' + token }, signal: ctl.signal,
    }).finally(() => clearTimeout(t));
    text = await r.text();
    if (!r.ok) billingErr = r.status;
  } catch (e) { billingErr = 'fetch'; }
  if (billingErr === 401) return res.status(200).json({ site, ok: false, error: 'vercel_401' });   // Token 無效
  if (billingErr) {                                                    // 403 / 404：帳單 API 不能用，改試 /v2/usage
    // 2) 免費方案：改讀 /v2/usage（和 Vercel 後台 Usage 頁同一份資料）
    const v2 = await usageV2(token, from, to, teamIds);
    if (v2.ok) { cache = { at: Date.now(), data: v2 }; return res.status(200).json(Object.assign({}, v2, { site })); }
    const deny = billingErr === 403 || / 403 /.test(v2.detail || '');
    return res.status(200).json({ site, ok: false, error: deny ? 'vercel_403' : 'vercel_404', detail: (v2.detail || '') + (teamIds[0] ? '' : '（找不到 Team ID）') });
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
