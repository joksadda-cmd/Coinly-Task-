// FILE PATH: lib/settings.js
// ⚙️ ADMIN SETTINGS — values the admin can change from the Telegram bot (Admin Panel → ⚙️ Settings), no code edit, no redeploy.
// Stored in MongoDB: collection "settings", one document { _id: 'main', values: { key: value } }.
// Anything the admin never changed uses the default below. Read with:  const S = await getSettings(db);
//
// Used by: api/withdraw.js (rates, min/max, fee, requirements), api/tgrass.js (reward range), api/bot.js (the settings menu).
import { getDb } from './mongodb.js';

// type: 'num' (number) | 'bool' (on/off).  min/max = allowed range.  hint = shown to the admin when he edits the value.
export const SETTING_DEFS = {
  // ── Coin rate (payouts are USDT only) ─────────────────────
  tpPerUsd:      { group: 'rate', label: 'TP per $1 (USDT)',        type: 'num', def: 20000, min: 1, max: 1e9, hint: 'How many TP are worth 1 USDT. Example: 20000 means 20,000 TP = $1.' },
  // ── Withdraw limits ───────────────────────────────────────
  minWithdraw:   { group: 'limits', label: 'Min withdraw (TP)',  type: 'num', def: 1000,  min: 1, max: 1e9, hint: 'Smallest withdrawal, in TP.' },
  maxWithdraw:   { group: 'limits', label: 'Max withdraw (TP)',  type: 'num', def: 0,     min: 0, max: 1e10, hint: 'Biggest withdrawal per request, in TP. 0 = no maximum.' },
  feePercent:    { group: 'limits', label: 'Withdraw fee (%)',   type: 'num', def: 0,     min: 0, max: 90, hint: 'Percent taken from the payout. The user is charged the full TP but is paid in USDT for (100 - fee)%. 0 = no fee.' },
  maxPerDay:     { group: 'limits', label: 'Withdrawals per day', type: 'num', def: 1,    min: 1, max: 50, hint: 'How many withdrawals one user may make per Bangladesh day.' },
  walletChangeMax: { group: 'limits', label: 'Wallet changes per user', type: 'num', def: 2, min: 0, max: 20, hint: 'How many times a user may ask the admin to change his saved Tonkeeper wallet (lifetime).' },
  // ── Withdraw requirements ─────────────────────────────────
  tasksRequired: { group: 'req', label: 'Tasks required (lifetime)',  type: 'num', def: 10, min: 0, max: 100000, hint: 'Finished tasks a user needs before he can withdraw. 0 = off.' },
  adsRequired:   { group: 'req', label: 'Ads required (today)',       type: 'num', def: 10, min: 0, max: 1000,   hint: 'Ads the user must watch TODAY (Bangladesh day) before he can withdraw. 0 = off.' },
  refsRequired:  { group: 'req', label: 'Referrals required',         type: 'num', def: 0,  min: 0, max: 100000, hint: 'Friends the user must have invited before he can withdraw. 0 = off.' },
  accountAgeHours: { group: 'req', label: 'Min account age (hours)',  type: 'num', def: 0,  min: 0, max: 8760,   hint: 'Only for the first withdrawal: the account must be at least this old. 0 = off.' },
  requireJoin:   { group: 'req', label: 'Must stay in channel + group', type: 'bool', def: process.env.REQUIRE_JOIN !== '0', hint: 'ON = a user who left the official channel or group cannot withdraw.' },
  withdrawalsOpen: { group: 'req', label: 'Withdrawals open',         type: 'bool', def: process.env.WITHDRAWALS_OPEN !== '0', hint: 'OFF = nobody can create a new withdrawal (old requests are still processed).' },
  // ── Tgrass (Special Reward in the Earn tab) ───────────────
  tgrassMin:     { group: 'tgrass', label: 'Tgrass reward · min (TP)', type: 'num', def: 40, min: 0, max: 1e7, hint: 'Smallest TP paid when a user finishes the sponsor tasks.' },
  tgrassMax:     { group: 'tgrass', label: 'Tgrass reward · max (TP)', type: 'num', def: 100, min: 0, max: 1e7, hint: 'Biggest TP paid when a user finishes the sponsor tasks (random between min and max).' },
  // ── Referral step rewards (paid ONCE per friend to the person who invited him) ──
  refJoinReward:  { group: 'refstep', label: 'Join reward (TP)',          type: 'num', def: 100, min: 0, max: 1e7, hint: 'TP the inviter gets when the friend joins the bot, channel and group (verified). 0 = off.' },
  refTasksNeed:   { group: 'refstep', label: 'Tasks needed (friend)',     type: 'num', def: 5,   min: 1, max: 100000, hint: 'How many tasks the friend must finish for the Task bonus.' },
  refTasksReward: { group: 'refstep', label: 'Task reward (TP)',          type: 'num', def: 50,  min: 0, max: 1e7, hint: 'TP the inviter gets when the friend finishes the needed tasks. 0 = off.' },
  refDiceNeed:    { group: 'refstep', label: 'Dice rolls needed (friend)', type: 'num', def: 5,  min: 1, max: 100000, hint: 'How many dice rolls the friend must make for the Dice bonus.' },
  refDiceReward:  { group: 'refstep', label: 'Dice reward (TP)',          type: 'num', def: 100, min: 0, max: 1e7, hint: 'TP the inviter gets when the friend made the needed dice rolls. 0 = off.' },
  refAdsNeed:     { group: 'refstep', label: 'Ads needed (friend)',       type: 'num', def: 20,  min: 1, max: 100000, hint: 'How many ads the friend must watch (Earn tab) for the Earn bonus.' },
  refAdsReward:   { group: 'refstep', label: 'Earn (ads) reward (TP)',    type: 'num', def: 100, min: 0, max: 1e7, hint: 'TP the inviter gets when the friend watched the needed ads. 0 = off.' },
  // ── Generation commission (paid when a withdrawal is APPROVED, on top: nothing is taken from the withdrawer) ──
  gen1Pct:        { group: 'refgen', label: '1st generation commission (%)', type: 'num', def: 15, min: 0, max: 100, hint: 'Percent of the approved withdrawal paid to the person who invited the withdrawer (direct friend). 0 = off.' },
  gen2Pct:        { group: 'refgen', label: '2nd generation commission (%)', type: 'num', def: 0,  min: 0, max: 100, hint: 'Percent paid to the inviter of the inviter (friend of a friend). 0 = off.' },
  gen3Pct:        { group: 'refgen', label: '3rd generation commission (%)', type: 'num', def: 0,  min: 0, max: 100, hint: 'Percent paid to the 3rd level up. 0 = off.' },
  tgrassDaily:   { group: 'tgrass', label: 'Tgrass rewards per user per day', type: 'num', def: 30, min: 0, max: 1000, hint: 'How many Tgrass rewards one user can get per Bangladesh day. 0 = Tgrass off.' },
};
export const SETTING_GROUPS = {
  rate:   '💱 Coin rate',
  limits: '💸 Withdraw limits & fee',
  req:    '✅ Withdraw requirements',
  refstep: '🎁 Referral rewards (per friend)',
  refgen: '🌐 Generation commission (withdraw)',
  tgrass: '🌿 Tgrass reward',
};

