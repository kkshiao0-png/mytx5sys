// api/redeem-order.js —— 會員輸入「藍新訂單編號」開通（適用從藍新付款連結 / 收款頁付款的訂單）
// 流程：查本地是否已被兌換 → 向藍新「單筆交易查詢 QueryTradeInfo」確認已付款 → 搶占訂單 → 開通
//
// 開通期間以「付款時間」為準：付 1 個月 = 付款當下起算 1 個月內有效
//   - 付款後 1 個月已經過了 → 不能兌換（舊訂單自動失效，不需要「上線日」限制）
//   - 帳號目前沒有有效期限 → 開到「付款時間 + 1 個月」（晚兌換的天數不補）
//   - 帳號目前還有效（續訂）→ 接在目前到期日後面加 1 個月
import crypto from 'crypto';
import { admin, requireUser } from './_lib/auth.js';

const MERCHANT_ID = process.env.NEWEBPAY_MERCHANT_ID;
const HASH_KEY = process.env.NEWEBPAY_HASH_KEY;
const HASH_IV = process.env.NEWEBPAY_HASH_IV;
// 與 _lib/newebpay.js 一致：NEWEBPAY_ENV=prod 才是正式環境，其他值都是測試環境
const QUERY_URL = process.env.NEWEBPAY_ENV === 'prod'
  ? 'https://core.newebpay.com/API/QueryTradeInfo'
  : 'https://ccore.newebpay.com/API/QueryTradeInfo';

// 可兌換的金額與對應月數，格式「金額:月數,金額:月數」；沒填就用 PLAN_AMT（再沒有就 1688）= 1 個月
const DEFAULT_AMT = parseInt(process.env.PLAN_AMT, 10) > 0 ? parseInt(process.env.PLAN_AMT, 10) : 1688;
const PLANS = (process.env.ORDER_PLANS || `${DEFAULT_AMT}:1`)
  .split(',').map(s => s.split(':').map(n => parseInt(n, 10)))
  .filter(([amt, months]) => amt > 0 && months > 0);

// 加 n 個月（月底不溢位：1/31 + 1 個月 = 2/28）
function addMonths(d, n) {
  const r = new Date(d), day = r.getUTCDate();
  r.setUTCDate(1); r.setUTCMonth(r.getUTCMonth() + n);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}
// Date → 台灣日期 YYYY-MM-DD
const twDate = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 10);

const ORDER_RE = /^[A-Za-z0-9_]{6,30}$/;   // 藍新商店訂單編號：英數與底線，最多 30 字；大小寫有差

