// api/device.js —— 登出時釋放這台裝置的名額
import { admin, requireUser, DEVICE_ID_RE } from './_lib/auth.js';

export default async function handler(req, res) {
  if (req.method !== 'DELETE') return res.status(405).json({ error: 'method' });
  const user = await requireUser(req, res);
  if (!user) return;

  const id = String(req.headers['x-device-id'] || '');
  if (DEVICE_ID_RE.test(id)) {
    await admin.from('devices').delete().eq('user_id', user.id).eq('device_id', id);
  }
  res.status(200).json({ ok: true });
}
