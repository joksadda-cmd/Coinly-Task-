// FILE PATH: lib/publicUser.js
// What the APP is allowed to see of a user. /api/user used to send the WHOLE database document
// (fraud flags, signupIp, click history, trapLog ...): internal data on the phone + wasted bandwidth.
// Now only the fields the app really draws are sent. Smaller answers = less Render bandwidth.
// If you add a new field to the app UI that reads userData.xxx, add it here too.
import { bdTodayKey } from './dateUtils.js';

// ad network keys used by api/ads.js, in the same order as the Earn tab (ad1 AdsGram Daily, ad2 AdsGram Special, ad3 Monetag, ad4 GigaPub)
export const AD_KEYS = ['ad1', 'ad2', 'ad3', 'ad4'];

export function publicUser(u) {
  if (!u) return u;
  const today = bdTodayKey();
  const watched = u.adTasks?.[today] || {};
  const ads = {};
  for (const k of AD_KEYS) ads[k] = watched[k] || 0;
  const st = u.refStats || {};
  return {
    telegramId: u.telegramId,
    username: u.username || '',
    firstName: u.firstName || '',
    tpBalance: u.tpBalance || 0,
    lootboxBalance: u.lootboxBalance || 0,
    lootboxClaimsToday: u.lootboxClaimDay === today ? (u.lootboxClaimCount || 0) : 0,
    referCode: u.referCode,
    totalReferred: u.totalReferred || 0,
    validReferrals: st.tasks?.n || 0,           // friends who finished step 2 (10 tasks)
    totalRefEarnedTP: u.totalRefEarnedTP || 0,
    refCommission: Math.round((u.totalRefWithdrawBonus || 0) * 100) / 100,   // TP earned from friends' approved withdrawals
    adsToday: ads,                              // { ad1, ad2, ad3, ad4 } watched today (Bangladesh day)
    adsTodayTotal: AD_KEYS.reduce((s, k) => s + ads[k], 0),
    dice: { rolls: u.diceRolls || 0, earned: u.diceEarned || 0, lastRollAt: u.lastDiceAt ? new Date(u.lastDiceAt).getTime() : 0 },
    joinVerified: !!u.joinVerified,
    // the app needs only the NUMBER of finished tasks, not the whole completedTasks list
    tasksDone: u.tasksDoneTotal ?? (u.completedTasks || []).length,
    withdrawalsApproved: u.withdrawalsApproved || 0,
    createdAt: u.createdAt,
  };
}
