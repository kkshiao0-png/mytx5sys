// api/me.js —— 回傳目前登入者的帳號資訊（給看盤頁的帳號選單使用）
import { admin, requireUser, isAdmin } from './_lib/auth.js';

export default async function handler(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;

  const { data: sub } = await admin
    .from('subscriptions')
    .select('status,source,current_period_end')
    .eq('user_id', user.id)
    .maybeSingle();

  // 管理員可在後台設定是否顯示倒數天數（settings 不存在時預設顯示）
  const st = await admin.from('settings').select('value').eq('key', 'show_countdown').maybeSingle();
  const showCountdown = !st.data || st.data.value !== '0';

  const isAdm = isAdmin(user);
  const active = !!sub && sub.status === 'active' && !!sub.current_period_end &&
                 new Date(sub.current_period_end) > new Date();

  res.status(200).json({
    email: user.email,
    // 前端對照：admin / paid / trial / invite / manual / none
    role: isAdm ? 'admin' : ((sub && sub.source) || 'none'),
    active: isAdm || active,
    expires: sub ? sub.current_period_end : null,
    showCountdown,
  });
}
