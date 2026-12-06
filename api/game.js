// FILE PATH: api/ads.js
// (GitHub repo te ei path e file ta rakhbe: api/ads.js)

import { cyInc, cyMin } from '../lib/cycleStats.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { bdTodayKey } from '../lib/dateUtils.js';
import crypto from 'crypto';
import { refCheck } from '../lib/refReward.js';
import { detectBotPattern, lockForBotPattern, AD_CLAIM_HISTORY_KEEP } from '../lib/botGuard.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';
import { humanNeeded } from '../lib/humanCheck.js';
import { AD_SAFETY_DAYS } from '../lib/adCleanup.js';

// Anti-cheat (ported from NEWTUBE): the app must call action:'start' when an ad is tapped; the server signs
// the start time. A claim is only paid if the signed token is genuine, one-time, fresh, and the ad was on screen long enough.
const MIN_WATCH_SECONDS = 6;     // min ad on-screen time
const VIEW_TOLERANCE_SECONDS = 1.5;
const COOLDOWN_SECONDS = 7;       // min gap between two claims (the app also shows a 7s cooldown)
const TOKEN_MAX_AGE_SECONDS = 300;
const signStart = (tgId, network, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('adtoken:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:${network}:${t}`).digest('hex');

// Earn tab → Watch Ads & Earn TP. Each network has its own daily watch limit and TP reward per ad (rate set by admin).
// Counters reset every day at Bangladesh midnight (bdTodayKey).   Keys: ad1, ad2, ad4 (Earn tab) and ad5 (Task tab). Ad TP is paid straight to the main balance (no Lootbox any more).
//   limit = times per day · reward = TP per ad · s2s = Adsgram server confirms the ad (see below) · pool = which S2S credit pool it uses
const AD_NETWORKS = {
  // ===== EDIT HERE =====
  ad1: { label: 'AdsGram Daily',   limit: 10, reward: 15 },                 // Adsgram interstitial (int-35169): no reward callback exists for interstitials
  ad2: { label: 'AdsGram Special', limit: 10, reward: 25, s2s: true },       // Adsgram rewarded block 35170
  // ad3 (Monetag) was removed on purpose: the key stays unused so old stats are not mixed up
  ad4: { label: 'GigaPub Ad',      limit: 10, reward: 20 },
  // ad5 = Adsgram TASK block (task-63735), shown inside the Task tab. Paid ONLY after Adsgram's server confirmed it (S2S) -> s2sRequired
  ad5: { label: 'AdsGram Task',    limit: 10, reward: 20, s2s: true, s2sRequired: true, minWatch: 3, tokenMaxAge: 3600 },
  // =====================
};
const MIN_WATCH_FOR = 6;   // every Coinly ad is at least this long on screen (the app also waits 6s before it claims)
for (const c of Object.values(AD_NETWORKS)) c.noView = true; // the app does not send a view time: the server uses the signed start time (tap -> claim) instead

// ===== ADSGRAM S2S (server-to-server reward confirmation) =====
// Adsgram calls  GET /api/ads?s2s=1&network=<network>&userid=[userId]&secret=<ADSGRAM_S2S_SECRET>  after a user finishes an ad.
// We store one "credit". The app can only be paid for an Adsgram ad when a fresh credit from Adsgram exists for that user.
// Env (Render):  ADSGRAM_S2S_SECRET = any long random text (also written inside the Reward URL in the Adsgram dashboard)
//                ADSGRAM_S2S_OFF    = optional, comma list of networks to NOT enforce, e.g. ad2
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const s2sEnforced = (network, cfg) =>
  !!(cfg.s2s && (cfg.s2sRequired || process.env.ADSGRAM_S2S_SECRET) && process.env.ADSGRAM_S2S_SECRET &&
     !String(process.env.ADSGRAM_S2S_OFF || '').split(',').map(v => v.trim()).includes(network));
let s2sIndexDone = false;
async function handleS2S(req, res) {
  const secret = process.env.ADSGRAM_S2S_SECRET;
  if (!secret) return res.status(503).json({ error: 's2s_not_configured' });
  if (!safeEq(req.query.secret || '', secret)) return res.status(403).json({ error: 'forbidden' });
  const network = String(req.query.network || '');
  const cfg = AD_NETWORKS[network];
  if (!cfg || !cfg.s2s) return res.status(400).json({ error: 'invalid_network' });
  const userid = String(req.query.userid || '');
  if (!/^\d{3,15}$/.test(userid)) return res.status(400).json({ error: 'invalid_userid' });
  const db = await getDb();
  const col = db.collection('adsgramS2S');
  if (!s2sIndexDone) { s2sIndexDone = true; col.createIndex({ at: 1 }, { expireAfterSeconds: 86400 }).catch(() => {}); } // credits auto-delete after 1 day
  const open = await col.countDocuments({ telegramId: userid, network, used: false });
  if (open >= 20) return res.status(200).json({ ok: true, ignored: true });
  await col.insertOne({ telegramId: userid, network, used: false, at: new Date() });
  return res.status(200).json({ ok: true });
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET' && req.query?.s2s) {
    try { return await handleS2S(req, res); }
    catch (err) { console.error('ads s2s error:', err); return res.status(500).json({ error: 'Server error' }); }
  }

  const telegramId = req.query?.telegramId || req.body?.telegramId;
  const initData   = req.query?.initData   || req.body?.initData || '';

  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

  const tgUser = verifyTelegramInit(initData);
  if (!tgUser || String(tgUser.id) !== String(telegramId)) {
    return res.status(403).json({ error: 'Invalid Telegram session' });
  }

  const tgId = String(telegramId);
  const today = bdTodayKey();

  try {
    const db = await getDb();
    const users = db.collection('users');
    const user = await users.findOne({ telegramId: tgId });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account banned' });

    if (req.method === 'GET') {
      const watchedToday = user.adTasks?.[today] || {};
      const status = Object.entries(AD_NETWORKS).map(([key, cfg]) => ({
        network: key,
        label: cfg.label,
        reward: cfg.reward,
        limit: cfg.limit,
        watched: watchedToday[key] || 0,
      }));
      return res.status(200).json({ success: true, networks: status });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { network, action, startTime, signature, viewMs } = req.body;
    const decoys = decoyFieldsIn(req.body); // 🪤 the app never sends a reward / amount field with an ad
    if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `ads: ${decoys.join(',')}`); return res.status(400).json({ error: 'Bad request' }); }
    const cfg = AD_NETWORKS[network];
    if (!cfg) { await trapHit(db, tgId, 'bad_ad_network', String(network).slice(0, 40)); return res.status(400).json({ error: 'Invalid network' }); }
    if (user.accountLocked) return res.status(403).json({ error: 'account_locked' });
    if (humanNeeded(user, 'claim')) return res.status(403).json({ error: 'human_check_required' }); // 🧑 bot fighter

    // step 1: tap -> server issues a signed start token
    if (action === 'start') {
      const t = Date.now();
      return res.status(200).json({ success: true, startTime: t, signature: signStart(tgId, network, t) });
    }

    // step 2: claim -> verify token, timing, cooldown, bot pattern
    if (!startTime || !signature) return res.status(400).json({ error: 'missing_ad_token' });
    const startNum = Number(startTime);
    if (signStart(tgId, network, startNum) !== signature) return res.status(400).json({ error: 'invalid_ad_token' });
    const elapsed = (Date.now() - startNum) / 1000;
    if (!(elapsed >= 0)) return res.status(400).json({ error: 'invalid_ad_token' });
    const maxAge = cfg.tokenMaxAge || TOKEN_MAX_AGE_SECONDS;
    const minWatch = cfg.minWatch || MIN_WATCH_SECONDS;
    if (elapsed > maxAge) return res.status(400).json({ error: 'ad_token_expired' });
    if (elapsed < minWatch) return res.status(400).json({ error: 'watch_time_too_short' });
    const view = Number(viewMs) / 1000;
    if (!cfg.noView) {
      if (!Number.isFinite(view) || view < MIN_WATCH_SECONDS) return res.status(400).json({ error: 'watch_time_too_short' });
      if (view > elapsed + VIEW_TOLERANCE_SECONDS) return res.status(400).json({ error: 'invalid_view_time' });
    }
    if (user.lastAdClaimAt && Date.now() - new Date(user.lastAdClaimAt).getTime() < COOLDOWN_SECONDS * 1000)
      return res.status(400).json({ error: 'ad_cooldown' });

    const sample = { s: startNum, c: Date.now(), w: Math.round(elapsed * 10) / 10, v: Math.round((cfg.noView ? elapsed : view) * 10) / 10 };
    if (!cfg.s2sRequired) {
      const hit = detectBotPattern([...(user.recentAdClaims || []), sample]);
      if (hit) {
        const lk = await lockForBotPattern(db, tgId, hit, `Network: ${network}`, [...(user.recentAdClaims || []), sample]);
        if (lk === true) return res.status(403).json({ error: 'account_locked' });
        if (lk === 'human') return res.status(403).json({ error: 'human_check_required' });
      }
    }

    // Adsgram S2S: only pay when Adsgram's own server confirmed this ad (credit created by handleS2S). Reserve it atomically.
    let credit = null;
    if (cfg.s2sRequired && !process.env.ADSGRAM_S2S_SECRET) return res.status(503).json({ error: 's2s_not_configured' }); // never pay a task ad without Adsgram's confirmation
    if (s2sEnforced(network, cfg)) {
      const r = await db.collection('adsgramS2S').findOneAndUpdate(
        { telegramId: tgId, network, used: false, ...(cfg.s2sRequired ? {} : { at: { $gte: new Date(startNum - 3000) } }) },
        { $set: { used: true, usedAt: new Date() } },
        { sort: { at: 1 } }
      );
      credit = r?.value || r;
      if (!credit || !credit._id) return res.status(409).json({ error: 's2s_pending' }); // callback not here yet — app retries
    }
    const releaseCredit = () => credit ? db.collection('adsgramS2S').updateOne({ _id: credit._id }, { $set: { used: false } }).catch(() => {}) : null;

    const path = `adTasks.${today}.${network}`;

    // Atomic: only succeeds if today's count for this network is still
    // under the daily limit at the moment of the update.
    const result = await users.findOneAndUpdate(
      {
        telegramId: tgId,
        $and: [
          { $or: [{ [path]: { $exists: false } }, { [path]: { $lt: cfg.limit } }] },
          { $or: [{ lastAdStartUsed: { $exists: false } }, { lastAdStartUsed: { $lt: startNum } }] }, // token is one-time
        ],
      },
      {
        $inc: { tpBalance: cfg.reward, [path]: 1, totalAdsWatched: 1, ...cyInc(network, cfg.reward) }, // ad TP goes straight to the main balance
        $min: cyMin(), // cycle report counters (lib/cycleStats.js)
        $set: { lastAdClaimAt: new Date(), lastAdStartUsed: startNum },
        // $push: ad history for the bot guard + AdsGram claim times (the withdraw requirement "5 AdsGram ads in the last 24h")
        ...(cfg.s2sRequired ? {} : { $push: { recentAdClaims: { $each: [sample], $slice: -AD_CLAIM_HISTORY_KEEP } } }),
      },
      { returnDocument: 'after' }
    );
    const updated = result?.value || result;
    if (!updated) {
      await releaseCredit();
      return res.status(400).json({ error: `Daily limit reached for ${cfg.label}` });
    }
    const watched = updated.adTasks?.[today]?.[network] || 0;

    // Prune adTasks day-keys older than 30 days — once a day's counters are
    // read here, nothing ever looks at them again, so left alone this
    // object grows by one key per day forever. Cheap: only writes when
    // there's actually something stale (string comparison works because
    // the keys are YYYY-MM-DD, which sorts lexically like a real date).
    const cutoffKey = new Date(Date.now() - AD_SAFETY_DAYS * 86400000).toISOString().slice(0, 10);
    const staleKeys = Object.keys(updated.adTasks || {}).filter(k => k < cutoffKey);
    if (staleKeys.length) {
      const unset = {};
      for (const k of staleKeys) unset[`adTasks.${k}`] = '';
      await users.updateOne({ telegramId: tgId }, { $unset: unset });
    }

    await refCheck(db, updated); // referral step 3: friend watched 20 ads (lib/refReward.js)
    return res.status(200).json({ success: true, reward: cfg.reward, watched, limit: cfg.limit, balance: updated.tpBalance });
  } catch (err) {
    console.error('ads.js error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
          }
