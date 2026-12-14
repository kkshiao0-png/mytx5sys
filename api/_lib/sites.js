// 可以互相導向的網站清單（主站 + 備援站）
// 想改網址或加第三個站：在 Vercel 環境變數設定 SITE_URLS，用逗號分隔，例如
//   SITE_URLS=https://mytx1sys.vercel.app,https://mytx2sys.vercel.app
// 所有 Vercel 專案都要設成一樣（沒設定就用下面這份內建清單）
const DEFAULT_SITES = [
  'https://mytx1sys.vercel.app',
  'https://mytx2sys.vercel.app',
  'https://mytx3sys.vercel.app',
  'https://mytx4sys.vercel.app',
  'https://mytx5sys.vercel.app',
];

export function normSite(v) {
  try {
    const u = new URL(String(v || '').trim());
    if (u.protocol !== 'https:' && u.hostname !== 'localhost') return '';
    return u.origin;
  } catch (e) { return ''; }
}

export const SITES = (() => {
  const list = String(process.env.SITE_URLS || '').split(',').map(normSite).filter(Boolean);
  return [...new Set(list.length ? list : DEFAULT_SITES)];
})();

/* 後台「網站導向」與「全站公告」目前的設定，快取 30 秒，減少讀資料庫
 *   to = 指定網站（沒有 → null）、notice = 導向公告、announce = 全站公告 { id, text }（沒有 → null） */
export const NOTICE_MAX = 500;
// 全站公告 mode：off 不顯示、admin 只給管理員（測試）、all 所有會員
export function parseAnnounce(v) {
  try {
    const a = JSON.parse(v || '{}');
    const mode = ['off', 'admin', 'all'].includes(a.mode) ? a.mode : (a.on ? 'all' : 'off');
    const delay = Number.isFinite(+a.delay) ? Math.min(600, Math.max(0, Math.round(+a.delay))) : 5;   // 開啟看盤頁後幾秒顯示，預設 5 秒
    return { mode, on: mode === 'all', id: String(a.id || ''), text: String(a.text || '').slice(0, NOTICE_MAX), delay };
  } catch (e) { return { mode: 'off', on: false, id: '', text: '', delay: 5 }; }
}
// 跑馬燈：{ mode: off / admin / all, text }，單行文字
export const MARQUEE_MAX = 200;
export function parseMarquee(v) {
  try {
    const a = JSON.parse(v || '{}');
    const mode = ['off', 'admin', 'all'].includes(a.mode) ? a.mode : 'off';
    return { mode, text: String(a.text || '').replace(/\s*\n\s*/g, '　').slice(0, MARQUEE_MAX) };
  } catch (e) { return { mode: 'off', text: '' }; }
}
// 關機維護：{ on, text }
export const MAINT_DEFAULT = '系統維護中，暫停服務。\n維護時間為週六 00:00－週一 08:00，請稍後再回來。';
/* 排程維護（台灣時間，每週循環）
 *   sched = { on, ranges: [{ sd, st, ed, et }] }  sd/ed：星期 0=日 … 6=六；st/et："HH:MM"
 *   例：{ sd:6, st:'00:00', ed:1, et:'08:00' } = 週六 00:00 開始維護，下週一 08:00 開機運作
 *   結束時間 = 開機時間（那一分鐘起恢復運作） */
const WEEK = 10080, TW_OFFSET = 8 * 3600e3;
const hm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '')); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
const twMinuteOfWeek = ms => { const d = new Date(ms + TW_OFFSET); return d.getUTCDay() * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes(); };
export function normRanges(list) {
  return (Array.isArray(list) ? list : []).slice(0, 10).map(r => ({
    sd: +r.sd, st: String(r.st || ''), ed: +r.ed, et: String(r.et || ''), on: r.on !== false,   // on：這個時段是否啟用（預設啟用）
  })).filter(r => r.sd >= 0 && r.sd <= 6 && r.ed >= 0 && r.ed <= 6 && Number.isInteger(r.sd) && Number.isInteger(r.ed) && hm(r.st) != null && hm(r.et) != null);
}
function inRange(mw, r) {
  const s = r.sd * 1440 + hm(r.st), e = r.ed * 1440 + hm(r.et);
  if (s === e) return false;
  return s < e ? (mw >= s && mw < e) : (mw >= s || mw < e);       // 跨週（例如週六 → 週一）；結束那一分鐘起恢復運作
}
// 目前是否在排程維護中；active 時 until = 恢復運作的時間，否則 next = 下次開始維護的時間
export function schedState(sched, nowMs = Date.now()) {
  const ranges = sched && sched.on ? normRanges(sched.ranges).filter(r => r.on) : [];   // 只算有勾選啟用的時段
  const now = Math.floor(nowMs / 60000) * 60000;
  if (!ranges.length) return { active: false, until: null, next: null };
  const hit = t => ranges.find(r => inRange(twMinuteOfWeek(t), r));
  if (hit(now)) {
    let t = now;
    for (let i = 0; i < 20; i++) {                                   // 連續或重疊的時段一路往後找
      const r = hit(t); if (!r) break;
      const e = r.ed * 1440 + hm(r.et);
      t += (((e - twMinuteOfWeek(t)) % WEEK + WEEK) % WEEK) * 60000;
    }
    return { active: true, until: new Date(t).toISOString(), next: null };
  }
  const mw = twMinuteOfWeek(now);
  const d = Math.min(...ranges.map(r => ((r.sd * 1440 + hm(r.st) - mw) % WEEK + WEEK) % WEEK));
  return { active: false, until: null, next: new Date(now + d * 60000).toISOString() };
}

