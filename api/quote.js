// api/quote.js (Vercel Serverless Function)
// 報價代理：驗證登入 + 訂閱後，向上游抓報價。
//
// 共用報價：同一個伺服器實體內，相同的請求在短時間內只向上游抓一次，所有會員共用結果。
//   - 即時報價：1 秒內共用（會員端仍是每 2 秒更新，速度不變）
//   - 歷史 K 線：10 秒內共用；from / to 會對齊到整分 / 15 秒，讓同時開頁面的人能共用
//   - 同時進來的相同請求只會送出一次（等同一個結果）
//   - 上游暫時失敗時，短時間內先回最後一次成功的資料，避免大家同時看到錯誤
// 上游請求量因此不再隨線上人數增加（Vercel 會開多個實體分攤流量，每個實體各自共用）。
import { requireSubscription } from './_lib/auth.js';

const TTL = { realtime: 1000, history: 10000 };          // 共用多久（毫秒）
const STALE = { realtime: 5000, history: 60000 };        // 上游失敗時，舊資料最多還能用多久
const MAX_ENTRIES = 300;
const cache = new Map();                                 // key -> { at, data, pending }

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('upstream HTTP ' + r.status);
  return r.json();
}

async function shared(kind, key, url) {
  const now = Date.now();
  let e = cache.get(key);
  if (e && e.data !== undefined && now - e.at < TTL[kind]) return e.data;   // 還新鮮 → 直接用
  if (e && e.pending) return e.pending;                                     // 別人正在抓 → 等同一個結果

  if (!e) {
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value); // 最舊的先丟
    e = { at: 0, data: undefined, pending: null };
    cache.set(key, e);
  }
  e.pending = fetchJson(url)
    .then(data => { e.data = data; e.at = Date.now(); return data; })
    .catch(err => {
      if (e.data !== undefined && Date.now() - e.at < STALE[kind]) return e.data;  // 先回舊資料
      throw err;
    })
    .finally(() => { e.pending = null; });
  return e.pending;
}

export default async function handler(req, res) {
  // 登入 + 訂閱驗證（未通過時已自動回應 401 / 402）
  const user = await requireSubscription(req, res);
  if (!user) return;

  const { action, symbol, resolution } = req.query;

  try {
    if (action === 'history') {
      // 對齊時間：from 往前到整分、to 往後到 15 秒，資料範圍只會多不會少
      const from = Math.floor(Number(req.query.from) / 60) * 60;
      const to = Math.ceil(Number(req.query.to) / 15) * 15;
      if (!symbol || !resolution || !Number.isFinite(from) || !Number.isFinite(to)) {
        return res.status(400).json({ error: 'Invalid params' });
      }
      const targetUrl = `https://tv-signalr.futures-op.com/history?agent=futuresai&product=web&symbol=${encodeURIComponent(symbol)}&resolution=${encodeURIComponent(resolution)}&from=${from}&to=${to}&ws=true&metaData=true`;
      const data = await shared('history', `h|${symbol}|${resolution}|${from}|${to}`, targetUrl);
      return res.status(200).json(data);
    }

    if (action === 'realtime') {
      if (!symbol) return res.status(400).json({ error: 'Invalid params' });
      const targetUrl = `https://realtime-quote-signalr-v2.futures-op.com/quote?symbol=${encodeURIComponent(symbol)}`;
      const data = await shared('realtime', `r|${symbol}`, targetUrl);
      return res.status(200).json(data);
    }

    return res.status(400).json({ error: 'Invalid action' });
  } catch (error) {
    console.error('quote upstream error:', action, symbol, error && error.message);
    return res.status(500).json({ error: 'Failed to fetch upstream API' });
  }
}
