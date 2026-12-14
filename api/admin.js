// api/admin.js —— 管理後台 API（只有 ADMIN_EMAILS 名單內的人能用）
import { SITES, normSite, NOTICE_MAX, parseAnnounce, MARQUEE_MAX, parseMarquee, parseMaint, MAINT_DEFAULT, normRanges, schedState } from './_lib/sites.js';
import crypto from 'crypto';
import { admin, requireUser, isAdmin, addDays, assignWaitingCodes } from './_lib/auth.js';
import { queryReady, findTrade, queryRaw, parsePayTime, ORDER_RE, PLANS, IS_PROD, addMonths, twDate } from './_lib/newebpay-query.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// 系統一律用 Google 登入：只輸入帳號（沒有 @）時自動補上 @gmail.com；不像 Gmail 帳號的維持原樣（之後會被判定格式錯誤）
function normEmail(v) {
  let e = String(v || '').trim().toLowerCase();
  if (e && !e.includes('@') && /^[a-z0-9.]{6,30}$/.test(e)) e += '@gmail.com';   // Gmail 帳號 6～30 字元
  return e;
}
// 開通 / 延長單一帳號：已登入過 → 直接延長；還沒登入過 → 建立預先授權。回傳 'extended' / 'invited'
async function grantOne(email, days, forever, note, opts = {}) {
  const now = new Date();
  const { data: row, error: selErr } = await admin.from('subscriptions')
    .select('user_id,current_period_end,source').eq('email', email).maybeSingle();
  if (selErr) throw new Error('查詢帳號失敗：' + selErr.message);

  if (row) {
    const cur = row.current_period_end ? new Date(row.current_period_end) : null;
    const base = !forever && cur && cur > now ? cur : now;
    const { error } = await admin.from('subscriptions').update({
      status: 'active',
      current_period_end: addDays(base, days).toISOString(),
      source: opts.paid ? 'paid' : keepSource(row.source),
      updated_at: now.toISOString(),
    }).eq('user_id', row.user_id);
    if (error) throw new Error('更新帳號失敗：' + error.message);
    return 'extended';
  }

  const { error } = await admin.from('invites').upsert({
    email, days, note: note ? String(note).slice(0, 100) : null,
    created_at: now.toISOString(), used_at: null,
  }, { onConflict: 'email' });
  if (error) throw new Error('建立預先授權失敗：' + error.message);
  return 'invited';
}
// 後台改到期日 / 加天數時的來源：保留原本的（付費 / 序號 / 受邀 / 手動），
// 只有「沒有來源」或「試用」才標成手動
function keepSource(src) {
  return src && src !== 'none' && src !== 'trial' ? src : 'manual';
}
// 1 個月 = 從今天起算的實際天數（例如 11/21 → 12/21 = 30 天）
function monthsToDays(m) {
  const now = new Date(), end = new Date(now);
  end.setMonth(end.getMonth() + m);
  return Math.round((end - now) / 86400000);
}
const ONLINE_MS = 5 * 60 * 1000;   // 與 auth.js 一致：5 分鐘內有請求視為在線

