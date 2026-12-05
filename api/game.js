// FILE PATH: api/game.js
// Lootbox + Lucky Dice (replaces the old client-side logic of Coinly Task: the browser can no longer pick its own reward).
//
//   POST /api/game { action:'lootboxClaim' }                          → moves the Lootbox TP to the main balance
//   POST /api/game { action:'diceStart' }                             → { startTime, signature }  (tap on "Roll": server checks the 4h cooldown first)
//   POST /api/game { action:'dice', startTime, signature }            → the SERVER rolls two dice and pays  { d1, d2, sum, type, reward }
//   GET  /api/game?action=status                                      → lootbox + dice numbers
//
// Rules (EDIT HERE):
//   Lootbox: needs at least LOOTBOX_MIN TP, at most LOOTBOX_CLAIMS_PER_DAY claims per Bangladesh day.
//   Dice: one roll every DICE_COOLDOWN_HOURS, one AdsGram ad (block 35170) before each roll.
//         under 7 = 45% → +30 TP · lucky 7 = 10% → +50 TP · over 7 = 45% → +30 TP
import crypto from 'crypto';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { bdTodayKey } from '../lib/dateUtils.js';
import { cyInc, cyMin } from '../lib/cycleStats.js';
import { humanNeeded } from '../lib/humanCheck.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';
import { refCheck } from '../lib/refReward.js';

// ===== EDIT HERE =====
const LOOTBOX_MIN = 300;
const LOOTBOX_CLAIMS_PER_DAY = 2;
const DICE_COOLDOWN_MS = 4 * 3600 * 1000;
const DICE_MIN_WATCH_SECONDS = 6;      // the ad must take at least this long between "start" and "roll"
const DICE_TOKEN_MAX_AGE_SECONDS = 300;
const DICE_S2S_POOL = 'ad2';           // the dice ad is AdsGram block 35170, the same block as "AdsGram Special" (api/ads.js ad2)
// =====================

