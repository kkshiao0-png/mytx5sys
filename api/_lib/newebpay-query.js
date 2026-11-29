// api/_lib/newebpay-query.js —— 藍新「單筆交易查詢 QueryTradeInfo」（後台批次開通 / 訂單查詢用）
// 與 api/redeem-order.js 使用相同的環境變數與規則
import crypto from 'crypto';

const MERCHANT_ID = process.env.NEWEBPAY_MERCHANT_ID || '';
const HASH_KEY = process.env.NEWEBPAY_HASH_KEY || '';
const HASH_IV = process.env.NEWEBPAY_HASH_IV || '';
const QUERY_URL = process.env.NEWEBPAY_ENV === 'prod'
  ? 'https://core.newebpay.com/API/QueryTradeInfo'
  : 'https://ccore.newebpay.com/API/QueryTradeInfo';

// 金額:月數（與 redeem-order.js 相同：ORDER_PLANS → PLAN_AMT → 1688）
const DEFAULT_AMT = parseInt(process.env.PLAN_AMT, 10) > 0 ? parseInt(process.env.PLAN_AMT, 10) : 1688;
export const PLANS = (process.env.ORDER_PLANS || `${DEFAULT_AMT}:1`)
  .split(',').map(s => s.split(':').map(n => parseInt(n, 10)))
  .filter(([amt, months]) => amt > 0 && months > 0);

export const ORDER_RE = /^[A-Za-z0-9_]{6,30}$/;
export const IS_PROD = process.env.NEWEBPAY_ENV === 'prod';

// 會員自己兌換的規則（與 api/redeem-order.js 相同）：付款時間起 N 個月內有效
export function addMonths(d, n) {
  const r = new Date(d), day = r.getUTCDate();
  r.setUTCDate(1); r.setUTCMonth(r.getUTCMonth() + n);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}
export const twDate = d => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 10);

export function queryReady() {
  return !!MERCHANT_ID && HASH_KEY.length === 32 && HASH_IV.length === 16;
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex').toUpperCase();

/** 查一筆（指定金額）。回傳 { trade } 或 { status, message }（藍新回的錯誤代碼與說明） */
export async function queryRaw(orderNo, amt) {
  const body = new URLSearchParams({
    MerchantID: MERCHANT_ID,
    Version: '1.3',
    RespondType: 'JSON',
    CheckValue: sha256(`IV=${HASH_IV}&Amt=${amt}&MerchantID=${MERCHANT_ID}&MerchantOrderNo=${orderNo}&Key=${HASH_KEY}`),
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
    console.warn('admin newebpay query', orderNo, amt, j.Status, j.Message);
    return { status: j.Status || 'ERROR', message: j.Message || '' };
  }
  const t = j.Result;
  if (t.MerchantID !== MERCHANT_ID || t.MerchantOrderNo !== orderNo || Number(t.Amt) !== amt) {
    return { status: 'MISMATCH', message: '藍新回傳的商店 / 訂單 / 金額與查詢不符' };
  }
  return { trade: t };
}
async function queryTrade(orderNo, amt) {
  const r = await queryRaw(orderNo, amt);
  return r.trade || null;
}

/** 依設定的金額逐一查詢；找到回傳 { trade, amt, months }，找不到回傳 null */
export async function findTrade(orderNo) {
  for (const [amt, months] of PLANS) {
    const trade = await queryTrade(orderNo, amt);
    if (trade) return { trade, amt, months };
  }
  return null;
}

/** 藍新 PayTime（台灣時間 YYYY-MM-DD HH:mm:ss）→ Date；無法解析回傳 null */
export function parsePayTime(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T') + '+08:00');
  return isNaN(d) ? null : d;
}
