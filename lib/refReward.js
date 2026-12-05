// FILE PATH: lib/refReward.js
// COINLY TASK 3-STEP REFERRAL SYSTEM (paid to the person who invited, each step ONCE per friend):
//     step 1  join   +50 TP   friend joined the bot, the channel AND the community (verified by Telegram)
//     step 2  tasks  +80 TP   friend completed 10 tasks
//     step 3  ads    +100 TP  friend watched 20 ads
//  Total per friend: 230 TP. Only the direct referrer earns (no 2nd generation, no withdraw commission).
//
// CPU / DB safety (same idea as Gram Edge Farm): refCheck() works only on the user document the caller ALREADY has
// (the result of its own update), so a normal event costs 0 extra DB calls. The DB is touched only when a step is
// newly reached: 1 write on the friend (flag) + 1 write on the referrer (TP). Once all steps are done, refProg.done stops every check.
import { cyInc, cyMin } from './cycleStats.js';

export const REF = { join: 50, tasks: 80, ads: 100 };
export const REF_NEED = { tasks: 10, ads: 20 };
export const GEN1_PCT = 0;   // Coinly Task pays NO withdraw commission (kept as an export so older imports do not break)
export const MILESTONES = []; // no "active friends" milestones in Coinly Task

async function payStep(db, u, hit) {
  const users = db.collection('users');
  const total = hit.reduce((s, m) => s + REF[m], 0);
  const set = {};
  for (const m of hit) set[`refProg.${m}`] = true;
  const p = u.refProg || {};
  if (['join', 'tasks', 'ads'].every((m) => p[m] || hit.includes(m))) set['refProg.done'] = true;

  // flip the flags first (atomic, so a double event can never pay twice), then pay the referrer
  const flag = await users.findOneAndUpdate(
    { telegramId: u.telegramId, $and: hit.map((m) => ({ [`refProg.${m}`]: { $ne: true } })) },
    { $set: set, $inc: { refBonusGenerated: total } }
  );
  if (!(flag?.value || (flag && flag._id))) return;
  const inc = { tpBalance: total, totalRefEarnedTP: total, ...cyInc('refStep', total) };
  for (const m of hit) { inc[`refStats.${m}.n`] = 1; inc[`refStats.${m}.mm`] = REF[m]; }
  await users.updateOne(
    { telegramId: u.referredBy, isBanned: { $ne: true }, accountLocked: { $ne: true } },
    { $inc: inc, $min: cyMin() }
  );
}

// u = the friend's user document AFTER the event (task / ad / join check)
export async function refCheck(db, u) {
  try {
    const p = u?.refProg;
    if (!p || !u.referredBy || u.accountLocked || u.isBanned) return;   // fake / locked friends never pay the referrer
    if (p.done) return;
    const hit = [];
    if (!p.join && u.joinVerified) hit.push('join');
    if (!p.tasks && (u.tasksDoneTotal || 0) >= REF_NEED.tasks) hit.push('tasks');
    if (!p.ads && (u.totalAdsWatched || 0) >= REF_NEED.ads) hit.push('ads');
    if (!hit.length) return;                                            // nothing new: zero DB calls
    await payStep(db, u, hit);
  } catch (e) { console.error('refCheck failed:', e); }
}
