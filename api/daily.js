// FILE PATH: api/daily.js
// Promo codes (the route keeps its old name "daily" so server.js / shield limits stay the same).
//
//   POST /api/daily { action:'promo', code, checkOnly:true }                        → { valid, reward, startTime, signature }   (before the ad)
//   POST /api/daily { action:'promo', code, startTime, signature }                  → pays the code                              (after the ad)
//
// The old version never checked that an ad was really watched between the two calls. Now the first call hands out a
// SIGNED start token and the claim is refused unless that token is genuine, one-time, and at least PROMO_MIN_WATCH_SECONDS old.
import crypto from 'crypto';
import { cyInc, cyMin } from '../lib/cycleStats.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { humanNeeded } from '../lib/humanCheck.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';

const PROMO_MIN_WATCH_SECONDS = 6;     // the app shows a Monetag / GigaPub ad in between (6s minimum there too)
const PROMO_TOKEN_MAX_AGE_SECONDS = 300;
const signPromo = (tgId, code, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('promotoken:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:${code}:${t}`).digest('hex');

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { telegramId, initData, action, code } = req.body;
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });
  const tgUser = verifyTelegramInit(initData);
  if (!tgUser || String(tgUser.id) !== String(telegramId)) return res.status(403).json({ error: 'Invalid Telegram session' });
  const tgId = String(telegramId);

  try {
    const db = await getDb();
    const users = db.collection('users');
    const user = await users.findOne({ telegramId: tgId });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account banned' });

    if (action !== 'promo') { await trapHit(db, tgId, 'bad_action', `daily: ${String(action).slice(0, 40)}`); return res.status(400).json({ error: 'Invalid action.' }); }
    const decoys = decoyFieldsIn(req.body);
    if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `daily: ${decoys.join(',')}`); return res.status(400).json({ error: 'Bad request' }); }
    if (!code) return res.status(400).json({ error: 'code required' });
    if (user.accountLocked) return res.status(403).json({ error: 'account_locked' });
    if (humanNeeded(user, 'claim')) return res.status(403).json({ error: 'human_check_required' });

    const cleanCode = String(code).toUpperCase().trim().slice(0, 40);
    const promos = db.collection('promos');
    const promo = await promos.findOne({ code: cleanCode });
    { const f = globalThis.__promoFails?.get(tgId); if (f && f.until > Date.now() && f.n > 10) return res.status(429).json({ valid: false, error: 'Too many wrong codes. Try again in a few minutes.' }); }

    // Validate
    if (!promo) {
      // guessing codes: max 10 wrong tries per 10 minutes per user
      const nowT = Date.now(), rec = (globalThis.__promoFails ||= new Map());
      const f = rec.get(tgId) && rec.get(tgId).until > nowT ? rec.get(tgId) : { n: 0, until: nowT + 600000 };
      f.n++; rec.set(tgId, f);
      if (rec.size > 5000) for (const [k, v] of rec) if (v.until < nowT) rec.delete(k);
      if (f.n > 10) return res.status(429).json({ valid: false, error: 'Too many wrong codes. Try again in a few minutes.' });
      return res.status(200).json({ valid: false, error: 'Invalid promo code.' });
    }
    if (promo.expiresAt && new Date(promo.expiresAt) < new Date()) return res.status(200).json({ valid: false, error: 'Promo code expired.' });
    if (promo.maxUses && promo.usedCount >= promo.maxUses) return res.status(200).json({ valid: false, error: 'Promo code limit reached.' });
    if ((user.promosUsed || []).includes(cleanCode)) return res.status(200).json({ valid: false, error: 'Already used this promo code.' });

    // step 1: check only → the app now shows an ad. The signed token proves WHEN the ad started.
    if (req.body.checkOnly) {
      const t = Date.now();
      return res.status(200).json({ valid: true, reward: promo.reward, startTime: t, signature: signPromo(tgId, cleanCode, t) });
    }

    // step 2: claim → the token must be genuine, one-time and old enough
    const { startTime, signature } = req.body;
    if (!startTime || !signature) return res.status(400).json({ error: 'missing_ad_token' });
    const startNum = Number(startTime);
    if (signPromo(tgId, cleanCode, startNum) !== signature) return res.status(400).json({ error: 'invalid_ad_token' });
    const elapsed = (Date.now() - startNum) / 1000;
    if (!(elapsed >= 0)) return res.status(400).json({ error: 'invalid_ad_token' });
    if (elapsed > PROMO_TOKEN_MAX_AGE_SECONDS) return res.status(400).json({ error: 'ad_token_expired' });
    if (elapsed < PROMO_MIN_WATCH_SECONDS) return res.status(400).json({ error: 'watch_time_too_short' });

    // 1) reserve one use of the code ATOMICALLY (two people can never take the last slot together)
    const slot = await promos.findOneAndUpdate(
      { code: cleanCode, $or: [{ maxUses: { $in: [0, null] } }, { $expr: { $lt: [{ $ifNull: ['$usedCount', 0] }, '$maxUses'] } }] },
      { $inc: { usedCount: 1 } }
    );
    if (!(slot?.value !== undefined ? slot.value : slot)) return res.status(200).json({ valid: false, error: 'Promo code limit reached.' });

    // 2) pay the user, only if this code is not already in promosUsed (double tap safe) and the token was never used
    const result = await users.findOneAndUpdate(
      { telegramId: tgId, promosUsed: { $ne: cleanCode }, $or: [{ lastPromoTok: { $exists: false } }, { lastPromoTok: { $lt: startNum } }] },
      { $inc: { tpBalance: promo.reward, ...cyInc('promo', promo.reward) }, $min: cyMin(), $set: { lastPromoTok: startNum }, $push: { promosUsed: cleanCode } },
      { returnDocument: 'after' }
    );
    const updated = result?.value || result;
    if (!updated) {
      await promos.updateOne({ code: cleanCode }, { $inc: { usedCount: -1 } }); // give the reserved use back
      return res.status(200).json({ valid: false, error: 'Already used this promo code.' });
    }
    return res.status(200).json({ success: true, reward: promo.reward, balance: updated.tpBalance });
  } catch (err) {
    console.error('daily.js error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
      }
