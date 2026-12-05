// FILE PATH: api/withdraw.js
// Withdraw system of Coinly Task — same as Gram Edge Farm's: USDT only, paid to a TonKeeper wallet only.
//
//   GET  /api/withdraw?action=status    → balance + requirements + wallet state, in ONE call
//   GET  /api/withdraw?action=history   → the user's withdrawals (cursor pages)
//   POST /api/withdraw                  → { address, tpAmount }                      create a withdrawal
//   POST /api/withdraw                  → { action:'walletChangeRequest' | 'walletChangeApply', address }
//
// Rules — the numbers are set by the ADMIN in the Telegram bot: Admin Panel → ⚙️ Settings (see lib/settings.js):
//   • coin rate (TP per $1) · min / max withdraw · withdraw fee % (taken from the payout)
//   • requirements: finished tasks, ads watched today, referrals, account age, withdrawals per day
//   • the user must still be a member of the official channel + group (checked live with Telegram) — can be switched off
//   • the FIRST wallet a user withdraws to becomes his locked wallet; later withdrawals always use it
//   • one wallet = one account (a second account using the same address is refused)
//   • a wallet change needs the admin's OK (max a few requests per user, set in Settings)
//   • balance, pending flag, task count and today's ads are all checked INSIDE one atomic update: a double tap cannot slip through
import { wdNo, nextWithdrawSerial } from '../lib/wdSerial.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { tgSend, isMember } from '../lib/tg.js';
import { buildCycleReport, renderCycleShort } from '../lib/cycleStats.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';
import { humanNeeded } from '../lib/humanCheck.js';
import { loadWdInfo, renderWdInfo, fmtBDFull } from '../lib/wdInfo.js';
import { checkWithdrawBurst } from '../lib/wdBurst.js';
import { bdTodayKey } from '../lib/dateUtils.js';
import { AD_KEYS } from '../lib/publicUser.js';
import { getSettings } from '../lib/settings.js';
import { refConfig } from '../lib/refReward.js';

// 🔒 HIDDEN REFERRAL RULE (same as Gram Edge Farm; never shown in the app in advance, the user only sees it when a withdrawal is refused).
// Every REF_STEP_USD of TOTAL withdrawn (pending + approved, rejected ones do not count) is one "step".
// Step 1 (first $0.30) needs 0 referrals, step 2 ($0.30-$0.60) needs 2 referrals in total, step 3 ($0.60-$0.90) needs 5 in total ...
// after the list ends every extra step needs +REF_EXTRA_PER_STEP more.  REF_STEP_USD = 0 switches the rule off.
const REF_STEP_USD = 0.30;
const REF_NEEDED = [0, 2, 5];
const REF_EXTRA_PER_STEP = 3;

// Channel + group the user must still be in (the bot must be admin in both). Change here or set JOIN_CHANNEL / JOIN_GROUP on Render.
const JOIN_CHANNEL = process.env.JOIN_CHANNEL || '@team_zeroo';
const JOIN_GROUP = process.env.JOIN_GROUP || '@coinly_task_group';

const ADMIN_ID = process.env.ADMIN_ID;
// One-tap manual payment: opens Tonkeeper with the address, the USDT jetton and the amount already filled in (USDT has 6 decimals)
const USDT_MASTER = process.env.TON_USDT_MASTER || 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const tonkeeperPayUrl = (addr, usd) => `https://app.tonkeeper.com/transfer/${encodeURIComponent(addr)}?jetton=${USDT_MASTER}&amount=${Math.round(Number(usd) * 1e6)}`;
const TON_ADDR_RE = /^(UQ|EQ)[A-Za-z0-9_-]{46}$/;
const esc = (v) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const BD_MS = 6 * 3600 * 1000;
const bdDayStart = () => new Date(Math.floor((Date.now() + BD_MS) / 86400000) * 86400000 - BD_MS); // today 00:00 in Bangladesh, as a real instant
const adsToday = (u, today) => AD_KEYS.reduce((s, k) => s + (u.adTasks?.[today]?.[k] || 0), 0);
const tasksHave = (u) => (u.completedTasks || []).length;
const ageHoursLeft = (u, S) => {
  if (!S.accountAgeHours || (u.withdrawalCount || 0) > 0) return 0;
  const created = u.createdAt ? new Date(u.createdAt).getTime() : 0;
  return Math.max(0, Math.ceil((created + S.accountAgeHours * 3600000 - Date.now()) / 3600000));
};
const refsHave = async (db, u) => Math.max(u.totalReferred || 0, await db.collection('users').countDocuments({ referredBy: String(u.telegramId) }));

