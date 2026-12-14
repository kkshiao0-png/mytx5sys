// api/_lib/auth.js  （底線開頭的檔案不會變成 API 路由）
import { createClient } from '@supabase/supabase-js';
import { siteMoved, siteMaint } from './sites.js';

export const admin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

// 新用戶第一次登入自動試用天數；環境變數 TRIAL_DAYS=0 代表關閉，未設定預設 7 天
const TRIAL_DAYS =
  process.env.TRIAL_DAYS === undefined || process.env.TRIAL_DAYS === ''
    ? 0
    : Math.max(0, parseInt(process.env.TRIAL_DAYS, 10) || 0);

export function noStore(res) {
  // 已驗證的回應絕對不能被 CDN / 瀏覽器共用快取
  res.setHeader('Cache-Control', 'private, no-store');
}

export function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

/** 管理員名單：Vercel 環境變數 ADMIN_EMAILS（逗號分隔），名單內且 Email 已驗證者視為管理員 */
export function isAdmin(user) {
  const list = (process.env.ADMIN_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return !!user.email && !!user.email_confirmed_at &&
         list.includes(user.email.toLowerCase());
}

/* ===== token 驗證快取：同一個 token 60 秒內只問 Supabase 一次 ===== */
const USER_TTL = 60 * 1000;
const userCache = new Map();    // token -> { user, exp }
const userInflight = new Map(); // token -> Promise（同時進來的相同 token 只查一次）

function jwtExpMs(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return p.exp ? p.exp * 1000 : 0;
  } catch (e) { return 0; }
}

export async function getUserCached(token) {
  const now = Date.now();
  const hit = userCache.get(token);
  if (hit && hit.exp > now) return hit.user;
  if (userInflight.has(token)) return userInflight.get(token);

  const p = admin.auth.getUser(token)
    .then(({ data, error }) => {
      if (error || !data?.user) return null;
      const jwtExp = jwtExpMs(token);
      const exp = Math.min(Date.now() + USER_TTL, jwtExp || Infinity);
      if (exp > Date.now()) {
        if (userCache.size >= 2000) userCache.delete(userCache.keys().next().value);
        userCache.set(token, { user: data.user, exp });
      }
      return data.user;
    })
    .catch(() => null)
    .finally(() => userInflight.delete(token));
  userInflight.set(token, p);
  return p;
}

/** 驗證 JWT，回傳 user；失敗時已回應 401 並回傳 null */
export async function requireUser(req, res) {
  noStore(res);
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) { res.status(401).json({ error: 'login' }); return null; }

  const user = await getUserCached(token);
  if (!user) { res.status(401).json({ error: 'login' }); return null; }
  return user;
}

async function readRow(userId) {
  const { data } = await admin
    .from('subscriptions')
    .select('user_id,email,status,source,current_period_end')
    .eq('user_id', userId)
    .maybeSingle();
  return data || null;
}

/* ===================== 序號自動指派 =====================
 * 後台「設定 → 自動指派序號」開啟後：
 *   1. 新帳號第一次登入（建立資料列時，沒有試用也沒有預先授權）→ 自動指派一組未使用序號
 *   2. 後台產生新序號、或剛開啟這個開關時 → 依註冊順序，補發給還沒有序號的等待中帳號
 * 「指派」只是預留：該帳號仍須自己輸入序號兌換才會有權限，且只有被指派的帳號能兌換這組序號。
 */
export async function autoAssignEnabled() {
  const { data } = await admin.from('settings').select('value').eq('key', 'auto_assign_code').maybeSingle();
  return !!data && data.value === '1';
}

/** 指派一組（最早建立、未使用、未指派）給這個帳號；已有待兌換序號就不重複給。回傳序號或 null */
async function assignOne(userId, email) {
  const { data: has } = await admin.from('license_codes').select('code')
    .eq('assigned_user_id', userId).is('used_at', null).limit(1);
  if (has && has.length) return has[0].code;

  for (let i = 0; i < 3; i++) {                     // 被別的請求搶先時最多重試 3 次
    const { data: pool } = await admin.from('license_codes').select('code')
      .is('used_at', null).is('assigned_user_id', null)
      .order('created_at', { ascending: true }).order('code', { ascending: true }).limit(1);
    if (!pool || !pool.length) return null;
    const { data: got } = await admin.from('license_codes').update({
      assigned_user_id: userId, assigned_email: email || null, assigned_at: new Date().toISOString(),
    }).eq('code', pool[0].code).is('used_at', null).is('assigned_user_id', null).select('code');
    if (got && got.length) return got[0].code;
  }
  return null;
}