export const defaultSettings = () => Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.def]));

// Make a value safe: right type, inside the allowed range. Returns { ok, value } or { ok:false, error }.
export function cleanSetting(key, raw) {
  const d = SETTING_DEFS[key];
  if (!d) return { ok: false, error: 'Unknown setting.' };
  if (d.type === 'bool') {
    const v = String(raw).trim().toLowerCase();
    if (['1', 'on', 'yes', 'true'].includes(v)) return { ok: true, value: true };
    if (['0', 'off', 'no', 'false'].includes(v)) return { ok: true, value: false };
    return { ok: false, error: 'Send on or off.' };
  }
  const n = Number(String(raw).trim().replace(/,/g, ''));
  if (!Number.isFinite(n)) return { ok: false, error: 'That is not a number.' };
  if (n < d.min || n > d.max) return { ok: false, error: `Allowed range: ${d.min} to ${d.max.toLocaleString('en')}.` };
  return { ok: true, value: Math.round(n * 1e6) / 1e6 };
}

let cache = null, cacheAt = 0;
const TTL_MS = 10_000;   // a change made by the admin is live for everybody within 10 seconds

export async function getSettings(db) {
  if (cache && Date.now() - cacheAt < TTL_MS) return cache;
  let saved = {};
  try {
    const d = await (db || await getDb()).collection('settings').findOne({ _id: 'main' });
    saved = d?.values || {};
  } catch (e) { console.error('getSettings failed (using last known / defaults):', e.message); if (cache) return cache; }
  const out = defaultSettings();
  for (const k of Object.keys(out)) {
    if (saved[k] === undefined) continue;
    const c = cleanSetting(k, saved[k]);
    if (c.ok) out[k] = c.value;      // a broken saved value falls back to the default
  }
  cache = out; cacheAt = Date.now();
  return out;
}

export async function setSetting(db, key, raw) {
  const c = cleanSetting(key, raw);
  if (!c.ok) return c;
  await (db || await getDb()).collection('settings').updateOne({ _id: 'main' }, { $set: { [`values.${key}`]: c.value, updatedAt: new Date() } }, { upsert: true });
  cache = null;
  return c;
}

export async function resetSetting(db, key) {
  if (!SETTING_DEFS[key]) return { ok: false, error: 'Unknown setting.' };
  await (db || await getDb()).collection('settings').updateOne({ _id: 'main' }, { $unset: { [`values.${key}`]: '' } }, { upsert: true });
  cache = null;
  return { ok: true, value: SETTING_DEFS[key].def };
}

// "20,000" / "0.5" style number for messages
export const fmtNum = (n) => Number(n).toLocaleString('en', { maximumFractionDigits: 6 });