async function authed(res, users, src) {
  const telegramId = src.telegramId;
  if (!telegramId) { res.status(400).json({ ok: false, error: 'telegramId required' }); return null; }
  const tg = verifyTelegramInit(src.initData || '');
  if (!tg || String(tg.id) !== String(telegramId)) { res.status(403).json({ ok: false, error: 'Invalid Telegram session' }); return null; }
  const user = await users.findOne({ telegramId: String(telegramId) });
  if (!user) { res.status(404).json({ ok: false, error: 'User not found' }); return null; }
  if (user.isBanned) { res.status(403).json({ ok: false, error: 'Account banned' }); return null; }
  return { user, tg };
}

async function withdrewToday(db, tgId) {
  return db.collection('withdrawals').countDocuments({ telegramId: tgId, status: { $ne: 'rejected' }, createdAt: { $gte: bdDayStart() } });
}

// ── GET status ───────────────────────────────────────────────
async function handleStatus(req, res, db) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const a = await authed(res, db.collection('users'), req.query);
  if (!a) return;
  const S = await getSettings(db);
  const u = a.user, today = bdTodayKey();
  const th = tasksHave(u), ah = adsToday(u, today);
  const rh = S.refsRequired > 0 ? await refsHave(db, u) : 0;
  const doneToday = await withdrewToday(db, String(u.telegramId));
  // Last withdrawal (rejected ones do not count) + how many friends joined through this user since then (shown in the app, like Gram Edge Farm)
  let lastWithdraw = null, referralsSince = u.totalReferred || 0;
  try {
    const last = await db.collection('withdrawals')
      .find({ telegramId: String(u.telegramId), status: { $ne: 'rejected' } })
      .sort({ createdAt: -1 }).limit(1).project({ createdAt: 1, tpAmount: 1, status: 1 }).toArray();
    if (last[0]) {
      lastWithdraw = { at: new Date(last[0].createdAt).getTime(), tpAmount: last[0].tpAmount || 0, status: last[0].status };
      referralsSince = await db.collection('users').countDocuments({ referredBy: String(u.telegramId), createdAt: { $gt: new Date(last[0].createdAt) } });
    }
  } catch { /* never break the withdraw screen for this extra info */ }
  return res.status(200).json({
    ok: true,
    lastWithdraw, referralsSince, referralsTotal: u.totalReferred || 0,
    balance: u.tpBalance || 0,
    min: S.minWithdraw,
    max: S.maxWithdraw,                      // 0 = no maximum
    feePercent: S.feePercent,
    rates: { tpPerUsd: S.tpPerUsd, tpToUsd: 1 / S.tpPerUsd },
    withdrawalsOpen: S.withdrawalsOpen,
    ref: refConfig(S),                       // referral rewards + generation commission (set by the admin) — the app shows them live
    withdrawPending: !!u.withdrawPending,
    lockedWallet: u.lockedWalletAddress ? { method: 'tonkeeper', address: u.lockedWalletAddress } : null,
    walletChange: { status: u.walletChangeStatus || null, requestsLeft: Math.max(0, S.walletChangeMax - (u.walletChangeRequests || 0)) },
    requirements: {
      tasksRequired: S.tasksRequired, tasksHave: th, tasksMet: th >= S.tasksRequired,
      adsRequired: S.adsRequired, adsHave: ah, adsMet: ah >= S.adsRequired,
      refsRequired: S.refsRequired, refsHave: rh, refsMet: rh >= S.refsRequired,
      dailyMax: S.maxPerDay, doneToday, dailyMet: doneToday < S.maxPerDay,
      accountAgeHoursLeft: ageHoursLeft(u, S),
      mustStayJoined: !!S.requireJoin,
    },
  });
}

