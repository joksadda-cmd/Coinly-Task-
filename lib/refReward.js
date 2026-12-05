// FILE PATH: lib/refReward.js
// COINLY TASK REFERRAL SYSTEM — every number is set by the ADMIN (Telegram bot → Admin Panel → ⚙️ Settings), no code edit needed.
//
//  A) STEP BONUS (paid to the person who invited, each step ONCE per friend):
//       join   friend joined the bot, the channel AND the community (verified by Telegram)
//       tasks  friend finished N tasks
//       dice   friend rolled the dice N times
//       ads    friend watched N ads (Earn tab)
//     Settings: refJoinReward, refTasksNeed/refTasksReward, refDiceNeed/refDiceReward, refAdsNeed/refAdsReward
//
//  B) GENERATION COMMISSION (same idea as Gram Edge Farm, but up to 3 levels):
//       when a withdrawal is APPROVED the people above the withdrawer get a % of it ON TOP (nothing is taken from the withdrawer).
//       Settings: gen1Pct (who invited him), gen2Pct (who invited that person), gen3Pct
//
// CPU / DB safety: refCheck() works only on the user document the caller ALREADY has (the result of its own update),
// so a normal event costs 0 extra DB calls. The DB is touched only when a step is newly reached:
// 1 write on the friend (flag) + 1 write on the referrer (TP). Once all steps are done, refProg.fin stops every check.
import { cyInc, cyMin } from './cycleStats.js';
import { getSettings } from './settings.js';

export const REF_STEPS = ['join', 'tasks', 'dice', 'ads'];

// What the app and the admin see: rewards, what the friend has to do, commission percents.
export const refConfig = (S) => ({
  rewards: { join: S.refJoinReward, tasks: S.refTasksReward, dice: S.refDiceReward, ads: S.refAdsReward },
  need: { tasks: S.refTasksNeed, dice: S.refDiceNeed, ads: S.refAdsNeed },
  gen: [S.gen1Pct, S.gen2Pct, S.gen3Pct],
});

async function payStep(db, u, hit, rewards) {
  const users = db.collection('users');
  const total = hit.reduce((s, m) => s + rewards[m], 0);
  const set = {};
  for (const m of hit) set[`refProg.${m}`] = true;
  const p = u.refProg || {};
  if (REF_STEPS.every((m) => p[m] || hit.includes(m))) set['refProg.fin'] = true;

  // flip the flags first (atomic, so a double event can never pay twice), then pay the referrer
  const flag = await users.findOneAndUpdate(
    { telegramId: u.telegramId, $and: hit.map((m) => ({ [`refProg.${m}`]: { $ne: true } })) },
    { $set: set, $inc: { refBonusGenerated: total } }
  );
  if (!(flag?.value || (flag && flag._id))) return;
  const inc = { tpBalance: total, totalRefEarnedTP: total, ...cyInc('refStep', total) };
  for (const m of hit) { inc[`refStats.${m}.n`] = 1; inc[`refStats.${m}.mm`] = rewards[m]; }
  await users.updateOne(
    { telegramId: u.referredBy, isBanned: { $ne: true }, accountLocked: { $ne: true } },
    { $inc: inc, $min: cyMin() }
  );
}

// u = the friend's user document AFTER the event (task / ad / dice / join check)
export async function refCheck(db, u) {
  try {
    const p = u?.refProg;
    if (!p || !u.referredBy || u.accountLocked || u.isBanned) return;   // fake / locked friends never pay the referrer
    if (p.fin) return;
    const { rewards, need } = refConfig(await getSettings(db));          // cached 10 s: no DB call in most cases
    const hit = [];
    if (!p.join && rewards.join > 0 && u.joinVerified) hit.push('join');
    if (!p.tasks && rewards.tasks > 0 && (u.tasksDoneTotal || 0) >= need.tasks) hit.push('tasks');
    if (!p.dice && rewards.dice > 0 && (u.diceRolls || 0) >= need.dice) hit.push('dice');
    if (!p.ads && rewards.ads > 0 && (u.totalAdsWatched || 0) >= need.ads) hit.push('ads');
    if (!hit.length) return;                                             // nothing new: zero DB calls
    await payStep(db, u, hit, rewards);
  } catch (e) { console.error('refCheck failed:', e); }
}

// 💸 Generation commission. Called ONCE when the admin approves a withdrawal (the approval itself is atomic, so this never runs twice).
// Walks up the invite chain: gen 1 = who invited the withdrawer, gen 2 = who invited him, gen 3 = and so on.
// Returns [{ to, gen, pct, bonus }] for everyone who was really paid.
export async function payCommissions(db, withdrawerId, tpAmount) {
  const S = await getSettings(db);
  const pcts = [S.gen1Pct, S.gen2Pct, S.gen3Pct];
  const users = db.collection('users');
  const paid = [];
  const seen = new Set([String(withdrawerId)]);
  let cur = String(withdrawerId);
  for (let g = 0; g < 3; g++) {
    const me = await users.findOne({ telegramId: cur }, { projection: { referredBy: 1 } });
    const to = me?.referredBy ? String(me.referredBy) : null;
    if (!to || seen.has(to)) break;                  // end of the chain (or a loop): stop
    seen.add(to); cur = to;
    const pct = Number(pcts[g]) || 0;
    const bonus = Math.floor(tpAmount * pct) / 100;  // pct is in percent, 2 decimals
    if (pct <= 0 || bonus <= 0) continue;
    const key = `g${g + 1}`;
    const r = await users.updateOne(
      { telegramId: to, isBanned: { $ne: true }, accountLocked: { $ne: true } },
      { $inc: { tpBalance: bonus, totalRefEarnedTP: bonus, totalRefWithdrawBonus: bonus, [`refStats.${key}.n`]: 1, [`refStats.${key}.mm`]: bonus, ...cyInc('refCommission', bonus) }, $min: cyMin() }
    );
    if (r.modifiedCount) paid.push({ to, gen: g + 1, pct, bonus });
  }
  return paid;
       }
