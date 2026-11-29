// api/newebpay-return.js —— 藍新 ReturnURL 是以瀏覽器 POST 過來，靜態頁無法接收 POST，
// 這裡接住後用 303 轉回首頁。真正的開通以 NotifyURL 為準，這裡不處理任何付款結果。
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(303, '/?paid=1');
}
