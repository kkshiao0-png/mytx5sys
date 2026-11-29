// api/checkout.js —— 建立藍新「定期定額」訂單，回傳要 POST 到藍新的表單欄位
import crypto from 'crypto';
import { admin, requireUser, isSubscribed } from './_lib/auth.js';
import { encrypt, PERIOD_ACTION, PLAN_AMT } from './_lib/newebpay.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  const user = await requireUser(req, res);
  if (!user) return;

  // 修正：isSubscribed 需要整個 user 物件，不是 user.id
  if (await isSubscribed(user)) {
    return res.status(409).json({ error: 'already_subscribed' });
  }

  const site = process.env.SITE_URL; // 例如 https://xxx.vercel.app（結尾不要加 /）
  const orderNo = 'P' + Date.now() + crypto.randomBytes(3).toString('hex'); // 藍新限 30 字元內英數

  const { error } = await admin.from('orders').insert({
    mer_order_no: orderNo,
    user_id: user.id,
  });
  if (error) {
    console.error('checkout order insert error:', error);
    return res.status(500).json({ error: 'order_failed' });
  }

  // 每月扣款日：取今天日期，最多 28 號，避免遇到沒有 29~31 號的月份
  const point = String(Math.min(new Date().getDate(), 28)).padStart(2, '0');

  const postData = encrypt({
    RespondType: 'JSON',
    TimeStamp: Math.floor(Date.now() / 1000),
    Version: '1.5',
    LangType: 'zh-Tw',
    MerOrderNo: orderNo,
    ProdDesc: 'Pro 專業會員',
    PeriodAmt: PLAN_AMT,
    PeriodType: 'M',
    PeriodPoint: point,
    PeriodStartType: 2,            // 2 = 立即以委託金額授權（首期當下扣款），請對照藍新手冊確認
    PeriodTimes: 99,
    ReturnURL: `${site}/api/newebpay-return`,
    NotifyURL: `${site}/api/newebpay-notify`,
    BackURL: `${site}/`,
    PayerEmail: user.email || '',
    EmailModify: 0,
  });

  res.status(200).json({
    action: PERIOD_ACTION,
    fields: {
      MerchantID_: process.env.NEWEBPAY_MERCHANT_ID,
      PostData_: postData,
    },
  });
}