/** 新帳號第一次登入時呼叫；開關關閉或沒有可用序號就什麼都不做 */
export async function autoAssignCodeForUser(userId, email) {
  if (!(await autoAssignEnabled())) return null;
  return assignOne(userId, email);
}

/** 補發：把「還沒有序號、也沒有權限」的等待中帳號，依註冊順序各指派一組。回傳指派組數 */
export async function assignWaitingCodes() {
  if (!(await autoAssignEnabled())) return 0;
  const { data: rows, error } = await admin.from('subscriptions')
    .select('user_id,email')
    .eq('source', 'none').eq('status', 'inactive').eq('skip_auto_code', false)
    .order('updated_at', { ascending: true }).limit(500);
  if (error) { console.error('assignWaitingCodes:', error.message); return 0; }

  const adminList = (process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  let n = 0;
  for (const r of rows || []) {
    if (r.email && adminList.includes(String(r.email).toLowerCase())) continue;
    const { data: has } = await admin.from('license_codes').select('code')
      .eq('assigned_user_id', r.user_id).is('used_at', null).limit(1);
    if (has && has.length) continue;                // 已經有待兌換的序號
    const code = await assignOne(r.user_id, r.email);
    if (!code) break;                               // 序號用完了
    n++;
  }
  return n;
}

// 第一次出現的使用者：先看有沒有預先授權，沒有就給自動試用，都沒有就建立一筆 inactive
async function createInitialRow(user) {
  const email = (user.email || '').toLowerCase();
  const now = new Date();
  let status = 'inactive', end = null, source = 'none', claimedInvite = false;

  if (email && user.email_confirmed_at) {
    const { data: inv } = await admin
      .from('invites').select('*').eq('email', email).is('used_at', null).maybeSingle();
    if (inv) {
      // 匯入的預先授權帶有固定到期日（expires_at）與原本的來源；一般預先授權則從現在起算天數
      const exp = inv.expires_at ? new Date(inv.expires_at) : null;
      status = 'active';
      end = (exp && !isNaN(exp) ? exp : addDays(now, inv.days)).toISOString();
      source = ['paid', 'code', 'manual', 'trial'].includes(inv.source) ? inv.source : 'invite';
      claimedInvite = true;
    }
  }
  if (!claimedInvite && TRIAL_DAYS > 0) {
    status = 'active'; end = addDays(now, TRIAL_DAYS).toISOString(); source = 'trial';
  }

  // ignoreDuplicates：同時有多個請求時只會有一個成功建立
  await admin.from('subscriptions').upsert(
    { user_id: user.id, email, status, source, current_period_end: end, updated_at: now.toISOString() },
    { onConflict: 'user_id', ignoreDuplicates: true }
  );
  if (claimedInvite) {
    await admin.from('invites').update({ used_at: now.toISOString() }).eq('email', email);
  }
  // 沒有試用、也沒有預先授權的新帳號：若後台開啟「自動指派序號」，預留一組給他（仍須本人兌換）
  if (source === 'none') {
    try { await autoAssignCodeForUser(user.id, email); }
    catch (e) { console.error('auto assign code failed:', e && e.message ? e.message : e); }   // 不能影響登入
  }
  return readRow(user.id);
}

/**
 * 回傳 { admin, active, source, expires, row }
 * - 管理員：永遠 active；沒有資料列時不建立（到期日顯示無期限）
 * - 其他人：沒有資料列就走「預先授權 / 自動試用」建立
 */
const ACCESS_TTL = 60 * 1000;
const accessCache = new Map();   // userId -> { v, exp }

export async function getAccess(user) {
  const hit = accessCache.get(user.id);
  if (hit && hit.exp > Date.now()) return hit.v;

  const isAdm = isAdmin(user);
  let row = await readRow(user.id);
  if (!row && !isAdm) row = await createInitialRow(user);

  const live = !!row && row.status === 'active' && !!row.current_period_end &&
               new Date(row.current_period_end) > new Date();
  const result = {
    admin: isAdm,
    active: isAdm || live,
    source: row ? row.source : null,
    expires: row ? row.current_period_end : null,
    row,
  };

  // 只快取「有效」的結果：剛兌換序號 / 付款完成時不會被舊的「未開通」卡住
  if (result.active) {
    const end = row && row.current_period_end ? new Date(row.current_period_end).getTime() : Infinity;
    const exp = Math.min(Date.now() + ACCESS_TTL, end);
    if (accessCache.size >= 5000) accessCache.clear();
    accessCache.set(user.id, { v: result, exp });
  }
  return result;
}

export async function isSubscribed(user) {
  return (await getAccess(user)).active;
}

/* ===================== 裝置登入限制 =====================
 * 後台設定（settings 資料表）：
 *   device_mode   off 不限制 / single 單一裝置（新裝置登入踢掉舊的）/ limit 限制同時在線數量
 *   device_limit  limit 模式的上限台數
 * 每個瀏覽器有自己的 device_id（存在 localStorage），登入看盤頁（/api/app）時登記到 devices 資料表。
 * 之後每次呼叫 /api/quote 都會檢查該裝置是否仍有效。管理員帳號不受限制。
 */
const ONLINE_MS = 5 * 60 * 1000;   // 超過 5 分鐘沒有任何請求就視為離線，不佔名額
const TOUCH_MS = 120 * 1000;       // last_seen 最多每 120 秒更新一次，減少寫入（仍小於 ONLINE_MS）
const OK_CACHE_MS = 30 * 1000;     // 通過檢查的結果快取 30 秒，避免每次報價都查資料庫
const okCache = new Map();         // "user|device" -> 快取到期時間
let policyCache = { at: 0, v: { mode: 'off', limit: 2 } };

async function getDevicePolicy() {
  if (Date.now() - policyCache.at < 60000) return policyCache.v;
  const { data } = await admin.from('settings').select('key,value').in('key', ['device_mode', 'device_limit']);
  const m = Object.fromEntries((data || []).map(r => [r.key, r.value]));
  const mode = (m.device_mode === 'single' || m.device_mode === 'limit') ? m.device_mode : 'off';
  const limit = Math.min(20, Math.max(1, parseInt(m.device_limit, 10) || 2));
  policyCache = { at: Date.now(), v: { mode, limit } };
  return policyCache.v;
}

export const DEVICE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/* 線上人數：不管有沒有開裝置限制，都記錄每台裝置最後活動時間（後台「目前線上」用）
 * 每台裝置最多每 60 秒寫一次資料庫；寫入失敗不影響看盤
 * online_since：這次連續在線從什麼時候開始（中斷超過 5 分鐘就重新起算），給後台顯示「已在線多久」 */
const presence = new Map();        // "user|device" -> 上次寫入時間
let hasSinceCol = true;            // devices 還沒有 online_since 欄位時自動退回舊寫法
async function writeDevice(fields, isNew) {
  const run = f => isNew
    ? admin.from('devices').upsert(f, { onConflict: 'user_id,device_id' })
    : admin.from('devices').update(f).eq('user_id', f.user_id).eq('device_id', f.device_id);
  if (hasSinceCol) {
    const r = await run(fields);
    if (!r.error || !/online_since/.test(r.error.message || '')) return r;
    hasSinceCol = false;
  }
  const { online_since, ...rest } = fields;
  return run(rest);
}
// 依上一次活動時間決定 online_since：仍在同一段連續在線就不動，否則從現在起算
const sinceField = (seenMs, nowMs) => (!seenMs || nowMs - seenMs > ONLINE_MS) ? { online_since: new Date(nowMs).toISOString() } : {};

async function touchPresence(user, req) {
  const id = String(req.headers['x-device-id'] || '');
  if (!DEVICE_ID_RE.test(id)) return;
  const ck = user.id + '|' + id, now = Date.now();
  const prev = presence.get(ck) || 0;
  if (prev > now - TOUCH_MS) return;
  if (presence.size > 5000) presence.clear();
  presence.set(ck, now);
  try {
    // 這個實體 5 分鐘內才寫過 → 仍是同一段連續在線，直接 update，省掉一次 select
    if (prev && now - prev <= ONLINE_MS) {
      await writeDevice({ user_id: user.id, device_id: id, last_seen: new Date(now).toISOString() }, false);
      return;
    }
    const { data: row } = await admin.from('devices').select('last_seen')
      .eq('user_id', user.id).eq('device_id', id).maybeSingle();
    const seen = row ? new Date(row.last_seen).getTime() : 0;
    await writeDevice({
      user_id: user.id, device_id: id,
      user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
      last_seen: new Date(now).toISOString(),
      ...sinceField(seen, now),
    }, true);
  } catch (e) { /* 不能影響看盤 */ }
}

/**
 * 檢查裝置。register=true 代表「這是登入看盤頁」，可以登記新裝置；
 * register=false（報價請求）時，沒登記過的裝置會被拒絕（例如已被踢掉）。
 * 回傳 { ok:true } 或 { ok:false, code, limit? }
 */
export async function checkDevice(user, req, register) {
  const policy = await getDevicePolicy();
  if (policy.mode === 'off' || isAdmin(user)) { await touchPresence(user, req); return { ok: true }; }

  const id = String(req.headers['x-device-id'] || '');
  if (!DEVICE_ID_RE.test(id)) return { ok: false, code: 'device' };

  const ck = user.id + '|' + id;
  if (!register && (okCache.get(ck) || 0) > Date.now()) return { ok: true };

  const now = new Date(), nowMs = now.getTime();
  const { data: row } = await admin.from('devices').select('last_seen')
    .eq('user_id', user.id).eq('device_id', id).maybeSingle();
  const seen = row ? new Date(row.last_seen).getTime() : 0;

  const pass = () => {
    if (okCache.size > 5000) okCache.clear();
    okCache.set(ck, Date.now() + OK_CACHE_MS);
    return { ok: true };
  };
  const touch = async () => {
    if (nowMs - seen > TOUCH_MS) {
      await writeDevice({ user_id: user.id, device_id: id, last_seen: now.toISOString(), ...sinceField(seen, nowMs) }, false);
    }
  };
  const save = () => writeDevice({
    user_id: user.id, device_id: id,
    user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
    last_seen: now.toISOString(),
    ...sinceField(seen, nowMs),
  }, true);

  if (register) {
    // 順手清掉 30 天沒出現的舊紀錄
    await admin.from('devices').delete().eq('user_id', user.id)
      .lt('last_seen', new Date(nowMs - 30 * 86400000).toISOString());
  }

  // 單一裝置：登入的新裝置留下，其他全部踢掉
  if (policy.mode === 'single') {
    if (register) {
      await save();
      await admin.from('devices').delete().eq('user_id', user.id).neq('device_id', id);
      return pass();
    }
    if (!row) return { ok: false, code: 'device_kicked' };
    await touch();
    return pass();
  }

  // 限制同時在線數量：超過上限就擋下新裝置
  if (!register && !row) return { ok: false, code: 'device_kicked' };
  if (row && nowMs - seen < ONLINE_MS) { await touch(); return pass(); }

  const since = new Date(nowMs - ONLINE_MS).toISOString();
  const { count } = await admin.from('devices')
    .select('device_id', { count: 'exact', head: true })
    .eq('user_id', user.id).neq('device_id', id).gt('last_seen', since);
  if ((count || 0) >= policy.limit) return { ok: false, code: 'device_limit', limit: policy.limit };

  await save();
  return pass();
}

/** 驗證登入 + 訂閱有效 + 裝置限制；失敗時已回應 401 / 402 / 409 並回傳 null */
export async function requireSubscription(req, res, opts = {}) {
  const user = await requireUser(req, res);
  if (!user) return null;
  // 這個網站已被後台關閉（導向到另一個網站）：一般會員不能在這裡看盤或抓報價；管理員不受影響
  if (!isAdmin(user)) {
    const mv = await siteMoved(req, admin);
    // 用 401：還開著舊版看盤頁的人收到 401 會自動重新整理，重新整理後就會被轉到新網站
    if (mv) { res.status(401).json({ error: 'moved', to: mv.to, notice: mv.notice }); return null; }
    // 關機維護中：一般會員不能看盤、不能抓報價（不消耗用量）；管理員不受影響
    const mt = await siteMaint(admin);
    if (mt) { res.status(503).json({ error: 'maintenance', text: mt.text, until: mt.until || null }); return null; }
  }
  if (!(await getAccess(user)).active) {
    res.status(402).json({ error: 'subscribe' });
    return null;
  }
  const dv = await checkDevice(user, req, !!opts.register);
  if (!dv.ok) {
    res.status(409).json({ error: dv.code, limit: dv.limit });
    return null;
  }
  return user;
}
