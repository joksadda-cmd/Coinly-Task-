// FILE PATH: api/withdraw.js
// Withdraw system of Coinly Task (Gram Edge Farm's safe withdraw engine, with Coinly's own rules).
//
//   GET  /api/withdraw?action=status    → balance + requirements, in ONE call
//   GET  /api/withdraw?action=history   → the user's withdrawals (cursor pages)
//   POST /api/withdraw                  → { method:'tonkeeper'|'binance', address, tpAmount }   create a withdrawal
//
// Rules (EDIT HERE):
//   • 20,000 TP = $1 = 0.5 TON.  Tonkeeper: min 1,000 TP (= 0.025 TON) · Binance UID: min 2,000 TP (= $0.10 USDT).  No fee.
//   • needs 10 finished tasks (lifetime) AND 10 ads watched today AND at most 1 withdrawal per Bangladesh day
//   • the user must still be a member of the official channel + community (checked live with Telegram)
//   • one wallet / Binance UID = one account (a second account using the same address is refused)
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

// ===== EDIT HERE =====
const TP_TO_TON = 0.000025;                 // 20,000 TP = 0.5 TON
const TP_TO_USD = 0.00005;                  // 20,000 TP = $1
const MIN_WITHDRAW = { tonkeeper: 1000, binance: 2000 };   // TP
const TASKS_REQUIRED = 10;                  // lifetime finished tasks
const ADS_REQUIRED_TODAY = 10;              // ads watched today (Bangladesh day), the 4 Earn-tab ads together
const MAX_PER_DAY = 1;                      // withdrawals per Bangladesh day (rejected ones do not count)
const MIN_ACCOUNT_AGE_HOURS = 0;            // first withdrawal only (0 = off)
const REQUIRE_JOIN = process.env.REQUIRE_JOIN !== '0';      // must still be in the channel + community
const JOIN_CHANNEL = process.env.JOIN_CHANNEL || '@team_zeroo';
const JOIN_GROUP = process.env.JOIN_GROUP || '@coinly_task_group';
const WITHDRAWALS_OPEN = process.env.WITHDRAWALS_OPEN !== '0';
// =====================

