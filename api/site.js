// api/site.js —— 公開：目前是否要把會員導向另一個網站（後台「設定 → 網站導向」）
//   回傳 { redirect: 'https://…' 或 null, notice: 導向公告, announce: 全站公告 { id, text } 或 null }
//   各網站自己比對：redirect 和目前網址不同才導過去，所以兩個站設同一個值也不會互相跳來跳去
//   ?usage=1：管理員讀取這個網站所在 Vercel 帳號的用量（見 _lib/usage.js）
//   ?stay=1：只有管理員（帶登入 token）可以留在被關閉的網站測試，其他人照樣導向
import { admin, isAdmin } from './_lib/auth.js';
import { siteConfig } from './_lib/sites.js';
import { handleUsage } from './_lib/usage.js';

export default async function handler(req, res) {
  // 後台「各網站用量」：/api/site?usage=1（只限管理員）
  if (String((req.query && req.query.usage) || '') === '1') return handleUsage(req, res);
  const stay = String((req.query && req.query.stay) || '') === '1';
  const asAdmin = String((req.query && req.query.admin) || '') === '1';   // 管理員：多拿「只給管理員（測試）」的公告
  if (!stay && !asAdmin) {
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10');
    const c = await siteConfig(admin);
    return res.status(200).json({ redirect: c.to, notice: c.to ? c.notice : '', announce: c.announce, marquee: c.marquee, maintenance: c.maint, maintNext: c.maintNext });
  }
  // 要求停留 / 管理員公告：確認是管理員才放行
  res.setHeader('Cache-Control', 'private, no-store');
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  let user = null;
  if (token) { try { const { data } = await admin.auth.getUser(token); user = data && data.user; } catch (e) {} }
  const adm = !!(user && isAdmin(user));
  const c = await siteConfig(admin, adm), redirect = c.to;            // 管理員直接讀最新設定，按完儲存馬上看得到
  const maintenance = c.maint ? Object.assign({}, c.maint, adm ? { bypass: true } : {}) : null;   // 管理員：維護中照常使用
  if (!stay) return res.status(200).json({ redirect, notice: redirect ? c.notice : '', announce: adm ? c.announceAdmin : c.announce, marquee: adm ? c.marqueeAdmin : c.marquee, maintenance, maintNext: c.maintNext });
  if (adm) return res.status(200).json({ redirect: null, stay: true, target: redirect, announce: c.announceAdmin, marquee: c.marqueeAdmin, maintenance, maintNext: c.maintNext });
  // login：還沒登入或 token 過期 → 先讓他登入，登入後頁面會再問一次
  res.status(200).json({ redirect, notice: redirect ? c.notice : '', announce: c.announce, marquee: c.marquee, maintenance, maintNext: c.maintNext, stay: false, login: !user });
}
