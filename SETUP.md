# 訂閱閘門設定步驟

## 檔案搬移（在你的 repo 內）
```bash
git mv index.html private/dashboard.html          # 舊的看盤頁（改用本包內已修改好的版本覆蓋）
git mv indicators.min.js private/indicators.min.js
```
`indicators-orig.js` 保持原位不動（因為 vercel.json 只對外提供 `public/`，它不會被公開）。

## 1. Supabase
1. 建立專案 → SQL Editor 執行 `supabase/schema.sql`
2. Authentication → Providers → 開啟 Google（填 Google Cloud Console 的 Client ID / Secret）
3. Authentication → URL Configuration：Site URL 與 Redirect URLs 填 `https://你的專案.vercel.app`
4. Google Cloud Console 的 OAuth Redirect URI 填 Supabase 顯示的 callback 網址

## 2. 前端設定
編輯 `public/index.html`，填入 `SUPABASE_URL` 與 `SUPABASE_ANON_KEY`。

## 3. Vercel 環境變數
照 `.env.example` 全部填入。

## 4. 部署後必測
- 開 `/private/dashboard.html`、`/indicators-orig.js`、`/private/indicators.min.js` → 都應該是 404
- 未登入直接開 `/api/quote?action=realtime&symbol=TX-1` → 應回 401
- 用 Supabase 在 subscriptions 手動插入自己的 user_id、status=active、未來的 current_period_end → 能進看盤
- 再接藍新測試環境走完整付款流程

## 5. 兌換（序號 / 藍新訂單編號）
1. SQL Editor 執行 `supabase/schema.sql` 中「兌換功能」那一段（可重複執行）
2. 新增序號：`insert into redeem_codes (code, days, email) values ('EVENT2026-ABCD', 30, null);`
   - code 請存大寫；email 有填則只限該 Google 帳號兌換
3. 藍新訂單編號：NotifyURL 收到的每筆成功扣款都會寫入 `payments`。
   - 透過本站「開始訂閱」建立的訂單，會自動綁定下單帳號，別人無法認領
   - 從其他管道付款（例如藍新付款連結）的訂單，使用者輸入「商店訂單編號」或「藍新交易序號」即可綁定到自己的帳號，之後每期扣款也會自動延長
4. 必測
   - 用 anon key 呼叫 `rpc/redeem_code` → 應被拒絕（permission denied）
   - 同一組序號用兩個帳號兌換 → 第二個應顯示「已被使用」
   - 連續輸錯 10 次 → 應顯示「嘗試次數過多」
