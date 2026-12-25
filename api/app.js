// api/app.js —— 驗證登入 + 訂閱 + 裝置限制後，才回傳看盤頁面（含指標 JS）
import fs from 'fs';
import path from 'path';
import { requireSubscription } from './_lib/auth.js';

const dir = path.join(process.cwd(), 'private');
const dashboardHtml = fs.readFileSync(path.join(dir, 'dashboard.html'), 'utf8');

/* ───────── 指標檔：每個指標一個檔案 ─────────
 * private/indicators/manifest.json 決定要載入哪些、順序、開關：
 *   { "indicators": [ { "file": "trend-wave.js", "enabled": true }, ... ] }
 * 每個檔案各自放進一個 <script>，某一個壞掉不會影響其他指標。
 * 還沒有 private/indicators/ 資料夾時，沿用舊的 private/indicators.min.js。
 * 這些檔案只會在通過登入 + 訂閱驗證後才送出，網址直接開是 404（不在 public/ 裡）。 */
const IND_DIR = path.join(dir, 'indicators');
const FILE_RE = /^[A-Za-z0-9._-]+\.js$/;
// 防止檔案內容裡出現 </script> 提早結束標籤
const safeJs = js => js.replace(/<\/script/gi, '<\\/script');

function loadIndicators() {
  const manifestPath = path.join(IND_DIR, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    let list = [];
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      list = Array.isArray(m) ? m : (m.indicators || []);
    } catch (e) {
      console.error('indicators/manifest.json 格式錯誤：', e.message);
      return '';
    }
    const tags = [];
    for (const item of list) {
      const it = typeof item === 'string' ? { file: item } : (item || {});
      if (it.enabled === false) continue;
      const file = String(it.file || '');
      if (!FILE_RE.test(file)) { console.error('indicators：檔名不合法，已略過', file); continue; }
      const fp = path.join(IND_DIR, file);
      if (!fs.existsSync(fp)) { console.error('indicators：找不到檔案，已略過', file); continue; }
      tags.push(`<script data-indicator="${file}">${safeJs(fs.readFileSync(fp, 'utf8'))}</script>`);
    }
    return tags.join('\n');
  }
  // 舊版：單一檔案
  const legacy = path.join(dir, 'indicators.min.js');
  return fs.existsSync(legacy) ? `<script>${safeJs(fs.readFileSync(legacy, 'utf8'))}</script>` : '';
}
const indicatorsHtml = loadIndicators();

