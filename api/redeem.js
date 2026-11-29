// api/redeem.js —— 會員輸入序號兌換使用天數（需已登入；序號只能使用一次）
import { admin, requireUser, addDays } from './_lib/auth.js';

// 防止亂猜序號：同一個帳號 10 分鐘內失敗 8 次就先擋下（各執行個體各自計算，屬於盡力而為）
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_MAX = 8;
const fails = new Map();   // user_id -> [失敗時間...]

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

/** 允許貼上時夾帶空白、小寫、或沒有橫線；統一成 XXXX-XXXX-XXXX，格式不對回傳 null */
export function normalizeCode(input) {
  const raw = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z2-9]{12}$/.test(raw)) return null;
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const user = await requireUser(req, res);
  if (!user) return;

  try {
    let b = req.body || {};
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }

    if (tooMany(user.id)) return res.status(429).json({ error: 'too_many' });

    const code = normalizeCode(b.code);
    if (!code) { addFail(user.id); return res.status(400).json({ error: 'format' }); }

    const email = (user.email || '').toLowerCase();
    const now = new Date();

    // 先「搶」序號：只有 used_at 還是空的才會更新成功，同一組序號不可能被兩個人同時兌換
    // 已被指派給某帳號的序號，只有該帳號能兌換；沒指派的任何人都能兌換
    const claim = (restrict) => {
      let q = admin.from('license_codes')
        .update({ used_by: user.id, used_email: email || null, used_at: now.toISOString() })
        .eq('code', code).is('used_at', null);
      if (restrict) q = q.or('assigned_user_id.is.null,assigned_user_id.eq.' + user.id);
      return q.select('code,days');
    };
    let { data: claimed, error: claimErr } = await claim(true);
    // 還沒執行新版 schema.sql（沒有 assigned_user_id 欄位）時，退回舊的比對方式
    if (claimErr && /assigned_user_id/.test(claimErr.message || '')) ({ data: claimed, error: claimErr } = await claim(false));
    if (claimErr) throw claimErr;
    if (!claimed || !claimed.length) {
      addFail(user.id);
      return res.status(404).json({ error: 'invalid' });   // 不存在或已被使用（不特別區分，避免被拿來探測）
    }
    const days = claimed[0].days;

    // 延長有效期限：目前還有效就從到期日往後加，否則從現在起算
    try {
      const { data: row, error: selErr } = await admin.from('subscriptions')
        .select('user_id,source,current_period_end').eq('user_id', user.id).maybeSingle();
      if (selErr) throw selErr;

      const cur = row && row.current_period_end ? new Date(row.current_period_end) : null;
      const live = !!cur && cur > now;
      const end = addDays(live ? cur : now, days).toISOString();

      const { error: upErr } = await admin.from('subscriptions').upsert({
        user_id: user.id,
        email,
        status: 'active',
        // 付費中的訂閱戶兌換序號時維持「付費」，其他一律標示為序號會員
        source: row && row.source === 'paid' && live ? 'paid' : 'code',
        current_period_end: end,
        updated_at: now.toISOString(),
      }, { onConflict: 'user_id' });
      if (upErr) throw upErr;

      return res.status(200).json({ ok: true, days, expires: end });
    } catch (e) {
      // 開通失敗就把序號還回去，讓使用者可以再試一次
      await admin.from('license_codes')
        .update({ used_by: null, used_email: null, used_at: null }).eq('code', code);
      throw e;
    }
  } catch (e) {
    console.error('redeem error:', e);
    return res.status(500).json({ error: 'server' });
  }
}
