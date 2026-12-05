// FILE PATH: api/human.js
//   GET  /api/human?telegramId=&initData=                         → { challenge:{token,question,options} }
//   POST /api/human { telegramId, initData, action:'verify', token, answer } → { ok:true } | { error, challenge }
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { makeChallenge, checkAnswer } from '../lib/humanCheck.js';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const { telegramId, initData } = src;
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });
  const tg = verifyTelegramInit(typeof initData === 'string' ? initData : '');
  if (!tg || String(tg.id) !== String(telegramId)) return res.status(403).json({ error: 'Invalid Telegram session' });
  const tgId = String(telegramId);

  const db = await getDb();
  const users = db.collection('users');
  const user = await users.findOne({ telegramId: tgId });
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.isBanned) return res.status(403).json({ error: 'Account banned' });
  if (user.accountLocked) return res.status(403).json({ error: 'account_locked' });

  if (req.method === 'GET') return res.status(200).json({ challenge: makeChallenge(tgId) });

  if (src.action !== 'verify') return res.status(400).json({ error: 'Invalid action' });
  const r = checkAnswer(tgId, src.token, src.answer);
  if (r === 'ok') {
    await users.updateOne({ telegramId: tgId }, { $set: { humanRequired: false, humanOkAt: new Date() } });
    return res.status(200).json({ ok: true });
  }
  await users.updateOne({ telegramId: tgId }, { $inc: { humanFailCount: 1 } }).catch(() => {});
  return res.status(200).json({ ok: false, error: r === 'wrong' || r === 'too_fast' ? r : 'expired', challenge: makeChallenge(tgId) });
}
