// api/config.js —— 回傳「公開」設定，供 index.html / admin.html 使用
//   url / key        Supabase 的 URL 與 publishable key
//   googleClientId   Google 登入用的 OAuth 用戶端 ID（公開資訊）；沒設定時登入頁維持原本的方式
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).json({
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_ANON_KEY,
    googleClientId: process.env.GOOGLE_CLIENT_ID || null,
  });
}
