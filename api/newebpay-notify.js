// api/newebpay-notify.js —— 藍新 NotifyURL：首次授權與每期扣款結果都會打到這裡
import { admin } from './_lib/auth.js';
import { decrypt, PLAN_AMT, PAYMENT_READY, paymentProblem } from './_lib/newebpay.js';

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  // 藍新訂單尚未建置完成（環境變數沒填齊）：不處理。回 503 讓藍新稍後重送，設定好之後就不會漏單
  if (!PAYMENT_READY) {
    console.warn('newebpay notify ignored, payment not configured:', paymentProblem());
    return res.status(503).json({ error: 'payment_disabled' });
  }

  try {
    // 藍新以 application/x-www-form-urlencoded 傳送，加密內容在 Period 欄位
    const encrypted = req.body && req.body.Period;
    if (!encrypted || typeof encrypted !== 'string') return res.status(400).end();

    // 解不開（不是藍新送來的、或金鑰不符）→ 400，不要回 500 讓對方一直重送
    let payload;
    try { payload = JSON.parse(decrypt(encrypted)); }
    catch (e) { console.error('newebpay notify: bad payload'); return res.status(400).end(); }
    const r = payload.Result || {};
    console.log('newebpay notify', payload.Status, r.MerchantOrderNo, r.PeriodNo, r.AuthTimes);

    // 授權失敗：不改動資料，原本的有效期限到了自然失效
    if (payload.Status !== 'SUCCESS') return res.status(200).send('OK');

    // 金額核對（欄位存在時才比對）
    const amt = r.PeriodAmt ?? r.AuthAmt;
    if (amt !== undefined && Number(amt) !== PLAN_AMT) {
      console.error('amount mismatch', amt);
      return res.status(200).send('OK');
    }

    const orderNo = r.MerchantOrderNo;
    const { data: order } = await admin
      .from('orders').select('user_id').eq('mer_order_no', orderNo).maybeSingle();
    if (!order) {
      console.error('unknown order', orderNo);
      return res.status(200).send('OK');
    }

    const { data: sub } = await admin
      .from('subscriptions')
      .select('current_period_end,last_auth_key')
      .eq('user_id', order.user_id).maybeSingle();

    // 冪等：藍新可能重送同一筆通知，同一期只延長一次
    const authKey = `${r.PeriodNo || orderNo}|${r.AuthTimes || '0'}|${r.TradeNo || ''}`;
    if (sub && sub.last_auth_key === authKey) return res.status(200).send('OK');

    // 有效期限 = max(現在, 目前到期日) + 1 個月 + 3 天寬限
    const now = new Date();
    const base = sub && sub.current_period_end && new Date(sub.current_period_end) > now
      ? new Date(sub.current_period_end) : now;
    const end = new Date(base);
    end.setMonth(end.getMonth() + 1);

    // 補上 email（新建資料列時需要）
    let email;
    try {
      const { data: u } = await admin.auth.admin.getUserById(order.user_id);
      email = (u && u.user && u.user.email) ? u.user.email.toLowerCase() : undefined;
    } catch (e) { /* 取不到就略過 */ }

    const row = {
      user_id: order.user_id,
      status: 'active',
      source: 'paid',
      period_no: r.PeriodNo || null,
      current_period_end: addDays(end, 3).toISOString(),
      last_auth_key: authKey,
      updated_at: now.toISOString(),
    };
    if (email) row.email = email;

    const { error } = await admin.from('subscriptions').upsert(row, { onConflict: 'user_id' });
    if (error) throw error;

    return res.status(200).send('OK');
  } catch (e) {
    console.error('notify error', e);
    return res.status(500).end(); // 讓藍新稍後重送
  }
}