const ADMIN_ID = process.env.ADMIN_ID;
const TON_ADDR_RE = /^(UQ|EQ)[A-Za-z0-9_-]{46}$/;
const BINANCE_UID_RE = /^\d{5,15}$/;
const esc = (v) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const BD_MS = 6 * 3600 * 1000;
const bdDayStart = () => new Date(Math.floor((Date.now() + BD_MS) / 86400000) * 86400000 - BD_MS); // today 00:00 in Bangladesh, as a real instant
const adsToday = (u, today) => AD_KEYS.reduce((s, k) => s + (u.adTasks?.[today]?.[k] || 0), 0);
const tasksHave = (u) => (u.completedTasks || []).length;
const ageHoursLeft = (u) => {
  if (!MIN_ACCOUNT_AGE_HOURS || (u.withdrawalCount || 0) > 0) return 0;
  const created = u.createdAt ? new Date(u.createdAt).getTime() : 0;
  return Math.max(0, Math.ceil((created + MIN_ACCOUNT_AGE_HOURS * 3600000 - Date.now()) / 3600000));
};
const tonkeeperUrl = (addr, ton) => `https://app.tonkeeper.com/transfer/${encodeURIComponent(addr)}?amount=${Math.round(Number(ton) * 1e9)}`;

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
  const u = a.user, today = bdTodayKey();
  const th = tasksHave(u), ah = adsToday(u, today);
  const doneToday = await withdrewToday(db, String(u.telegramId));
  return res.status(200).json({
    ok: true,
    balance: u.tpBalance || 0,
    min: MIN_WITHDRAW,
    rates: { tpToTon: TP_TO_TON, tpToUsd: TP_TO_USD },
    withdrawalsOpen: WITHDRAWALS_OPEN,
    withdrawPending: !!u.withdrawPending,
    requirements: {
      tasksRequired: TASKS_REQUIRED, tasksHave: th, tasksMet: th >= TASKS_REQUIRED,
      adsRequired: ADS_REQUIRED_TODAY, adsHave: ah, adsMet: ah >= ADS_REQUIRED_TODAY,
      dailyMax: MAX_PER_DAY, doneToday, dailyMet: doneToday < MAX_PER_DAY,
      accountAgeHoursLeft: ageHoursLeft(u),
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
    .project({ tpAmount: 1, usdtAmount: 1, tonAmount: 1, method: 1, status: 1, createdAt: 1, serial: 1 })
    .toArray();
  const hasMore = rows.length > HIST_PAGE;
  const list = hasMore ? rows.slice(0, HIST_PAGE) : rows;
  return res.status(200).json({ ok: true, history: list, nextCursor: hasMore ? new Date(list[list.length - 1].createdAt).getTime() : null });
}

// ── POST create ──────────────────────────────────────────────
async function handleCreate(req, res, db) {
  if (!WITHDRAWALS_OPEN) return res.status(403).json({ ok: false, error: 'withdrawals_closed', message: 'Withdrawals are closed right now. Requests already sent will still be processed.' });
  const users = db.collection('users');
  const a = await authed(res, users, req.body || {});
  if (!a) return;
  const user = a.user, tgId = String(user.telegramId);
  const decoys = decoyFieldsIn(req.body); // 🪤 the app only sends method + address + tpAmount
  if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `withdraw: ${decoys.join(',')}`); return res.status(400).json({ ok: false, error: 'bad_request', message: 'Bad request.' }); }

  const method = String(req.body?.method || '');
  if (!MIN_WITHDRAW[method]) { await trapHit(db, tgId, 'bad_method', method.slice(0, 20)); return res.status(400).json({ ok: false, error: 'bad_request', message: 'Bad request.' }); }
  const amount = Math.floor(Number(req.body?.tpAmount));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: 'invalid_amount', message: 'Enter a valid amount.' });
  if (amount < MIN_WITHDRAW[method]) return res.status(400).json({ ok: false, error: 'below_minimum', message: `Minimum ${method === 'binance' ? 'Binance' : 'Tonkeeper'} withdrawal is ${MIN_WITHDRAW[method].toLocaleString()} TP.` });
  if (user.accountLocked) return res.status(403).json({ ok: false, error: 'account_locked', message: 'Your account is under review. Withdrawals are paused. Contact support.' });
  if (humanNeeded(user, 'withdraw')) return res.status(403).json({ ok: false, error: 'human_check_required', message: 'Please complete the quick human check.' }); // 🧑 bot fighter

  const address = String(req.body?.address || '').trim();
  if (method === 'tonkeeper' && !TON_ADDR_RE.test(address)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid TON wallet address. It must start with UQ or EQ.' });
  if (method === 'binance' && !BINANCE_UID_RE.test(address)) return res.status(400).json({ ok: false, error: 'invalid_address', message: 'Invalid Binance UID. Use numbers only.' });

  // one wallet / UID = one account
  const dupWd = await db.collection('withdrawals').findOne({ telegramId: { $ne: tgId }, address }, { projection: { telegramId: 1 } });
  const dupUser = dupWd ? null : await users.findOne({ telegramId: { $ne: tgId }, lockedWalletAddress: address }, { projection: { telegramId: 1 } });
  if (dupWd || dupUser) return res.status(403).json({ ok: false, error: 'wallet_in_use', message: 'This wallet / UID is already linked to another account. One address can be used by one account only.' });

  // requirements (the atomic gate below checks them again)
  const today = bdTodayKey();
  const th = tasksHave(user);
  if (th < TASKS_REQUIRED) return res.status(400).json({ ok: false, error: 'need_tasks', message: `Complete at least ${TASKS_REQUIRED} tasks to withdraw. You have done ${th}/${TASKS_REQUIRED}.` });
  const ah = adsToday(user, today);
  if (ah < ADS_REQUIRED_TODAY) return res.status(400).json({ ok: false, error: 'need_ads', message: `Watch ${ADS_REQUIRED_TODAY - ah} more ad(s) today to unlock withdrawal (${ah}/${ADS_REQUIRED_TODAY}).` });
  const left = ageHoursLeft(user);
  if (left > 0) return res.status(400).json({ ok: false, error: 'account_too_new', message: `Your account is too new. Wait ${left} more hour(s).` });
  if ((user.tpBalance || 0) < amount) return res.status(400).json({ ok: false, error: 'insufficient_balance', message: 'Not enough TP.' });
  if (await withdrewToday(db, tgId) >= MAX_PER_DAY) return res.status(400).json({ ok: false, error: 'daily_limit', message: 'You can only withdraw once per day. Come back tomorrow!' });

  // still in the official channel + community? (Telegram answers, the bot must be admin there)
  if (REQUIRE_JOIN) {
    const [c, g] = await Promise.all([isMember(tgId, JOIN_CHANNEL), isMember(tgId, JOIN_GROUP)]);
    if (!c || !g) return res.status(403).json({ ok: false, error: 'join_required', message: 'Join our official Channel and Community first, then try again.', channel: c, group: g });
  }

  const tonAmount = parseFloat((amount * TP_TO_TON).toFixed(6));
  const usdValue = parseFloat((amount * TP_TO_USD).toFixed(4));

  const undo = { $inc: { tpBalance: amount, withdrawalCount: -1 }, $set: { withdrawPending: false } };

  // ATOMIC GATE: balance, pending flag, task count and today's ads are all checked inside this single update,
  // so a double tap can never slip a second withdrawal through.
  const adsExpr = { $add: AD_KEYS.map((k) => ({ $ifNull: [`$adTasks.${today}.${k}`, 0] })) };
  const gate = await users.findOneAndUpdate(
    {
      telegramId: tgId,
      isBanned: { $ne: true },
      tpBalance: { $gte: amount },
      withdrawPending: { $ne: true },
      $expr: { $and: [
        { $gte: [{ $size: { $ifNull: ['$completedTasks', []] } }, TASKS_REQUIRED] },
        { $gte: [adsExpr, ADS_REQUIRED_TODAY] },
      ] },
    },
    { $inc: { tpBalance: -amount, withdrawalCount: 1 }, $set: { withdrawPending: true, lastWithdrawAt: new Date() } },
    { returnDocument: 'after' }
  );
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
    method,                                   // 'tonkeeper' (paid in TON) | 'binance' (paid in USDT to the Binance UID)
    address,                                  // TON wallet address or Binance UID
    tpAmount: amount,
    payCurrency: method === 'binance' ? 'USDT' : 'TON',
    tonAmount: method === 'tonkeeper' ? tonAmount : null,
    usdtAmount: usdValue,                     // dollar value of the request (what Binance pays; informational for Tonkeeper)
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
      const payLine = method === 'binance' ? `<b>${usdValue} USDT</b> → Binance UID` : `<b>${tonAmount} TON</b> (≈ $${usdValue})`;
      const sent = await tgSend(ADMIN_ID,
        `💸 <b>New Withdraw Request ${wdNo(doc)}</b>\n\n` +
        `👤 <code>${tgId}</code>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n` +
        `💰 ${amount.toLocaleString()} TP → ${payLine}\n` +
        `📤 Method: <b>${method}</b>\n` +
        `📍 <code>${esc(address)}</code>\n` +
        `🕒 Requested (BD time): <b>${fmtBDFull(doc.createdAt)}</b>\n` +
        renderWdInfo(wdi) +
        `📊 Earlier: ✅ ${prevApproved} approved · ❌ ${prevRejected} rejected\n` +
        `✅ Tasks done: <b>${th}</b> · 📺 Ads today: <b>${ah}</b> · Total ads: <b>${user.totalAdsWatched || 0}</b>\n` +
        `${user.multiAccountFlag ? '🚩 Multi-account flag: <b>YES</b>\n' : ''}` +
        (sharedWith.length ? `🚨 <b>This address was also used by ${sharedWith.length} other account(s):</b> ${sharedWith.map((x) => '<code>' + esc(x) + '</code>').join(', ')}\n` : '') +
        `\n${renderCycleShort(cyRep)}\n\n` +
        `🆔 <code>${inserted.insertedId}</code>`,
        { reply_markup: { inline_keyboard: [
          [{ text: '✅ Approve', callback_data: `wd_approve_${inserted.insertedId}` }, { text: '❌ Reject', callback_data: `wd_reject_${inserted.insertedId}` }],
          ...(method === 'tonkeeper' ? [[{ text: '💎 Pay in Tonkeeper', url: tonkeeperUrl(address, tonAmount) }]] : []),
          [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${inserted.insertedId}` }, { text: '👤 View User', callback_data: `lookup_${tgId}` }],
          [{ text: '🚨 Scam: Reject + Zero + Ban', callback_data: `scam_${tgId}` }],
        ] } });
      if (sent?.ok && sent.result?.message_id) {
        await db.collection('withdrawals').updateOne({ _id: inserted.insertedId }, { $set: { adminMsgChatId: ADMIN_ID, adminMsgId: sent.result.message_id } });
      }
    } catch (e) { console.error('admin withdraw notification failed:', e); /* the request is saved even if this notification fails */ }
  }
  await checkWithdrawBurst(db); // 🌊 5 requests back-to-back (each within 2 min) = burst alert + 🚩 flag

  return res.status(200).json({ ok: true, balance: updated.tpBalance, status: 'pending', method, tonAmount: doc.tonAmount, usdtAmount: usdValue });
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
  if (req.method === 'POST') return handleCreate(req, res, db);
  return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }
