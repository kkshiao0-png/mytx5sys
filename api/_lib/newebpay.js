// api/_lib/newebpay.js —— 藍新金流 AES-256-CBC 加解密與設定
//
// 藍新訂單還沒建置完成時，只要下面這些環境變數沒填齊，系統就會視為「尚未開放收款」：
//   NEWEBPAY_MERCHANT_ID  商店代號
//   NEWEBPAY_HASH_KEY     32 字元
//   NEWEBPAY_HASH_IV      16 字元
//   PLAN_AMT              每期金額（1 以上的整數；沒填 = 尚未開放收款）
//   SITE_URL              網站網址，例如 https://xxx.vercel.app（結尾不要加 /）
//   NEWEBPAY_ENV          prod = 正式環境，其他值 = 測試環境
// 全部填好、重新部署後就會自動開放；序號、後台開通等不受影響。
import crypto from 'crypto';

const MERCHANT_ID = process.env.NEWEBPAY_MERCHANT_ID || '';
const KEY = process.env.NEWEBPAY_HASH_KEY || '';   // 32 字元
const IV = process.env.NEWEBPAY_HASH_IV || '';     // 16 字元

// 沒設定 PLAN_AMT 就是 0（尚未開放收款），避免誤用舊的預設金額去扣款
export const PLAN_AMT = Number(process.env.PLAN_AMT || 0);

export const PERIOD_ACTION =
  process.env.NEWEBPAY_ENV === 'prod'
    ? 'https://core.newebpay.com/MPG/period'
    : 'https://ccore.newebpay.com/MPG/period';

/** 回傳「還缺什麼」的說明；設定齊全時回傳 null */
export function paymentProblem() {
  if (!MERCHANT_ID) return '缺少 NEWEBPAY_MERCHANT_ID';
  if (KEY.length !== 32) return 'NEWEBPAY_HASH_KEY 必須是 32 字元';
  if (IV.length !== 16) return 'NEWEBPAY_HASH_IV 必須是 16 字元';
  if (!Number.isInteger(PLAN_AMT) || PLAN_AMT < 1) return 'PLAN_AMT 尚未設定（需為 1 以上的整數）';
  if (!process.env.SITE_URL) return '缺少 SITE_URL';
  return null;
}

/** 藍新收款是否已設定完成 */
export const PAYMENT_READY = paymentProblem() === null;

function assertKeys() {
  if (KEY.length !== 32 || IV.length !== 16) {
    throw new Error('payment_not_configured: ' + (paymentProblem() || 'HASH_KEY / HASH_IV 長度不正確'));
  }
}

export function encrypt(params) {
  assertKeys();
  const qs = new URLSearchParams(params).toString();
  const c = crypto.createCipheriv('aes-256-cbc', KEY, IV);
  return c.update(qs, 'utf8', 'hex') + c.final('hex');
}

export function decrypt(hex) {
  assertKeys();
  const d = crypto.createDecipheriv('aes-256-cbc', KEY, IV);
  return d.update(hex, 'hex', 'utf8') + d.final('utf8');
}