// 序號：12 碼大寫英數（不含容易混淆的 0 O 1 I），顯示成 XXXX-XXXX-XXXX
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// 批次操作用：檢查序號清單（去重、格式、數量），不合格回傳 null
function cleanCodeList(v) {
  if (!Array.isArray(v)) return null;
  const list = [...new Set(v.map(x => String(x || '').trim().toUpperCase()))];
  if (!list.length || list.length > 1000) return null;
  return list.every(c => /^[A-Z0-9-]{12,20}$/.test(c)) ? list : null;
}
// 每 100 組一批，避免網址太長
function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }
function makeCode() {
  let s = '';
  for (let i = 0; i < 12; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}

function dbFail(res, where, error) {
  console.error('admin db error [' + where + ']:', error);
  return res.status(500).json({ error: 'db', where, detail: error && error.message ? error.message : String(error) });
}

async function run(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;
  if (!isAdmin(user)) return res.status(403).json({ error: 'forbidden' });

  // 列表
  if (req.method === 'GET') {
    const [subs, invites, st, dev, codes] = await Promise.all([
      admin.from('subscriptions')
        .select('user_id,email,status,source,current_period_end,updated_at')
        .order('updated_at', { ascending: false }).limit(500),
      admin.from('invites')
        .select('email,days,note,created_at,used_at')
        .order('created_at', { ascending: false }).limit(500),
      admin.from('settings').select('key,value')
        .in('key', ['show_countdown', 'device_mode', 'device_limit', 'auto_assign_code', 'show_admins', 'redirect_to', 'redirect_notice', 'announce', 'marquee', 'maintenance']),
      admin.from('devices').select('user_id,device_id,user_agent,last_seen,online_since')
        .order('last_seen', { ascending: false }).limit(5000),
      admin.from('license_codes')
        .select('code,days,note,created_at,used_email,used_at,assigned_email,assigned_at')
        .order('created_at', { ascending: false }).limit(1000),
    ]);
    // 還沒執行新版 schema.sql（缺 assigned_* 欄位）時，退回舊欄位，序號清單才不會整個消失
    if (codes.error) {
      const old = await admin.from('license_codes')
        .select('code,days,note,created_at,used_email,used_at')
        .order('created_at', { ascending: false }).limit(1000);
      codes.data = old.data;
    }
    if (dev.error) {             // 還沒加 online_since 欄位：退回舊欄位
      const old = await admin.from('devices').select('user_id,device_id,user_agent,last_seen')
        .order('last_seen', { ascending: false }).limit(5000);
      dev.data = old.data;
    }
    if (subs.error) return dbFail(res, 'list subscriptions', subs.error);
    if (invites.error) return dbFail(res, 'list invites', invites.error);

    // 藍新訂單兌換紀錄（給帳號旁的 i 圖示顯示）；資料表不存在時當作空清單
    const ords = await admin.from('order_redemptions')
      .select('mer_order_no,user_id,email,months,amt,pay_time,created_at')
      .order('created_at', { ascending: false }).limit(1000);

    // 系統管理員（Vercel 環境變數 ADMIN_EMAILS）＋各自的登入資訊；查不到登入資料時只回 Email
    const adminEmails = [...new Set((process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean))];
    const admins = adminEmails.map(email => ({ email }));
    const logins = {};               // user_id -> 最後登入時間（Google 登入）
    try {
      const want = new Set(adminEmails);
      for (let page = 1; page <= 5; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error || !data || !data.users) break;
        data.users.forEach(u => {
          if (u.last_sign_in_at) logins[u.id] = u.last_sign_in_at;
          const e = (u.email || '').toLowerCase();
          if (!want.has(e)) return;
          want.delete(e);
          Object.assign(admins.find(a => a.email === e), {
            user_id: u.id,
            confirmed: !!u.email_confirmed_at,
            created_at: u.created_at || null,
            last_sign_in_at: u.last_sign_in_at || null,
          });
        });
        if (data.users.length < 1000) break;
      }
    } catch (e) { console.error('list admins:', e && e.message ? e.message : e); }

    // settings / devices 資料表不存在時一律當作預設值
    const m = Object.fromEntries((st.data || []).map(r => [r.key, r.value]));
    // 在線台數（5 分鐘內有活動）＋每個帳號的裝置使用紀錄（最近 30 天內出現過的裝置）
    const online = {}, devices = {}, sinceMs = Date.now() - ONLINE_MS;
    (dev.data || []).forEach(d => {
      const on = new Date(d.last_seen).getTime() > sinceMs;
      if (on) online[d.user_id] = (online[d.user_id] || 0) + 1;
      const list = devices[d.user_id] || (devices[d.user_id] = []);
      if (list.length < 10) list.push({ ua: d.user_agent || '', last_seen: d.last_seen, online_since: on ? (d.online_since || null) : null, online: on });
    });

    return res.status(200).json({
      subs: subs.data || [],
      invites: invites.data || [],
      codes: codes.data || [],          // license_codes 資料表還沒建立時當作空清單
      orders: ords.error ? [] : (ords.data || []),
      showCountdown: m.show_countdown !== '0',
      showAdmins: m.show_admins === '1',
      admins,
      autoAssign: m.auto_assign_code === '1',
      deviceMode: (m.device_mode === 'single' || m.device_mode === 'limit') ? m.device_mode : 'off',
      deviceLimit: Math.min(20, Math.max(1, parseInt(m.device_limit, 10) || 2)),
      sites: SITES,
      redirectTo: SITES.includes(normSite(m.redirect_to)) ? normSite(m.redirect_to) : '',
      redirectNotice: m.redirect_notice || '',
      announce: parseAnnounce(m.announce),
      marquee: parseMarquee(m.marquee),
      maintenance: (() => { const mt = parseMaint(m.maintenance); return Object.assign(mt, { defaultText: MAINT_DEFAULT, schedNow: schedState(mt.sched) }); })(),
      online,
      devices,
      logins,
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });

  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }

  // 系統設定
  if (b.action === 'set_setting') {
    let val;
    if (b.key === 'show_countdown') {
      val = b.value ? '1' : '0';
    } else if (b.key === 'device_mode') {
      if (!['off', 'single', 'limit'].includes(b.value)) return res.status(400).json({ error: 'value' });
      val = b.value;
    } else if (b.key === 'auto_assign_code' || b.key === 'show_admins') {
      val = b.value ? '1' : '0';
    } else if (b.key === 'device_limit') {
      const n = parseInt(b.value, 10);
      if (!(n >= 1 && n <= 20)) return res.status(400).json({ error: 'value', detail: '台數請填 1～20' });
      val = String(n);
    } else if (b.key === 'maintenance') {
      // 關機維護：{ on, text, sched:{ on, ranges } }；只帶部分欄位時保留其他原本的設定
      const v = b.value || {};
      const { data: prevRow } = await admin.from('settings').select('value').eq('key', 'maintenance').maybeSingle();
      const prev = parseMaint(prevRow && prevRow.value);
      const text = 'text' in v ? String(v.text || '').replace(/\r\n?/g, '\n').trim() : prev.text;
      if (text.length > NOTICE_MAX) return res.status(400).json({ error: 'value', detail: '維護說明最多 ' + NOTICE_MAX + ' 字' });
      let sched = prev.sched;
      if (v.sched) {
        const ranges = normRanges(v.sched.ranges);
        if ((v.sched.ranges || []).length !== ranges.length) return res.status(400).json({ error: 'value', detail: '排程時段格式不正確' });
        if (v.sched.on && !ranges.some(r => r.on)) return res.status(400).json({ error: 'value', detail: '請至少啟用一個維護時段' });
        sched = { on: !!v.sched.on, ranges };
      }
      val = JSON.stringify({ on: 'on' in v ? !!v.on : prev.on, text, sched, at: new Date().toISOString() });
    } else if (b.key === 'marquee') {
      // 跑馬燈：{ mode: off / admin / all, text }
      const v = b.value || {}, text = String(v.text || '').replace(/\s*[\r\n]+\s*/g, '　').trim();
      const mode = ['off', 'admin', 'all'].includes(v.mode) ? v.mode : 'off';
      if (text.length > MARQUEE_MAX) return res.status(400).json({ error: 'value', detail: '跑馬燈最多 ' + MARQUEE_MAX + ' 字' });
      if (mode !== 'off' && !text) return res.status(400).json({ error: 'value', detail: '請先輸入跑馬燈內容' });
      val = JSON.stringify({ mode, text });
    } else if (b.key === 'announce') {
      // 全站公告：{ mode: off / admin / all, text }。內容有改、或從不顯示改成顯示 → 換新編號，看過的人會再看到一次
      const v = b.value || {}, text = String(v.text || '').replace(/\r\n?/g, '\n').trim();
      const mode = ['off', 'admin', 'all'].includes(v.mode) ? v.mode : (v.on ? 'all' : 'off');
      if (text.length > NOTICE_MAX) return res.status(400).json({ error: 'value', detail: '公告最多 ' + NOTICE_MAX + ' 字' });
      if (mode !== 'off' && !text) return res.status(400).json({ error: 'value', detail: '請先輸入公告內容' });
      const { data: prevRow } = await admin.from('settings').select('value').eq('key', 'announce').maybeSingle();
      const prev = parseAnnounce(prevRow && prevRow.value);
      const id = (text !== prev.text || (mode !== 'off' && prev.mode === 'off') || !prev.id) ? String(Date.now()) : prev.id;
      const delay = Math.min(600, Math.max(0, Math.round(+v.delay))) || (+v.delay === 0 ? 0 : 5);
      val = JSON.stringify({ mode, id, text, delay });
    } else if (b.key === 'redirect_notice') {
      val = String(b.value || '').replace(/\r\n?/g, '\n').trim();
      if (val.length > NOTICE_MAX) return res.status(400).json({ error: 'value', detail: '公告最多 ' + NOTICE_MAX + ' 字' });
    } else if (b.key === 'redirect_to') {
      val = b.value ? normSite(b.value) : '';
      if (b.value && !SITES.includes(val)) return res.status(400).json({ error: 'value', detail: '網址不在 SITE_URLS 清單內' });
    } else {
      return res.status(400).json({ error: 'key' });
    }
    const { error } = await admin.from('settings').upsert(
      { key: b.key, value: val, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    if (error) return dbFail(res, 'set setting', error);
    // 剛開啟「自動指派序號」：把現有等待中的帳號補發序號
    if (b.key === 'auto_assign_code' && val === '1') {
      let assigned = 0;
      try { assigned = await assignWaitingCodes(); } catch (e) { console.error('assignWaitingCodes:', e); }
      return res.status(200).json({ ok: true, assigned });
    }
    return res.status(200).json({ ok: true });
  }

  // 產生序號
  if (b.action === 'create_codes') {
    const count = parseInt(b.count, 10), days = parseInt(b.days, 10);
    if (!(count >= 1 && count <= 100)) return res.status(400).json({ error: 'count', detail: '數量請填 1～100' });
    if (!(days >= 1 && days <= 3650)) return res.status(400).json({ error: 'days', detail: '天數請填 1～3650' });
    const note = b.note ? String(b.note).slice(0, 100) : null;
    const nowIso = new Date().toISOString();
    for (let attempt = 0; attempt < 3; attempt++) {
      const list = Array.from({ length: count }, () => makeCode());
      const { error } = await admin.from('license_codes')
        .insert(list.map(code => ({ code, days, note, created_at: nowIso })));
      if (!error) {
        let assigned = 0;       // 開啟「自動指派」時，新序號會優先發給等待中的帳號
        try { assigned = await assignWaitingCodes(); } catch (e) { console.error('assignWaitingCodes:', e); }
        return res.status(200).json({ ok: true, assigned, codes: list.map(code => ({ code, days })) });
      }
      if (error.code !== '23505') return dbFail(res, 'create codes', error);   // 只有序號重複才重試
    }
    return res.status(500).json({ error: 'db', where: 'create codes', detail: '產生序號重複，請再試一次' });
  }

  // 釋放序號：把「已指派、尚未兌換」的序號放回可用清單；這些帳號之後不會再被自動指派
  if (b.action === 'release_codes') {
    const list = cleanCodeList(b.codes);
    if (!list) return res.status(400).json({ error: 'codes', detail: '序號清單不正確（1～1000 組）' });
    let released = 0;
    for (const part of chunk(list, 100)) {
      const { data: rows, error: selErr } = await admin.from('license_codes')
        .select('code,assigned_user_id').in('code', part).is('used_at', null).not('assigned_user_id', 'is', null);
      if (selErr) return dbFail(res, 'select assigned codes', selErr);
      if (!rows || !rows.length) continue;
      const uids = [...new Set(rows.map(r => r.assigned_user_id))];
      const { data, error } = await admin.from('license_codes')
        .update({ assigned_user_id: null, assigned_email: null, assigned_at: null })
        .in('code', rows.map(r => r.code)).is('used_at', null).select('code');
      if (error) return dbFail(res, 'release codes', error);
      released += (data || []).length;
      await admin.from('subscriptions').update({ skip_auto_code: true }).in('user_id', uids);
    }
    return res.status(200).json({ ok: true, released });
  }

  // 批次刪除序號（一次最多 1000 組）
  if (b.action === 'delete_codes') {
    const list = cleanCodeList(b.codes);
    if (!list) return res.status(400).json({ error: 'codes', detail: '序號清單不正確（1～1000 組）' });
    let deleted = 0;
    for (const part of chunk(list, 100)) {
      const { data, error } = await admin.from('license_codes').delete().in('code', part).select('code');
      if (error) return dbFail(res, 'delete codes', error);
      deleted += (data || []).length;
    }
    return res.status(200).json({ ok: true, deleted });
  }

  // 批次修改序號的天數 / 備註（只改「未使用」的；已使用的會略過）
  if (b.action === 'update_codes') {
    const list = cleanCodeList(b.codes);
    if (!list) return res.status(400).json({ error: 'codes', detail: '序號清單不正確（1～1000 組）' });
    const patch = {};
    if (b.days !== undefined && b.days !== null && b.days !== '') {
      const d = parseInt(b.days, 10);
      if (!(d >= 1 && d <= 3650)) return res.status(400).json({ error: 'days', detail: '天數請填 1～3650' });
      patch.days = d;
    }
    if (b.note !== undefined && b.note !== null) patch.note = String(b.note).trim().slice(0, 100) || null;
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing', detail: '沒有要修改的內容' });
    let updated = 0;
    for (const part of chunk(list, 100)) {
      const { data, error } = await admin.from('license_codes')
        .update(patch).in('code', part).is('used_at', null).select('code');
      if (error) return dbFail(res, 'update codes', error);
      updated += (data || []).length;
    }
    return res.status(200).json({ ok: true, updated });
  }

  // 刪除序號
  if (b.action === 'delete_code') {
    const code = String(b.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{12,20}$/.test(code)) return res.status(400).json({ error: 'code' });
    const { error } = await admin.from('license_codes').delete().eq('code', code);
    if (error) return dbFail(res, 'delete code', error);
    return res.status(200).json({ ok: true });
  }

  // ===== 帳號權限匯出（搬到另一個網站 / Supabase 專案用）=====
  // 只匯出「有效」的會員：帳號、來源、到期日。已過期、已停用的不匯出
  if (b.action === 'export_accounts') {
    const nowMs = Date.now(), accounts = [], seen = new Set();
    const skipped = { expired: 0, inactive: 0, no_email: 0 };
    for (let from = 0; from < 50000; from += 1000) {
      const { data, error } = await admin.from('subscriptions')
        .select('email,status,source,current_period_end')
        .order('user_id', { ascending: true }).range(from, from + 999);
      if (error) return dbFail(res, 'export subscriptions', error);
      for (const r of data || []) {
        const email = String(r.email || '').trim().toLowerCase();
        if (!email) { skipped.no_email++; continue; }
        if (r.status !== 'active') { skipped.inactive++; continue; }
        if (!r.current_period_end || new Date(r.current_period_end).getTime() <= nowMs) { skipped.expired++; continue; }
        seen.add(email);
        accounts.push({ email, source: r.source || 'manual', expires: new Date(r.current_period_end).toISOString() });
      }
      if (!data || data.length < 1000) break;
    }
    // 還沒登入過的預先授權也一起帶走
    const inv = await admin.from('invites').select('*').is('used_at', null).limit(5000);
    if (inv.error) return dbFail(res, 'export invites', inv.error);
    for (const r of inv.data || []) {
      const email = String(r.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      const item = { email, source: r.source || 'invite' };
      if (r.expires_at) {
        if (new Date(r.expires_at).getTime() <= nowMs) continue;
        item.expires = new Date(r.expires_at).toISOString();
      } else item.days = r.days;
      accounts.push(item);
    }
    return res.status(200).json({ app: 'mysys-accounts', version: 1, exported_at: new Date().toISOString(), skipped, accounts });
  }

  // ===== 帳號權限匯入 =====
  // 只會「延長」：已有同等或更長期限的帳號不動；已登入過 → 直接更新到期日；還沒登入過 → 建立預先授權（保留原到期日與來源）
  // dry:true 只預覽、不寫入
  if (b.action === 'import_accounts') {
    const dry = b.dry === true;
    const raw = Array.isArray(b.accounts) ? b.accounts : [];
    if (!raw.length || raw.length > 300) return res.status(400).json({ error: 'accounts', detail: '一次 1～300 筆' });
    const now = new Date(), nowMs = now.getTime(), results = [], todo = [], seen = new Set();
    const SRC = ['paid', 'code', 'invite', 'manual', 'trial'];

    for (const it of raw) {
      const o = it || {};
      const email = normEmail(o.email);
      if (!EMAIL_RE.test(email)) { results.push({ email: email || '(空白)', status: 'bad', msg: 'Email 格式不正確' }); continue; }
      if (seen.has(email)) { results.push({ email, status: 'skipped', msg: '名單內重複' }); continue; }
      seen.add(email);
      let end = null;
      if (o.expires) {
        const d = new Date(o.expires);
        if (!isNaN(d) && d.getFullYear() >= 2000 && d.getFullYear() <= 2200) end = d;
      } else if (Number.isInteger(+o.days) && +o.days >= 1 && +o.days <= 36500) end = addDays(now, +o.days);
      if (!end) { results.push({ email, status: 'bad', msg: '到期日不正確' }); continue; }
      if (end.getTime() <= nowMs) { results.push({ email, status: 'skipped', msg: '已過期' }); continue; }
      todo.push({ email, end, source: SRC.includes(o.source) ? o.source : 'manual' });
    }

    // 查目前已有的資料
    const subMap = new Map(), invMap = new Map();
    for (const part of chunk(todo.map(t => t.email), 100)) {
      const s = await admin.from('subscriptions').select('user_id,email,status,current_period_end').in('email', part);
      if (s.error) return dbFail(res, 'import lookup subscriptions', s.error);
      (s.data || []).forEach(r => subMap.set(String(r.email).toLowerCase(), r));
      const i = await admin.from('invites').select('*').in('email', part);
      if (i.error) return dbFail(res, 'import lookup invites', i.error);
      (i.data || []).forEach(r => invMap.set(r.email, r));
    }

    const upserts = [];
    for (const t of todo) {
      const iso = t.end.toISOString(), endMs = t.end.getTime();
      const sub = subMap.get(t.email);
      if (sub) {
        const cur = sub.current_period_end ? new Date(sub.current_period_end).getTime() : 0;
        if (sub.status === 'active' && cur >= endMs) { results.push({ email: t.email, status: 'skipped', msg: '目前期限相同或更長，保留不動' }); continue; }
        if (!dry) {
          const { error } = await admin.from('subscriptions').update({
            status: 'active', current_period_end: iso, source: t.source, updated_at: now.toISOString(),
          }).eq('user_id', sub.user_id);
          if (error) { results.push({ email: t.email, status: 'bad', msg: error.message }); continue; }
        }
        results.push({ email: t.email, status: 'updated' });
        continue;
      }
      const inv = invMap.get(t.email);
      if (inv && !inv.used_at) {
        const ie = inv.expires_at ? new Date(inv.expires_at).getTime() : nowMs + (inv.days || 0) * 86400000;
        if (ie >= endMs) { results.push({ email: t.email, status: 'skipped', msg: '已有相同或更長的預先授權' }); continue; }
      }
      upserts.push({
        email: t.email, days: Math.max(1, Math.ceil((endMs - nowMs) / 86400000)),
        expires_at: iso, source: t.source, note: '匯入', created_at: now.toISOString(), used_at: null,
      });
      results.push({ email: t.email, status: 'invited' });
    }

    if (upserts.length) {
      // invites 需要 expires_at / source 兩個欄位（schema.sql 已補上）
      const probe = await admin.from('invites').select('expires_at,source').limit(1);
      if (probe.error) return res.status(400).json({ error: 'schema', detail: 'invites 資料表缺少 expires_at / source 欄位，請先在 Supabase SQL Editor 執行最新的 schema.sql' });
      if (!dry) {
        const { error } = await admin.from('invites').upsert(upserts, { onConflict: 'email' });
        if (error) return dbFail(res, 'import invites', error);
      }
    }
    return res.status(200).json({ ok: true, dry, results });
  }

  // 批次開通：以信箱 / 帳號（每個帳號同樣天數）
  if (b.action === 'batch_grant') {
    const forever = b.forever === true;
    const days = forever ? 36500 : parseInt(b.days, 10);
    if (!forever && !(days >= 1 && days <= 3650)) return res.status(400).json({ error: 'days', detail: '天數請填 1～3650' });
    const list = Array.isArray(b.emails) ? [...new Set(b.emails.map(normEmail).filter(Boolean))] : [];
    if (!list.length || list.length > 200) return res.status(400).json({ error: 'emails', detail: '一次 1～200 個帳號' });
    const results = [];
    for (const e of list) {
      if (!EMAIL_RE.test(e)) { results.push({ email: e, ok: false, msg: 'Email 格式不正確' }); continue; }
      try { results.push({ email: e, ok: true, mode: await grantOne(e, days, forever, b.note) }); }
      catch (err) { results.push({ email: e, ok: false, msg: err.message }); }
    }
    return res.status(200).json({ ok: true, results });
  }

  // 訂單查詢（只查不開通）：向藍新確認付款狀態，並對照本系統的兌換紀錄
  if (b.action === 'check_orders') {
    if (!queryReady()) return res.status(400).json({ error: 'newebpay', detail: '藍新查詢未設定（NEWEBPAY_MERCHANT_ID / HASH_KEY / HASH_IV）' });
    const list = Array.isArray(b.orderNos) ? [...new Set(b.orderNos.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 20) : [];
    if (!list.length) return res.status(400).json({ error: 'items', detail: '沒有要查詢的訂單編號' });
    const amt = parseInt(b.amt, 10);
    const amts = amt > 0 ? [amt] : PLANS.map(p => p[0]);           // 有指定金額就只用那個金額查
    const STATUS = { '0':'未付款', '1':'付款成功', '2':'付款失敗', '3':'已取消', '6':'已退款' };
    const results = [];
    for (const orderNo of list) {
      const out = { orderNo };
      results.push(out);
      if (!ORDER_RE.test(orderNo)) { out.error = '訂單編號格式不正確'; continue; }
      try {
        let found = null, last = null;
        for (const a of amts) {
          const r = await queryRaw(orderNo, a);
          if (r.trade) { found = { trade: r.trade, amt: a }; break; }
          last = r;
        }
        const { data: red } = await admin.from('order_redemptions')
          .select('email,months,created_at').eq('mer_order_no', orderNo).maybeSingle();
        out.redeemed = red ? { email: red.email || '(帳號已刪除)', months: red.months, at: red.created_at } : null;
        if (!found) {
          out.found = false;
          out.code = last ? last.status : '';
          out.message = last ? last.message : '';
          continue;
        }
        const t = found.trade, st = String(t.TradeStatus);
        const plan = PLANS.find(p => p[0] === found.amt);
        const payTime = parsePayTime(t.PayTime);
        Object.assign(out, {
          found: true,
          amt: found.amt,
          months: plan ? plan[1] : null,
          tradeStatus: st,
          statusText: STATUS[st] || ('狀態 ' + st),
          paid: st === '1',
          tradeNo: t.TradeNo || '',
          paymentType: t.PaymentType || '',
          createTime: t.CreateTime || '',
          payTime: t.PayTime || '',
        });
        // 這筆付款涵蓋的期間：付款時間起 N 個月
        const windowEnd = plan && payTime ? addMonths(payTime, plan[1]) : null;
        if (windowEnd) out.validUntil = twDate(windowEnd);
        // 會員自己用這筆兌換會不會成功（規則同 api/redeem-order.js）
        out.selfRedeem =
          out.redeemed ? '已兌換過，不能再用'
          : st !== '1' ? (st === '3' || st === '6' ? '已退款或取消，不能兌換' : '尚未付款成功，不能兌換')
          : !plan ? '金額不是方案金額（' + PLANS.map(p => p[0]).join(' / ') + '），不能兌換'
          : !payTime ? '沒有付款時間，不能自己兌換（可用批次開通）'
          : windowEnd <= new Date() ? '使用期間已在 ' + out.validUntil + ' 結束，不能自己兌換（可用批次開通）'
          : 'OK';
      } catch (err) {
        console.error('check_orders', orderNo, err);
        out.error = '查詢失敗：' + (err.message || err);
      }
    }
    return res.status(200).json({ ok: true, env: IS_PROD ? 'prod' : 'test', results });
  }

  // 批次開通：以「帳號 + 藍新訂單編號」。向藍新確認已付款、每筆訂單只能用一次，依金額開通月數
  // 管理員人工核對過，所以不受「上線日 / 付款天數」限制
  if (b.action === 'batch_orders') {
    if (!queryReady()) return res.status(400).json({ error: 'newebpay', detail: '藍新查詢未設定（NEWEBPAY_MERCHANT_ID / HASH_KEY / HASH_IV）' });
    const items = Array.isArray(b.items) ? b.items.slice(0, 30) : [];
    if (!items.length) return res.status(400).json({ error: 'items', detail: '沒有要處理的資料' });
    const results = [];
    for (const it of items) {
      const e = normEmail(it && it.email), orderNo = String((it && it.orderNo) || '').trim();
      const out = { email: e, orderNo, ok: false };
      results.push(out);
      if (!EMAIL_RE.test(e)) { out.msg = '帳號 / Email 格式不正確'; continue; }
      if (!ORDER_RE.test(orderNo)) { out.msg = '訂單編號格式不正確'; continue; }
      try {
        const { data: used, error: uErr } = await admin.from('order_redemptions')
          .select('email').eq('mer_order_no', orderNo).maybeSingle();
        if (uErr) throw new Error('查詢兌換紀錄失敗：' + uErr.message);
        if (used) { out.msg = '此訂單已兌換過（' + (used.email || '帳號已刪除') + '）'; continue; }

        const found = await findTrade(orderNo);
        if (!found) { out.msg = '藍新查無此訂單（或金額不符）'; continue; }
        const st = String(found.trade.TradeStatus);
        if (st === '3' || st === '6') { out.msg = '此訂單已退款或取消'; continue; }
        if (st !== '1') { out.msg = '此訂單尚未付款成功'; continue; }

        const { data: sub } = await admin.from('subscriptions').select('user_id').eq('email', e).maybeSingle();
        const payTime = parsePayTime(found.trade.PayTime);
        const { error: insErr } = await admin.from('order_redemptions').insert({
          mer_order_no: orderNo,
          user_id: sub ? sub.user_id : null,
          email: e,
          trade_no: found.trade.TradeNo || null,
          amt: found.amt,
          months: found.months,
          pay_time: payTime ? payTime.toISOString() : null,
        });
        if (insErr) {
          out.msg = insErr.code === '23505' ? '此訂單已兌換過' : '寫入兌換紀錄失敗：' + insErr.message;
          continue;
        }
        try {
          out.mode = await grantOne(e, monthsToDays(found.months), false, '藍新訂單 ' + orderNo, { paid: true });
          out.ok = true; out.months = found.months;
        } catch (err) {
          await admin.from('order_redemptions').delete().eq('mer_order_no', orderNo);   // 開通失敗就放回訂單
          out.msg = err.message;
        }
      } catch (err) {
        console.error('batch_orders', orderNo, err);
        out.msg = '系統錯誤：' + (err.message || err);
      }
    }
    return res.status(200).json({ ok: true, results });
  }

  const email = normEmail(b.email);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'email' });
  const now = new Date();

  // 開通 / 延長：已登入過的人直接延長；還沒登入過的建立預先授權
  if (b.action === 'grant') {
    const forever = b.forever === true;            // 無期限：約 100 年
    const days = forever ? 36500 : parseInt(b.days, 10);
    if (!forever && !(days >= 1 && days <= 3650)) return res.status(400).json({ error: 'days' });
    try {
      return res.status(200).json({ ok: true, mode: await grantOne(email, days, forever, b.note) });
    } catch (e) { return dbFail(res, 'grant', e); }
  }

  // 停用：status 改 inactive（付費中的人還需另外到藍新終止定期定額，否則下次扣款成功會自動恢復）
  if (b.action === 'revoke') {
    const { error } = await admin.from('subscriptions')
      .update({ status: 'inactive', updated_at: now.toISOString() }).eq('email', email);
    if (error) return dbFail(res, 'revoke', error);
    return res.status(200).json({ ok: true });
  }

  // 啟用：把「停用」的帳號恢復成一般狀態，到期日不變。
  // 有帶 days 且原本已過期 / 沒有到期日時，才順便從今天起開通 days 天；沒帶就只解除停用
  if (b.action === 'enable') {
    const { data: row, error: selErr } = await admin.from('subscriptions')
      .select('user_id,current_period_end').eq('email', email).maybeSingle();
    if (selErr) return dbFail(res, 'select subscriptions', selErr);
    if (!row) return res.status(404).json({ error: 'not_found', detail: '找不到此帳號' });
    const upd = { status: 'active', updated_at: now.toISOString() };
    const stillValid = row.current_period_end && new Date(row.current_period_end) > now;
    if (!stillValid && b.days !== undefined && b.days !== null && b.days !== '') {
      const days = parseInt(b.days, 10);
      if (!(days >= 1 && days <= 3650)) return res.status(400).json({ error: 'days', detail: '天數請填 1～3650' });
      upd.current_period_end = addDays(now, days).toISOString();
    }
    const { error } = await admin.from('subscriptions').update(upd).eq('user_id', row.user_id);
    if (error) return dbFail(res, 'enable', error);
    return res.status(200).json({ ok: true });
  }

  // 直接指定到期日（以台灣時間該日 23:59:59 為準）
  if (b.action === 'set_expiry') {
    const date = String(b.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date' });
    const end = new Date(date + 'T23:59:59+08:00');
    if (isNaN(end.getTime()) || end.getFullYear() < 2000 || end.getFullYear() > 2200) {
      return res.status(400).json({ error: 'date' });
    }
    const { data: row, error: selErr } = await admin.from('subscriptions')
      .select('user_id,source').eq('email', email).maybeSingle();
    if (selErr) return dbFail(res, 'select subscriptions', selErr);
    if (!row) return res.status(404).json({ error: 'not_found', detail: '找不到此帳號' });
    const { error } = await admin.from('subscriptions').update({
      status: 'active',
      current_period_end: end.toISOString(),
      source: keepSource(row.source),
      updated_at: now.toISOString(),
    }).eq('user_id', row.user_id);
    if (error) return dbFail(res, 'set expiry', error);
    return res.status(200).json({ ok: true });
  }

  // 踢出該帳號所有裝置：單一裝置 / 數量限制模式下，對方的畫面會立刻（約 15 秒內）要求重新登入
  if (b.action === 'reset_devices') {
    const { data: row, error: selErr } = await admin.from('subscriptions')
      .select('user_id').eq('email', email).maybeSingle();
    if (selErr) return dbFail(res, 'select subscriptions', selErr);
    if (!row) return res.status(404).json({ error: 'not_found', detail: '找不到此帳號' });
    const { error } = await admin.from('devices').delete().eq('user_id', row.user_id);
    if (error) return dbFail(res, 'reset devices', error);
    return res.status(200).json({ ok: true });
  }

  // 刪除帳號：連同 Supabase 登入帳號一起刪除（subscriptions / orders / devices 會因 cascade 一併移除）
  if (b.action === 'delete_user') {
    const protectedList = (process.env.ADMIN_EMAILS || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (protectedList.includes(email) || email === (user.email || '').toLowerCase()) {
      return res.status(400).json({ error: 'protected', detail: '不能刪除管理員帳號' });
    }
    const { data: row, error: selErr } = await admin.from('subscriptions')
      .select('user_id').eq('email', email).maybeSingle();
    if (selErr) return dbFail(res, 'select subscriptions', selErr);

    // 先記下「這個帳號兌換過」的序號（刪除登入帳號後，used_by 會被清空，之後就找不到了）
    const mine = new Set();
    const byEmail = await admin.from('license_codes').select('code').eq('used_email', email);
    (byEmail.data || []).forEach(r => mine.add(r.code));
    if (row) {
      const byUid = await admin.from('license_codes').select('code').eq('used_by', row.user_id);
      (byUid.data || []).forEach(r => mine.add(r.code));
    }

    if (row) {
      const { error: delErr } = await admin.auth.admin.deleteUser(row.user_id);
      if (delErr) return dbFail(res, 'delete auth user', delErr);
      await admin.from('subscriptions').delete().eq('user_id', row.user_id);
    }
    await admin.from('invites').delete().eq('email', email);

    // 帳號刪除後，序號清單不該再留著這個帳號：兌換過的序號紀錄一併刪除，被指派但還沒兌換的放回可用清單
    let codesRemoved = 0;
    for (const part of chunk([...mine], 100)) {
      const { data } = await admin.from('license_codes').delete().in('code', part).select('code');
      codesRemoved += (data || []).length;
    }
    await admin.from('license_codes')
      .update({ assigned_user_id: null, assigned_email: null, assigned_at: null })
      .eq('assigned_email', email).is('used_at', null);
    return res.status(200).json({ ok: true, codesRemoved });
  }

  if (b.action === 'delete_invite') {
    const { error } = await admin.from('invites').delete().eq('email', email);
    if (error) return dbFail(res, 'delete invite', error);
    return res.status(200).json({ ok: true });
  }

  return res.status(400).json({ error: 'action' });
}

export default async function handler(req, res) {
  try {
    await run(req, res);
  } catch (e) {
    console.error('admin handler crashed:', e);
    if (!res.headersSent) {
      res.status(500).json({ error: 'crash', detail: e && e.message ? e.message : String(e) });
    }
  }
}