// ── GET history ──────────────────────────────────────────────
async function handleHistory(req, res, db) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const a = await authed(res, db.collection('users'), req.query);
  if (!a) return;
  const HIST_PAGE = 15;
  const q = { telegramId: String(a.user.telegramId) };
  const before = Number(req.query?.before);
  if (Number.isFinite(before) && before > 0) q.createdAt = { $lt: new Date(before) };
  const rows = await db.collection('withdrawals')
    .find(q).sort({ createdAt: -1 }).limit(HIST_PAGE + 1)
    .project({ tpAmount: 1, usdtAmount: 1, feePercent: 1, method: 1, status: 1, createdAt: 1, serial: 1 })
    .toArray();
  const hasMore = rows.length > HIST_PAGE;
  const list = hasMore ? rows.slice(0, HIST_PAGE) : rows;
  return res.status(200).json({ ok: true, history: list, nextCursor: hasMore ? new Date(list[list.length - 1].createdAt).getTime() : null });
}

// ── POST create ──────────────────────────────────────────────
async function handleCreate(req, res, db) {
  const S = await getSettings(db);
  if (!S.withdrawalsOpen) return res.status(403).json({ ok: false, error: 'withdrawals_closed', message: 'Withdrawals are closed right now. Requests already sent will still be processed.' });
  const users = db.collection('users');
  const a = await authed(res, users, req.body || {});
  if (!a) return;
  const user = a.user, tgId = String(user.telegramId);
  const decoys = decoyFieldsIn(req.body); // 🪤 the app only sends address + tpAmount
  if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `withdraw: ${decoys.join(',')}`); return res.status(400).json({ ok: false, error: 'bad_request', message: 'Bad request.' }); }

  const amount = Math.floor(Number(req.body?.tpAmount));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: 'invalid_amount', message: 'Enter a valid amount.' });
  if (amount < S.minWithdraw) return res.status(400).json({ ok: false, error: 'below_minimum', message: `Minimum withdrawal is ${S.minWithdraw.toLocaleString()} TP.` });
  if (S.maxWithdraw > 0 && amount > S.maxWithdraw) return res.status(400).json({ ok: false, error: 'above_maximum', message: `Maximum withdrawal is ${S.maxWithdraw.toLocaleString()} TP per request.` });
  if (user.accountLocked) return res.status(403).json({ ok: false, error: 'account_locked', message: 'Your account is under review. Withdrawals are paused. Contact support.' });
  if (humanNeeded(user, 'withdraw')) return res.status(403).json({ ok: false, error: 'human_check_required', message: 'Please complete the quick human check.' }); // 🧑 bot fighter

  // wallet: the first one becomes the locked wallet; later requests always use the locked wallet
  const hasLocked = !!user.lockedWalletAddress;
  let address;
  if (hasLocked) address = user.lockedWalletAddress;
  else {
    address = String(req.body?.address || '').trim();
    if (!TON_ADDR_RE.test(address)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid TonKeeper address. It must start with UQ or EQ.' });
  }

  // one wallet = one account
  const dupUser = await users.findOne({ telegramId: { $ne: tgId }, lockedWalletAddress: address }, { projection: { telegramId: 1 } });
  const dupWd = dupUser ? null : await db.collection('withdrawals').findOne({ telegramId: { $ne: tgId }, address }, { projection: { telegramId: 1 } });
  if (dupUser || dupWd) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account. One wallet can be used by one account only.' });

  // 🔒 hidden referral rule (see top of file). Only checked here, so the app never shows it in advance.
  if (REF_STEP_USD > 0) {
    const stepTp = REF_STEP_USD * S.tpPerUsd;
    const agg = await db.collection('withdrawals').aggregate([
      { $match: { telegramId: tgId, status: { $ne: 'rejected' } } },
      { $group: { _id: null, t: { $sum: '$tpAmount' } } },
    ]).toArray();
    const withdrawn = agg[0]?.t || 0;
    const step = Math.max(0, Math.ceil((withdrawn + amount) / stepTp) - 1);   // 0 = the first step
    const need = step < REF_NEEDED.length ? REF_NEEDED[step] : REF_NEEDED[REF_NEEDED.length - 1] + REF_EXTRA_PER_STEP * (step - REF_NEEDED.length + 1);
    const refs = need > 0 ? await refsHave(db, user) : 0;
    if (refs < need) {
      const more = need - refs;
      return res.status(400).json({ ok: false, error: 'need_referrals', message: `Invite ${more} more friend${more > 1 ? 's' : ''} with your referral link to withdraw this amount. Total needed: ${need}, you have ${refs}.` });
    }
  }

  // requirements (the atomic gate below checks them again)
  const today = bdTodayKey();
  const th = tasksHave(user);
  if (th < S.tasksRequired) return res.status(400).json({ ok: false, error: 'need_tasks', message: `Complete at least ${S.tasksRequired} tasks to withdraw. You have done ${th}/${S.tasksRequired}.` });
  const ah = adsToday(user, today);
  if (ah < S.adsRequired) return res.status(400).json({ ok: false, error: 'need_ads', message: `Watch ${S.adsRequired - ah} more ad(s) today to unlock withdrawal (${ah}/${S.adsRequired}).` });
  if (S.refsRequired > 0) {
    const rh = await refsHave(db, user);
    if (rh < S.refsRequired) return res.status(400).json({ ok: false, error: 'need_refs', message: `Invite at least ${S.refsRequired} friend(s) to withdraw. You have invited ${rh}/${S.refsRequired}.` });
  }
  const left = ageHoursLeft(user, S);
  if (left > 0) return res.status(400).json({ ok: false, error: 'account_too_new', message: `Your account is too new. Wait ${left} more hour(s).` });
  if ((user.tpBalance || 0) < amount) return res.status(400).json({ ok: false, error: 'insufficient_balance', message: 'Not enough TP.' });
  if (await withdrewToday(db, tgId) >= S.maxPerDay) return res.status(400).json({ ok: false, error: 'daily_limit', message: S.maxPerDay === 1 ? 'You can only withdraw once per day. Come back tomorrow!' : `You can only withdraw ${S.maxPerDay} times per day. Come back tomorrow!` });

  // still in the official channel + group? (Telegram answers, the bot must be admin there)
  if (S.requireJoin) {
    const [c, g] = await Promise.all([isMember(tgId, JOIN_CHANNEL), isMember(tgId, JOIN_GROUP)]);
    if (!c || !g) return res.status(403).json({ ok: false, error: 'join_required', message: 'Join our official Channel and Group first, then try again.', channel: c, group: g });
  }

  // USDT only. The fee is taken from the payout: the user is charged the full TP, the bot pays (100 - fee)% in USDT.
  const grossUsdt = amount / S.tpPerUsd;
  const usdtAmount = parseFloat((grossUsdt * (1 - S.feePercent / 100)).toFixed(4));
  if (!(usdtAmount > 0)) return res.status(400).json({ ok: false, error: 'amount_too_small', message: 'This amount is too small to pay out.' });

  const undo = { $inc: { tpBalance: amount, withdrawalCount: -1 }, $set: { withdrawPending: false } };
  if (!hasLocked) undo.$unset = { lockedWalletAddress: '' };
  const set = { withdrawPending: true, lastWithdrawAt: new Date() };
  if (!hasLocked) set.lockedWalletAddress = address;

  // ATOMIC GATE: balance, pending flag, task count and today's ads are all checked inside this single update,
  // so a double tap can never slip a second withdrawal through.
  const adsExpr = { $add: AD_KEYS.map((k) => ({ $ifNull: [`$adTasks.${today}.${k}`, 0] })) };
  let gate;
  try {
    gate = await users.findOneAndUpdate(
      {
        telegramId: tgId,
        isBanned: { $ne: true },
        tpBalance: { $gte: amount },
        withdrawPending: { $ne: true },
        $expr: { $and: [
          { $gte: [{ $size: { $ifNull: ['$completedTasks', []] } }, S.tasksRequired] },
          { $gte: [adsExpr, S.adsRequired] },
        ] },
      },
      { $inc: { tpBalance: -amount, withdrawalCount: 1 }, $set: set },
      { returnDocument: 'after' }
    );
  } catch (e) {
    if (e?.code === 11000) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account. One wallet can be used by one account only.' }); // DB-level one-wallet-one-account
    throw e;
  }
  const updated = gate?.value || gate;
  if (!updated || !updated._id) {
    const again = await users.findOne({ telegramId: tgId }, { projection: { withdrawPending: 1 } });
    if (again?.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'You already have a withdrawal being processed. Wait until it is approved or rejected.' });
    return res.status(409).json({ ok: false, error: 'gate_failed', message: 'Could not process the withdrawal. Your balance, tasks or ads changed. Refresh and try again.' });
  }

  const doc = {
    telegramId: tgId,
    username: user.username || '',
    firstName: user.firstName || '',
    method: 'tonkeeper',
    address,                                  // the user's TonKeeper wallet
    tpAmount: amount,
    payCurrency: 'USDT',
    grossUsdt: parseFloat(grossUsdt.toFixed(4)),
    feePercent: S.feePercent,                 // fee the admin had set when the request was made
    usdtAmount,                               // NET amount the bot pays out, in USDT
    status: 'pending',
    createdAt: new Date(),
  };
  try { doc.serial = await nextWithdrawSerial(db); } catch { /* the number is cosmetic: never block a withdrawal for it */ }
  let inserted;
  try {
    inserted = await db.collection('withdrawals').insertOne(doc);
  } catch (e) {
    console.error('withdraw insert failed, rolling back:', e.message);
    await users.updateOne({ telegramId: tgId }, undo).catch(() => {});
    return res.status(500).json({ ok: false, error: 'withdraw_save_failed', message: 'Could not save your request. You were not charged. Try again.' });
  }

  if (ADMIN_ID) {
    try {
      const prevApproved = await db.collection('withdrawals').countDocuments({ telegramId: tgId, status: 'approved' });
      const prevRejected = await db.collection('withdrawals').countDocuments({ telegramId: tgId, status: 'rejected' });
      const cyRep = await buildCycleReport(db, user).catch(() => null); // 📊 what they earned since the last approved withdraw
      const wdi = (await loadWdInfo(db, [tgId])).get(tgId);
      const sharedWith = (await db.collection('withdrawals').distinct('telegramId', { address, telegramId: { $ne: tgId } })).slice(0, 5);
      const sent = await tgSend(ADMIN_ID,
        `💸 <b>New Withdraw Request ${wdNo(doc)}</b>\n\n` +
        `👤 <code>${tgId}</code>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n` +
        `💰 ${amount.toLocaleString()} TP → <b>${usdtAmount} USDT</b>${S.feePercent ? ` (after ${S.feePercent}% fee)` : ''}\n` +
        `📤 Method: <b>tonkeeper</b> (USDT)\n` +
        `📍 <code>${esc(address)}</code>\n` +
        `🕒 Requested (BD time): <b>${fmtBDFull(doc.createdAt)}</b>\n` +
        renderWdInfo(wdi) +
        `📊 Earlier: ✅ ${prevApproved} approved · ❌ ${prevRejected} rejected\n` +
        `✅ Tasks done: <b>${th}</b> · 📺 Ads today: <b>${ah}</b> · Total ads: <b>${user.totalAdsWatched || 0}</b>\n` +
        `${user.multiAccountFlag ? '🚩 Multi-account flag: <b>YES</b>\n' : ''}` +
        (sharedWith.length ? `🚨 <b>This wallet was also used by ${sharedWith.length} other account(s):</b> ${sharedWith.map((x) => '<code>' + esc(x) + '</code>').join(', ')}\n` : '') +
        `\n${renderCycleShort(cyRep)}\n\n` +
        `🆔 <code>${inserted.insertedId}</code>`,
        { reply_markup: { inline_keyboard: [
          [{ text: '✅ Approve', callback_data: `wd_approve_${inserted.insertedId}` }, { text: '❌ Reject', callback_data: `wd_reject_${inserted.insertedId}` }],
          [{ text: '💎 Pay in Tonkeeper', url: tonkeeperPayUrl(address, usdtAmount) }],
          [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${inserted.insertedId}` }, { text: '👤 View User', callback_data: `lookup_${tgId}` }],
          [{ text: '🚨 Scam: Reject + Zero + Ban', callback_data: `scam_${tgId}` }],
        ] } });
      if (sent?.ok && sent.result?.message_id) {
        await db.collection('withdrawals').updateOne({ _id: inserted.insertedId }, { $set: { adminMsgChatId: ADMIN_ID, adminMsgId: sent.result.message_id } });
      }
    } catch (e) { console.error('admin withdraw notification failed:', e); /* the request is saved even if this notification fails */ }
  }
  await checkWithdrawBurst(db); // 🌊 5 requests back-to-back (each within 2 min) = burst alert + 🚩 flag

  return res.status(200).json({ ok: true, balance: updated.tpBalance, status: 'pending', usdtAmount, feePercent: S.feePercent });
}

// ── POST walletChangeRequest / walletChangeApply ─────────────
async function handleWalletChange(req, res, db, action) {
  const S = await getSettings(db);
  const users = db.collection('users');
  const a = await authed(res, users, req.body || {});
  if (!a) return;
  const user = a.user, tgId = String(user.telegramId);
  if (!user.lockedWalletAddress) return res.status(400).json({ ok: false, error: 'no_wallet', message: 'You have no saved wallet yet. It is saved with your first withdrawal.' });

  if (action === 'walletChangeRequest') {
    if (user.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'Wait until your pending withdrawal is finished.' });
    const g = await users.findOneAndUpdate(
      {
        telegramId: tgId, isBanned: { $ne: true }, withdrawPending: { $ne: true },
        walletChangeStatus: { $nin: ['pending', 'approved'] },
        $or: [{ walletChangeRequests: { $exists: false } }, { walletChangeRequests: { $lt: S.walletChangeMax } }],
      },
      { $inc: { walletChangeRequests: 1 }, $set: { walletChangeStatus: 'pending', walletChangeRequestedAt: new Date() } },
      { returnDocument: 'after' }
    );
    const gu = g?.value || g;
    if (!gu || !gu._id) {
      if (user.walletChangeStatus === 'pending') return res.status(409).json({ ok: false, error: 'wallet_change_pending', message: 'Your request is already waiting for the admin.' });
      if (user.walletChangeStatus === 'approved') return res.status(409).json({ ok: false, error: 'wallet_change_approved', message: 'Already approved. Enter your new wallet.' });
      return res.status(400).json({ ok: false, error: 'wallet_change_limit', message: 'No wallet-change requests left.' });
    }
    if (ADMIN_ID) {
      tgSend(ADMIN_ID,
        `🔄 <b>Wallet Change Request</b>\n\n👤 <code>${tgId}</code>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n📍 Current: <code>${esc(user.lockedWalletAddress)}</code>\n🔢 Request <b>${gu.walletChangeRequests}/${S.walletChangeMax}</b>`,
        { reply_markup: { inline_keyboard: [[{ text: '✅ Accept', callback_data: `wc_ok_${tgId}` }, { text: '❌ Deny', callback_data: `wc_no_${tgId}` }]] } }
      ).catch(() => {});
    }
    return res.status(200).json({ ok: true, status: 'pending' });
  }

  // walletChangeApply
  if (user.walletChangeStatus !== 'approved') return res.status(403).json({ ok: false, error: 'wallet_change_not_approved', message: 'The admin has not approved a wallet change for you.' });
  if (user.withdrawPending) return res.status(409).json({ ok: false, error: 'withdraw_already_pending', message: 'Wait until your pending withdrawal is finished.' });
  const address = String(req.body?.address || '').trim();
  if (!TON_ADDR_RE.test(address)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid TonKeeper address. It must start with UQ or EQ.' });
  const dup = await users.findOne({ telegramId: { $ne: tgId }, lockedWalletAddress: address }, { projection: { _id: 1 } });
  if (dup) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account.' });
  let done;
  try {
    done = await users.findOneAndUpdate(
      { telegramId: tgId, walletChangeStatus: 'approved', withdrawPending: { $ne: true } },
      { $set: { lockedWalletAddress: address, walletChangedAt: new Date() }, $unset: { walletChangeStatus: '' } },
      { returnDocument: 'after' }
    );
  } catch (e) {
    if (e?.code === 11000) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account.' });
    throw e;
  }
  if (!(done?.value || done)) return res.status(409).json({ ok: false, error: 'gate_failed', message: 'Could not change the wallet. Refresh and try again.' });
  if (ADMIN_ID) tgSend(ADMIN_ID, `✅ <b>Wallet changed</b>\n\n👤 <code>${tgId}</code>\n📍 <code>${esc(address)}</code>`).catch(() => {});
  return res.status(200).json({ ok: true, address });
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const db = await getDb();
  if (req.method === 'GET') {
    const action = req.query?.action;
    if (action === 'status') return handleStatus(req, res, db);
    if (action === 'history') return handleHistory(req, res, db);
    return res.status(400).json({ ok: false, error: 'unknown_action' });
  }
  if (req.method === 'POST') {
    const act = req.body?.action;
    if (act === 'walletChangeRequest' || act === 'walletChangeApply') return handleWalletChange(req, res, db, act);
    return handleCreate(req, res, db);
  }
  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
}