const signStart = (tgId, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('adtoken:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:dice:${t}`).digest('hex');

const DICE = {
  under: [[1, 1], [1, 2], [1, 3], [1, 4], [2, 3], [2, 2], [1, 5], [2, 4], [3, 3]],
  lucky: [[1, 6], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1]],
  over:  [[2, 6], [3, 5], [4, 4], [3, 6], [4, 5], [5, 5], [4, 6], [5, 6], [6, 6]],
};
function rollOutcome() {
  const r = crypto.randomInt(0, 100);                       // crypto-grade random, 0..99
  const type = r < 45 ? 'under' : r < 55 ? 'lucky' : 'over';
  const list = DICE[type];
  const [d1, d2] = list[crypto.randomInt(0, list.length)];
  return { d1, d2, sum: d1 + d2, type, reward: type === 'lucky' ? 50 : 30 };
}

const s2sOn = () => !!process.env.ADSGRAM_S2S_SECRET && !String(process.env.ADSGRAM_S2S_OFF || '').split(',').map((v) => v.trim()).includes(DICE_S2S_POOL);

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const telegramId = src.telegramId;
  if (!telegramId) return res.status(400).json({ success: false, error: 'telegramId required' });
  const tg = verifyTelegramInit(src.initData || '');
  if (!tg || String(tg.id) !== String(telegramId)) return res.status(403).json({ success: false, error: 'Invalid Telegram session' });
  const tgId = String(telegramId);

  try {
    const db = await getDb();
    const users = db.collection('users');
    const user = await users.findOne({ telegramId: tgId });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ success: false, error: 'Account banned' });
    const today = bdTodayKey();

    if (req.method === 'GET') {
      return res.status(200).json({
        success: true,
        lootbox: { balance: user.lootboxBalance || 0, min: LOOTBOX_MIN, claimsToday: user.lootboxClaimDay === today ? (user.lootboxClaimCount || 0) : 0, claimsPerDay: LOOTBOX_CLAIMS_PER_DAY },
        dice: { rolls: user.diceRolls || 0, earned: user.diceEarned || 0, lastRollAt: user.lastDiceAt ? new Date(user.lastDiceAt).getTime() : 0, cooldownMs: DICE_COOLDOWN_MS },
      });
    }
    if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

    const decoys = decoyFieldsIn(req.body); // 🪤 the app never sends a reward / amount field here
    if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `game: ${decoys.join(',')}`); return res.status(400).json({ success: false, error: 'Bad request' }); }
    if (user.accountLocked) return res.status(403).json({ success: false, error: 'account_locked' });
    const action = String(req.body.action || '');

    // ── 🎁 Lootbox → main balance ─────────────────────────────
    if (action === 'lootboxClaim') {
      if (humanNeeded(user, 'claim')) return res.status(403).json({ success: false, error: 'human_check_required' });
      if ((user.lootboxBalance || 0) < LOOTBOX_MIN) return res.status(400).json({ success: false, error: `Collect at least ${LOOTBOX_MIN} TP in the Lootbox first.` });
      // ONE atomic update: the balance, the 2-per-day limit and the day change are all decided inside the database,
      // so two quick taps can never claim twice. (update pipeline = Mongo 4.2+, Atlas is always newer)
      const before = await users.findOneAndUpdate(
        {
          telegramId: tgId, isBanned: { $ne: true }, accountLocked: { $ne: true },
          lootboxBalance: { $gte: LOOTBOX_MIN },
          $or: [{ lootboxClaimDay: { $ne: today } }, { lootboxClaimCount: { $exists: false } }, { lootboxClaimCount: { $lt: LOOTBOX_CLAIMS_PER_DAY } }],
        },
        [{
          $set: {
            tpBalance: { $add: [{ $ifNull: ['$tpBalance', 0] }, '$lootboxBalance'] },
            lootboxClaimCount: { $cond: [{ $eq: ['$lootboxClaimDay', today] }, { $add: [{ $ifNull: ['$lootboxClaimCount', 0] }, 1] }, 1] },
            lootboxClaimDay: today,
            lootboxBalance: 0,
            lootboxLastAmount: '$lootboxBalance',
            cy: { $mergeObjects: [{ $ifNull: ['$cy', {}] }, {
              since: { $ifNull: ['$cy.since', new Date()] },
              lootboxN: { $add: [{ $ifNull: ['$cy.lootboxN', 0] }, 1] },
              lootboxW: { $add: [{ $ifNull: ['$cy.lootboxW', 0] }, '$lootboxBalance'] },
            }] },
          },
        }],
        { returnDocument: 'before' }
      );
      const b = before?.value !== undefined ? before.value : before;
      if (!b || !b._id) {
        const again = await users.findOne({ telegramId: tgId }, { projection: { lootboxClaimDay: 1, lootboxClaimCount: 1, lootboxBalance: 1 } });
        if (again?.lootboxClaimDay === today && (again.lootboxClaimCount || 0) >= LOOTBOX_CLAIMS_PER_DAY)
          return res.status(400).json({ success: false, error: `Daily limit reached (${LOOTBOX_CLAIMS_PER_DAY}/${LOOTBOX_CLAIMS_PER_DAY}). Come back tomorrow.` });
        return res.status(400).json({ success: false, error: `Collect at least ${LOOTBOX_MIN} TP in the Lootbox first.` });
      }
      const claimed = b.lootboxBalance || 0;
      const usedToday = (b.lootboxClaimDay === today ? (b.lootboxClaimCount || 0) : 0) + 1;
      return res.status(200).json({
        success: true, claimed, balance: (b.tpBalance || 0) + claimed,
        claimsLeft: Math.max(0, LOOTBOX_CLAIMS_PER_DAY - usedToday), claimsToday: usedToday,
      });
    }

    // ── 🎲 Dice: step 1, the tap. Cooldown is checked BEFORE the ad, so nobody watches an ad for nothing. ──
    if (action === 'diceStart') {
      if (humanNeeded(user, 'claim')) return res.status(403).json({ success: false, error: 'human_check_required' });
      const last = user.lastDiceAt ? new Date(user.lastDiceAt).getTime() : 0;
      if (Date.now() - last < DICE_COOLDOWN_MS) return res.status(400).json({ success: false, error: 'Please wait for the cooldown to finish.', retryInMs: DICE_COOLDOWN_MS - (Date.now() - last) });
      const t = Date.now();
      return res.status(200).json({ success: true, startTime: t, signature: signStart(tgId, t) });
    }

    // ── 🎲 Dice: step 2, after the ad. The SERVER rolls. ──
    if (action === 'dice') {
      const { startTime, signature } = req.body;
      if (!startTime || !signature) return res.status(400).json({ success: false, error: 'missing_ad_token' });
      const startNum = Number(startTime);
      if (signStart(tgId, startNum) !== signature) return res.status(400).json({ success: false, error: 'invalid_ad_token' });
      const elapsed = (Date.now() - startNum) / 1000;
      if (!(elapsed >= 0)) return res.status(400).json({ success: false, error: 'invalid_ad_token' });
      if (elapsed > DICE_TOKEN_MAX_AGE_SECONDS) return res.status(400).json({ success: false, error: 'ad_token_expired' });
      if (elapsed < DICE_MIN_WATCH_SECONDS) return res.status(400).json({ success: false, error: 'watch_time_too_short' });
      if (humanNeeded(user, 'claim')) return res.status(403).json({ success: false, error: 'human_check_required' });

      // AdsGram server confirmation (S2S): the roll is paid only when Adsgram's own server confirmed this ad.
      let credit = null;
      if (s2sOn()) {
        const r = await db.collection('adsgramS2S').findOneAndUpdate(
          { telegramId: tgId, network: DICE_S2S_POOL, used: false, at: { $gte: new Date(startNum - 3000) } },
          { $set: { used: true, usedAt: new Date() } },
          { sort: { at: 1 } }
        );
        credit = r?.value || r;
        if (!credit || !credit._id) return res.status(409).json({ success: false, error: 's2s_pending' }); // callback not here yet: the app asks again
      }
      const releaseCredit = () => (credit ? db.collection('adsgramS2S').updateOne({ _id: credit._id }, { $set: { used: false } }).catch(() => {}) : null);

      const out = rollOutcome();
      const now = Date.now();
      // atomic: the cooldown and the one-time token are decided inside the update, so a double tap pays once
      const r = await users.findOneAndUpdate(
        {
          telegramId: tgId, isBanned: { $ne: true }, accountLocked: { $ne: true },
          $and: [
            { $or: [{ lastDiceAt: { $exists: false } }, { lastDiceAt: { $lte: new Date(now - DICE_COOLDOWN_MS) } }] },
            { $or: [{ lastDiceTok: { $exists: false } }, { lastDiceTok: { $lt: startNum } }] },
          ],
        },
        {
          $inc: { tpBalance: out.reward, diceRolls: 1, diceEarned: out.reward, ...cyInc('dice', out.reward) },
          $min: cyMin(),
          $set: { lastDiceAt: new Date(now), lastDiceTok: startNum },
        },
        { returnDocument: 'after' }
      );
      const u = r?.value !== undefined ? r.value : r;
      if (!u || !u._id) { await releaseCredit(); return res.status(400).json({ success: false, error: 'Please wait for the cooldown to finish.' }); }
      await refCheck(db, u); // referral step: friend rolled the dice N times (lib/refReward.js)
      return res.status(200).json({ success: true, ...out, balance: u.tpBalance, rolls: u.diceRolls, earned: u.diceEarned, lastRollAt: now });
    }

    // anything else is not something the real app sends
    await trapHit(db, tgId, 'bad_action', `game: ${action}`.slice(0, 60));
    return res.status(400).json({ success: false, error: 'Bad request' });
  } catch (err) {
    console.error('game.js error:', err);
    return res.status(500).json({ success: false, error: 'Server error' });
  }
        }