// 注入在 <head> 最前面：建立 Supabase client，讓所有 /api/quote 請求自動帶上 token 與裝置代號，
// 並處理「被踢出 / 裝置數量已達上限」的提示畫面
function authSnippet() {
  const cfg = JSON.stringify({
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_ANON_KEY,
  }).replace(/</g, '\\u003c');

  return `<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.109.0/dist/umd/supabase.js"></script>
<script>
(function () {
  var cfg = ${cfg};
  var sb = supabase.createClient(cfg.url, cfg.key);
  window.__SB = sb;
  // 網站導向：直接轉到指定的網站（不顯示視窗）
  // 關機維護畫面：蓋住整個頁面，停止抓報價；維護結束後自動重新整理
  function __fmtTW(iso) {                     // 台灣時間：11/30（一）08:00
    try {
      var d = new Date(Date.parse(iso) + 8 * 3600e3), w = '日一二三四五六'.charAt(d.getUTCDay());
      var p = function (n) { return (n < 10 ? '0' : '') + n; };
      return p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) + '（' + w + '）' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
    } catch (e) { return ''; }
  }
  window.__fmtTW = __fmtTW;                                   // 看盤頁的維護倒數也會用到
  // 倒數文字：1 天 8 時 05 分 03 秒／19 時 23 分 45 秒／12 分 05 秒
  window.__fmtLeft = function (ms) {
    if (!(ms > 0)) return '0 秒';
    var s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d ? d + ' 天 ' + h + ' 時 ' + p(m) + ' 分 ' + p(x) + ' 秒'
      : h ? h + ' 時 ' + p(m) + ' 分 ' + p(x) + ' 秒'
      : m ? m + ' 分 ' + p(x) + ' 秒' : x + ' 秒';
  };

  window.__showMaint = function (text, until) {
    window.__maintenance = true;
    var el = document.getElementById('maint-mask');
    var msg = String(text || '').trim() || '系統維護中，暫停服務。\\n維護時間為週六 00:00－週一 08:00，請稍後再回來。';
    if (until) msg += '\\n\\n預計恢復時間：' + __fmtTW(until);
    window.__maintUntil = until ? Date.parse(until) : 0;
    if (el) { el.querySelector('[data-t]').textContent = msg; return; }
    el = document.createElement('div'); el.id = 'maint-mask';
    el.style.cssText = 'position:fixed;inset:0;z-index:100001;background:#0b0f17;display:flex;align-items:center;justify-content:center;padding:24px;color:#e8ebf1;font-family:system-ui,"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif';
    var box = document.createElement('div'); box.style.cssText = 'max-width:420px;width:100%;text-align:center';
    var ic = document.createElement('div'); ic.textContent = '🛠️'; ic.style.cssText = 'font-size:44px;margin-bottom:10px';
    var h = document.createElement('div'); h.textContent = '系統維護中'; h.style.cssText = 'font-size:22px;font-weight:800;margin-bottom:12px';
    var t = document.createElement('div'); t.setAttribute('data-t', ''); t.textContent = msg; t.style.cssText = 'font-size:15px;line-height:1.8;color:#b8c0cf;white-space:pre-wrap;word-break:break-word;margin-bottom:14px';
    var cd = document.createElement('div'); cd.style.cssText = 'font-size:clamp(18px, 5.6vw, 26px);font-weight:800;color:#f5d58a;font-variant-numeric:tabular-nums;margin-bottom:20px;letter-spacing:1px';
    var b = document.createElement('button'); b.type = 'button'; b.textContent = '重新檢查';
    b.style.cssText = 'padding:11px 28px;border-radius:10px;border:1px solid #d9b05a;background:#d9b05a;color:#1b1608;font:inherit;font-size:15px;font-weight:800;cursor:pointer';
    b.onclick = function () { location.reload(); };
    var n = document.createElement('div'); n.textContent = '維護結束後頁面會自動恢復'; n.style.cssText = 'font-size:12px;color:#6f7b90;margin-top:14px';
    // 維護中仍可兌換序號延長使用期限（兌換 API 不受維護限制）
    var rf = document.createElement('form'); rf.autocomplete = 'off';
    rf.style.cssText = 'display:flex;gap:8px;margin-top:10px';
    var ri = document.createElement('input'); ri.type = 'text'; ri.maxLength = 24; ri.placeholder = '已有序號？輸入延長期限'; ri.setAttribute('aria-label', '序號');
    ri.setAttribute('autocapitalize', 'characters'); ri.spellcheck = false;
    ri.style.cssText = 'flex:1;min-width:0;background:#0e1521;color:#e8ebf1;border:1px solid #2a3547;border-radius:10px;padding:11px 12px;font:inherit;font-size:15px;letter-spacing:.06em;text-transform:uppercase';
    var rb = document.createElement('button'); rb.type = 'submit'; rb.textContent = '兌換';
    rb.style.cssText = 'flex:none;padding:11px 18px;border-radius:10px;border:1px solid #d9b05a;background:transparent;color:#f5d58a;font:inherit;font-size:15px;font-weight:700;cursor:pointer';
    var rm = document.createElement('div'); rm.style.cssText = 'font-size:13px;line-height:1.6;margin-top:8px;min-height:1em;color:#e5484d;text-align:left';
    rf.appendChild(ri); rf.appendChild(rb);
    ri.addEventListener('input', function () { ri.value = ri.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''); });
    rf.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var code = ri.value.trim(); rm.style.color = '#e5484d'; rm.textContent = '';
      if (!code) { rm.textContent = '請輸入序號'; return; }
      rb.disabled = true;
      try {
        var ss = (await window.__SB.auth.getSession()).data.session;
        var r = await rawFetch('/api/redeem', { method: 'POST', headers: { Authorization: 'Bearer ' + (ss ? ss.access_token : ''), 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code }) });
        var j = {}; try { j = await r.json(); } catch (e) {}
        if (r.ok) {
          ri.value = ''; rm.style.color = '#3ecf8e';
          var exp = j.expires ? new Date(j.expires).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' }) : '';
          rm.textContent = '兌換成功！已延長 ' + j.days + ' 天' + (exp ? '，使用期限至 ' + exp : '') + '。維護結束後即可使用。';
          if (j.expires && window.__maintSetSub) window.__maintSetSub(j.expires, true);
        } else {
          rm.textContent = r.status === 400 ? '序號格式不正確，請確認後再輸入。' : r.status === 404 ? '序號不存在或已被使用。'
            : r.status === 429 ? '嘗試次數過多，請 10 分鐘後再試。' : r.status === 401 ? '登入已過期，請按「重新檢查」後再試。' : '兌換失敗，請稍後再試。';
        }
      } catch (e) { rm.textContent = '兌換失敗，請稍後再試。'; }
      rb.disabled = false;
    });
    // 使用期限（/api/me 只需登入，不受維護限制）
    var sb2 = document.createElement('div');
    sb2.style.cssText = 'margin-top:20px;padding:10px 12px;border:1px solid #2a3547;border-radius:10px;background:#0e1521;font-size:14px;color:#8a96ab';
    sb2.textContent = '使用期限：讀取中…';
    var subText = function (expires) {
      if (!expires) return '使用期限：尚未開通';
      var end = new Date(expires), left = Math.ceil((end - Date.now()) / 86400000);
      var d = end.toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' });
      if (end.getFullYear() >= 2100) return '使用期限：無期限';
      return left > 0 ? '使用期限：' + d + '（剩 ' + left + ' 天）' : '使用期限：已於 ' + d + ' 到期';
    };
    var setSub = function (expires, flash) {
      sb2.textContent = subText(expires);
      sb2.style.color = expires && new Date(expires) > new Date() ? '#e8ebf1' : '#e5484d';
      if (flash) { sb2.style.borderColor = '#3ecf8e'; setTimeout(function () { sb2.style.borderColor = '#2a3547'; }, 2500); }
    };
    (async function () {
      try {
        var ss0 = (await window.__SB.auth.getSession()).data.session;
        var r0 = await rawFetch('/api/me', { headers: { Authorization: 'Bearer ' + (ss0 ? ss0.access_token : '') }, cache: 'no-store' });
        setSub((await r0.json()).expires);
      } catch (e) { sb2.textContent = '使用期限：讀取失敗'; }
    })();
    window.__maintSetSub = setSub;
    box.appendChild(ic); box.appendChild(h); box.appendChild(t); box.appendChild(cd); box.appendChild(b); box.appendChild(sb2); box.appendChild(rf); box.appendChild(rm); box.appendChild(n);
    el.appendChild(box); document.body.appendChild(el);
    // 距離恢復運作的倒數（排程維護才有；手動維護不知道何時結束就不顯示）
    var tick = function () {
      var left = window.__maintUntil ? window.__maintUntil - Date.now() : 0;
      cd.hidden = !window.__maintUntil;
      if (window.__maintUntil) cd.textContent = '剩餘 ' + __fmtLeft(left);
      if (window.__maintUntil && left < -5000) location.reload();       // 時間到，重新整理回到看盤
    };
    tick(); setInterval(tick, 1000);
  };
  window.__showMove = function (dest) {
  if (window.__moveShown) return; window.__moveShown = true; window.__moving = true;
  location.replace(dest);
};
  var rawFetch = window.fetch.bind(window);

  function devId() {
    if (window.__deviceId) return window.__deviceId;
    try { var d = localStorage.getItem('deviceId'); if (d) return d; } catch (e) {}
    return 'tmp-' + Date.now().toString(16);
  }

  // 登出時順便釋放這台裝置的名額；預設只登出目前這台（不影響其他裝置）
  var rawSignOut = sb.auth.signOut.bind(sb.auth);
  sb.auth.signOut = async function (opt) {
    try {
      var s0 = (await sb.auth.getSession()).data.session;
      if (s0) await rawFetch('/api/device', { method: 'DELETE', headers: { Authorization: 'Bearer ' + s0.access_token, 'X-Device-Id': devId() } });
    } catch (e) {}
    return rawSignOut(opt || { scope: 'local' });
  };

  function showBlocked(code, limit) {
    if (window.__devBlocked) return;
    window.__devBlocked = true;
    var msg = code === 'device_kicked' ? '此帳號已在另一台裝置登入，這個裝置已被登出。'
      : code === 'device_limit' ? '此帳號同時在線的裝置已達上限（' + (limit || '') + ' 台）。請先在其他裝置登出，或等其他裝置閒置 5 分鐘後再試。'
      : '裝置驗證已失效，請重新載入頁面。';
    var again = code === 'device_kicked' ? '改在此裝置使用（會登出其他裝置）' : '重新檢查';
    var o = document.createElement('div');
    o.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(14,21,33,.97);display:flex;align-items:center;justify-content:center;padding:24px;color:#e8ebf1;font-family:system-ui,"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif';
    var box = document.createElement('div');
    box.style.cssText = 'max-width:340px;width:100%;text-align:center;line-height:1.7;font-size:15px';
    var p = document.createElement('p'); p.textContent = msg; p.style.margin = '0 0 18px';
    function mk(t, gold, fn) {
      var b = document.createElement('button'); b.type = 'button'; b.textContent = t;
      b.style.cssText = 'display:block;width:100%;margin-top:10px;padding:12px;border-radius:10px;border:1px solid #2a3547;font:inherit;font-weight:700;cursor:pointer;' +
        (gold ? 'background:#d9b05a;color:#1b1608;border-color:#d9b05a' : 'background:#1d2840;color:#e8ebf1');
      b.onclick = fn; return b;
    }
    box.appendChild(p);
    box.appendChild(mk(again, true, function () { location.reload(); }));
    box.appendChild(mk('登出', false, async function () { try { await sb.auth.signOut(); } catch (e) {} location.href = '/'; }));
    o.appendChild(box); document.body.appendChild(o);
  }

  window.fetch = async function (u, o) {
    if (typeof u === 'string' && u.indexOf('/api/quote') === 0) {
      if (window.__devBlocked) return new Response('{"error":"device"}', { status: 409, headers: { 'Content-Type': 'application/json' } });
      if (window.__moving) return new Response('{"error":"moved"}', { status: 503, headers: { 'Content-Type': 'application/json' } });   // 搬移中：不再向舊網站抓報價
      if (window.__maintenance) return new Response('{"error":"maintenance"}', { status: 503, headers: { 'Content-Type': 'application/json' } });   // 維護中：不抓報價
      var s = (await sb.auth.getSession()).data.session;
      o = Object.assign({}, o);
      o.headers = Object.assign({}, o.headers, { Authorization: 'Bearer ' + (s ? s.access_token : ''), 'X-Device-Id': devId() });
      var r = await rawFetch(u, o);
      if (r.status === 503) {                                  // 伺服器回報關機維護
        var mj = {}; try { mj = await r.clone().json(); } catch (e) {}
        if (mj.error === 'maintenance') { window.__showMaint(mj.text, mj.until); return r; }
      }
      if (r.status === 401 || r.status === 410) {
        // 網站已被後台關閉：轉到指定的網站
        var mv = {}; try { mv = await r.clone().json(); } catch (e) {}
        if (mv.error === 'moved' && mv.to) {
          window.__showMove(mv.to + '/', mv.notice);
          return r;
        }
      }
      if (r.status === 409) {
        var j = {}; try { j = await r.clone().json(); } catch (e) {}
        showBlocked(j.error, j.limit);
        return r;
      }
      if (r.status === 401 || r.status === 402) {
        // 登入失效或訂閱到期 → 回外殼頁重新判斷（30 秒內最多重載一次，避免無限迴圈）
        var last = +sessionStorage.getItem('authReloadAt') || 0;
        if (Date.now() - last > 30000) {
          sessionStorage.setItem('authReloadAt', String(Date.now()));
          location.reload();
        }
      }
      return r;
    }
    return rawFetch(u, o);
  };
})();
</script>`;
}

export default async function handler(req, res) {
  // register:true → 這是「登入看盤頁」，會登記這台裝置（單一裝置模式下會踢掉其他裝置）
  const user = await requireSubscription(req, res, { register: true });
  if (!user) return;

  // 用函式當 replacement，避免 JS 內容裡的 $& 之類字元被當成替換語法
  const html = dashboardHtml
    .replace('<!--AUTH_INJECT-->', () => authSnippet())
    .replace('<!--INDICATORS_INLINE-->', () => indicatorsHtml);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send(html);
}