// 防亂猜：同一帳號 10 分鐘內失敗 10 次就擋（各執行個體各自計算，屬於盡力而為）
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_MAX = 10;
const fails = new Map();
function tooMany(uid) {
  const now = Date.now();
  const arr = (fails.get(uid) || []).filter(t => now - t < FAIL_WINDOW_MS);
  fails.set(uid, arr);
  return arr.length >= FAIL_MAX;
}
function addFail(uid) {
  if (fails.size > 5000) fails.clear();
  const arr = fails.get(uid) || [];
  arr.push(Date.now());
  fails.set(uid, arr);
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex').toUpperCase();

/** 向藍新查詢單筆交易；查不到回傳 null */
async function queryTrade(orderNo, amt) {
  const checkValue = sha256(`IV=${HASH_IV}&Amt=${amt}&MerchantID=${MERCHANT_ID}&MerchantOrderNo=${orderNo}&Key=${HASH_KEY}`);
  const body = new URLSearchParams({
    MerchantID: MERCHANT_ID,
    Version: '1.3',
    RespondType: 'JSON',
    CheckValue: checkValue,
    TimeStamp: String(Math.floor(Date.now() / 1000)),
    MerchantOrderNo: orderNo,
    Amt: String(amt),
  });
  const r = await fetch(QUERY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json();
  if (j.Status !== 'SUCCESS' || !j.Result) {
    // 金額不符或查無訂單都會走到這裡（例如 TRA10001 查無此筆交易）
    console.warn('newebpay query', QUERY_URL.includes('ccore') ? 'TEST' : 'PROD', orderNo, amt, j.Status, j.Message);
    return null;
  }
  const t = j.Result;
  if (t.MerchantID !== MERCHANT_ID || t.MerchantOrderNo !== orderNo || Number(t.Amt) !== amt) return null;

  // 藍新回傳的 CheckCode（防竄改的附加檢查；連線本身已是 HTTPS 直連藍新，不符時先記錄）
  if (t.CheckCode) {
    const expect = sha256(`HashIV=${HASH_IV}&Amt=${t.Amt}&MerchantID=${t.MerchantID}&MerchantOrderNo=${t.MerchantOrderNo}&TradeNo=${t.TradeNo}&HashKey=${HASH_KEY}`);
    if (expect !== t.CheckCode) console.warn('newebpay query checkcode mismatch', orderNo);
  }
  return t;
}

function fail(res, uid, status, error) {
  addFail(uid);
  return res.status(status).json({ error });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const user = await requireUser(req, res);
  if (!user) return;

  if (!MERCHANT_ID || !HASH_KEY || HASH_KEY.length !== 32 || !HASH_IV || HASH_IV.length !== 16) {
    console.error('redeem-order: NEWEBPAY_MERCHANT_ID 未設定，或 HASH_KEY 不是 32 字元 / HASH_IV 不是 16 字元');
    return res.status(503).json({ error: 'disabled' });
  }

  try {
    let b = req.body || {};
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }

    if (tooMany(user.id)) return res.status(429).json({ error: 'too_many' });

    const orderNo = String(b.orderNo || '').trim();
    if (!ORDER_RE.test(orderNo)) return fail(res, user.id, 400, 'invalid');

    // 1) 本地先看是否已被兌換（不用打藍新）
    const { data: used, error: usedErr } = await admin.from('order_redemptions')
      .select('user_id').eq('mer_order_no', orderNo).maybeSingle();
    if (usedErr) throw usedErr;
    if (used) {
      return res.status(409).json({ error: used.user_id === user.id ? 'already' : 'taken' });
    }

    // 2) 向藍新確認：依設定的金額逐一查詢（QueryTradeInfo 必須帶正確金額）
    let trade = null, plan = null;
    for (const [amt, months] of PLANS) {
      trade = await queryTrade(orderNo, amt);
      if (trade) { plan = { amt, months }; break; }
    }
    if (!trade) return fail(res, user.id, 404, 'not_found');

    // TradeStatus：0 未付款、1 已付款、2 付款失敗、3 已取消、6 退款
    const st = String(trade.TradeStatus);
    if (st === '3' || st === '6') return fail(res, user.id, 409, 'refunded');
    if (st !== '1') return fail(res, user.id, 409, 'not_paid');

    // PayTime 為台灣時間「YYYY-MM-DD HH:mm:ss」；沒有付款時間就無法計算期間 → 不開通，請客服人工處理
    const payTime = trade.PayTime ? new Date(String(trade.PayTime).replace(' ', 'T') + '+08:00') : null;
    if (!payTime || isNaN(payTime)) {
      console.warn('redeem-order: no PayTime', orderNo, trade.PayTime);
      return res.status(409).json({ error: 'no_paytime' });
    }
    // 這筆付款涵蓋的期間：付款時間起 N 個月；已經結束就不能兌換
    const windowEnd = addMonths(payTime, plan.months);
    if (windowEnd <= new Date()) {
      console.warn('redeem-order: window over', orderNo, trade.PayTime, user.email);
      return res.status(409).json({ error: 'too_old', paid: twDate(payTime), until: twDate(windowEnd) });
    }

    // 3) 搶占訂單：主鍵唯一，同一筆訂單不可能被兩個帳號同時兌換
    const email = (user.email || '').toLowerCase();
    const { error: insErr } = await admin.from('order_redemptions').insert({
      mer_order_no: orderNo,
      user_id: user.id,
      email: email || null,
      trade_no: trade.TradeNo || null,
      amt: plan.amt,
      months: plan.months,
      pay_time: payTime.toISOString(),
    });
    if (insErr) {
      if (insErr.code === '23505') {
        const { data: again } = await admin.from('order_redemptions')
          .select('user_id').eq('mer_order_no', orderNo).maybeSingle();
        return res.status(409).json({ error: again && again.user_id === user.id ? 'already' : 'taken' });
      }
      throw insErr;
    }

    // 4) 開通：目前還有效（續訂）→ 接在到期日後加 N 個月；否則開到「付款時間 + N 個月」
    try {
      const now = new Date();
      const { data: row, error: selErr } = await admin.from('subscriptions')
        .select('current_period_end').eq('user_id', user.id).maybeSingle();
      if (selErr) throw selErr;

      const cur = row && row.current_period_end ? new Date(row.current_period_end) : null;
      const end = cur && cur > now ? addMonths(cur, plan.months) : windowEnd;
      const endIso = end.toISOString();

      const { error: upErr } = await admin.from('subscriptions').upsert({
        user_id: user.id,
        email,
        status: 'active',
        source: 'paid',
        current_period_end: endIso,
        updated_at: now.toISOString(),
      }, { onConflict: 'user_id' });
      if (upErr) throw upErr;

      return res.status(200).json({ ok: true, months: plan.months, expires: endIso });
    } catch (e) {
      // 開通失敗就把訂單放回去，讓使用者可以再試一次
      await admin.from('order_redemptions').delete().eq('mer_order_no', orderNo).eq('user_id', user.id);
      throw e;
    }
  } catch (e) {
    console.error('redeem-order error:', e);
    return res.status(500).json({ error: 'server' });
  }
}