export function parseMaint(v) {
  try {
    const a = JSON.parse(v || '{}');
    const sched = { on: !!(a.sched && a.sched.on), ranges: normRanges(a.sched && a.sched.ranges) };
    return { on: !!a.on, text: String(a.text || '').slice(0, NOTICE_MAX), sched };
  } catch (e) { return { on: false, text: '', sched: { on: false, ranges: [] } }; }
}
// 現在是否維護中：手動開啟，或排程時段內 → { text, until?, scheduled? }；否則 null
// 下次排程維護開始時間（目前沒在維護、且有啟用排程時才有；給看盤頁做維護前倒數）
export function maintNextAt(mt, nowMs = Date.now()) {
  if (!mt || mt.on) return null;
  const st = schedState(mt.sched, nowMs);
  return st.active ? null : st.next;
}
export function maintNow(mt, nowMs = Date.now()) {
  if (!mt) return null;
  if (mt.on) return { text: mt.text || MAINT_DEFAULT };
  const st = schedState(mt.sched, nowMs);
  return st.active ? { text: mt.text || MAINT_DEFAULT, until: st.until, scheduled: true } : null;
}
let cache = { at: 0, to: null, notice: '', announce: null, announceAdmin: null, marquee: null, marqueeAdmin: null, maintRaw: null };
export async function siteConfig(db, fresh) {
  if (fresh || Date.now() - cache.at > 30000) {
    try {
      const { data, error } = await db.from('settings').select('key,value').in('key', ['redirect_to', 'redirect_notice', 'announce', 'marquee', 'maintenance']);
      if (!error) {
        const m = {}; (data || []).forEach(r => { m[r.key] = r.value; });
        const v = normSite(m.redirect_to);
        const an = parseAnnounce(m.announce);
        const show = an.text ? { id: an.id, text: an.text, delay: an.delay } : null;
        cache = { at: Date.now(), to: SITES.includes(v) ? v : null, notice: String(m.redirect_notice || '').slice(0, NOTICE_MAX),
                  announce: an.mode === 'all' ? show : null,                       // 所有會員看得到
                  announceAdmin: an.mode !== 'off' ? show : null,                  // 管理員看得到（含測試）
                  ...(() => { const mq = parseMarquee(m.marquee), t = mq.text || null;
                    return { marquee: mq.mode === 'all' ? t : null, marqueeAdmin: mq.mode !== 'off' ? t : null }; })(),
                  maintRaw: parseMaint(m.maintenance) };                         // 是否維護中每次依當下時間計算（排程）
      }
    } catch (e) { /* 讀不到就維持上一次的結果 */ }
  }
  return { to: cache.to, notice: cache.notice, announce: cache.announce, announceAdmin: cache.announceAdmin,
           marquee: cache.marquee, marqueeAdmin: cache.marqueeAdmin, maint: maintNow(cache.maintRaw), maintNext: maintNextAt(cache.maintRaw) };
}
export async function redirectTarget(db) { return (await siteConfig(db)).to; }

/* 這個請求打到的是哪個網站 */
export function requestOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!host) return '';
  const proto = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https';
  return proto + '://' + host;
}

/* 這個網站已被關閉（後台導向到別的網站）→ 回傳 { to, notice }；沒關閉 → null */
export async function siteMoved(req, db) {
  const c = await siteConfig(db);
  if (!c.to) return null;
  const here = requestOrigin(req);
  return here && here !== c.to ? c : null;
}

/* 關機維護中 → 回傳 { text }；沒有 → null（管理員不受影響，由呼叫端判斷） */
export async function siteMaint(db) { return (await siteConfig(db)).maint; }
