// FILE PATH: api/tasks.js
//
//   GET  /api/tasks?cat=all|telegram_channel|telegram_group|telegram_bot|social&after=<cursor>   → one page of open tasks
//   GET  /api/tasks?type=refer                                                                   → invite link + referral numbers
//   POST /api/tasks {taskId, action:'start'}                                                     → GO button: signed start token (link tasks)
//   POST /api/tasks {taskId, action:'claim', startTime, signature}                               → VERIFY button: pays the reward
//
// Verification:  Channel / Group tasks with verifyType 'api' are proven by Telegram itself (getChatMember, the bot must be
// admin there). Bot / Social (link) tasks need the signed start token + a short wait, so a script cannot claim in 0 seconds.
import { cyInc, cyMin } from '../lib/cycleStats.js';
import { getDb } from '../lib/mongodb.js';
import { verifyTelegramInit } from '../lib/auth.js';
import { ObjectId } from 'mongodb';
import crypto from 'crypto';
import { isMember } from '../lib/tg.js';
import { refCheck, refConfig } from '../lib/refReward.js';
import { getSettings } from '../lib/settings.js';
import { trapHit, decoyFieldsIn } from '../lib/traps.js';

// Pagination (cursor style): the app asks for ONE small page at a time and gets a `nextCursor` back.
//  - never skip(): "give me 20 after this one" uses the index and costs the same on page 1 or page 500
//  - we fetch PAGE+1 rows only to learn if there is a next page, so no countDocuments() is needed
const PAGE = 20;
const ID_CURSOR = /^[a-f0-9]{24}$/;
const CATEGORIES = ['telegram_channel', 'telegram_group', 'telegram_bot', 'social'];
const TASK_MIN_WAIT_SECONDS = 7; // the app makes people wait 8s before VERIFY; the server enforces a little less to allow for lag
const signTask = (tgId, taskId, t) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update('taskstart:' + process.env.BOT_TOKEN).digest()).update(`${tgId}:${taskId}:${t}`).digest('hex');

const BOT_LINK = process.env.BOT_LINK || 'https://t.me/Coinlytix_bot/TaskEarn';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  const src = req.method === 'GET' ? (req.query || {}) : (req.body || {});
  const telegramId = src.telegramId;
  if (!telegramId) return res.status(400).json({ error: 'telegramId required' });
  const tgUser = verifyTelegramInit(src.initData);
  if (!tgUser || String(tgUser.id) !== String(telegramId)) return res.status(403).json({ error: 'Invalid Telegram session' });
  const tgId = String(telegramId);

  try {
    const db = await getDb();
    const users = db.collection('users');
    const tasksCol = db.collection('tasks');

    const user = await users.findOne({ telegramId: tgId });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account banned' });

    if (req.method === 'GET') {
      if (req.query.type === 'refer') {
        // Only counters stored on the user document: no list of friends, no extra query (cheap + private)
        const S = await getSettings(db);
        const st = user.refStats || {};
        const pick = (k) => ({ n: st[k]?.n || 0, tp: Math.round((st[k]?.mm || 0) * 100) / 100 });
        return res.status(200).json({
          success: true,
          referCode: user.referCode,
          referLink: `${BOT_LINK}?startapp=${user.referCode}`,
          totalReferred: user.totalReferred || 0,
          validReferrals: st.tasks?.n || 0,
          totalRefEarnedTP: user.totalRefEarnedTP || 0,
          ...(() => { const c = refConfig(S); return { rewards: c.rewards, need: c.need, gen: c.gen }; })(),
          commissionEarned: Math.round((user.totalRefWithdrawBonus || 0) * 100) / 100,
          steps: { join: pick('join'), tasks: pick('tasks'), dice: pick('dice'), ads: pick('ads') },
          genSteps: { g1: pick('g1'), g2: pick('g2'), g3: pick('g3') },
        });
      }

      // ── task list: one category at a time, newest first, one page at a time ──
      const cat = String(req.query.cat || 'all');
      const tq = { active: true };
      if (CATEGORIES.includes(cat)) tq.category = cat;
      // hide what this user already finished (tasks are one-time)
      const finished = user.completedTasks || [];
      if (finished.length) tq.id = { $nin: finished };
      const after = String(req.query.after || '');
      if (ID_CURSOR.test(after)) tq._id = { $lt: new ObjectId(after) };
      const rows = await tasksCol.find(tq).sort({ _id: -1 }).limit(PAGE + 1)
        .project({ id: 1, title: 1, reward: 1, link: 1, category: 1, verifyType: 1, logoUrl: 1, logoFileId: 1 }).toArray();
      const hasMore = rows.length > PAGE;
      const pageRows = hasMore ? rows.slice(0, PAGE) : rows;
      const tasks = pageRows.map((t) => ({
        id: t.id, title: t.title, reward: t.reward, link: t.link || '',
        category: CATEGORIES.includes(t.category) ? t.category : 'social',
        verifyType: t.verifyType || 'link',
        logo: t.logoUrl || null, hasLogo: !!t.logoFileId,
      }));
      return res.status(200).json({ success: true, tasks, nextCursor: hasMore ? String(pageRows[pageRows.length - 1]._id) : null });
    }

    if (req.method === 'POST') {
      const { taskId, action, startTime, signature } = req.body;
      if (!taskId) return res.status(400).json({ error: 'taskId required' });
      const decoys = decoyFieldsIn(req.body); // 🪤 the app never sends a reward / amount field with a task
      if (decoys.length) { await trapHit(db, tgId, 'tampered_request', `tasks: ${decoys.join(',')}`); return res.status(400).json({ error: 'Bad request' }); }

      const task = await tasksCol.findOne({ id: String(taskId), active: true });
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (user.accountLocked) return res.status(403).json({ error: 'account_locked' });
      if ((user.completedTasks || []).includes(task.id)) return res.status(400).json({ error: 'Task already completed.' });

      const isApi = task.verifyType === 'api';   // Channel/Group join: Telegram itself is the proof

      // step 1 (GO): link tasks get a signed start token, API tasks need none
      if (action === 'start') {
        if (isApi) return res.status(200).json({ success: true, api: true });
        const t = Date.now();
        return res.status(200).json({ success: true, startTime: t, signature: signTask(tgId, task.id, t) });
      }
      if (action !== 'claim') { await trapHit(db, tgId, 'bad_action', `tasks: ${String(action).slice(0, 40)}`); return res.status(400).json({ error: 'Bad request' }); }

      // step 2 (VERIFY): prove it
      let startNum = null;
      if (isApi) {
        if (!task.channelId) return res.status(500).json({ error: 'Task is not set up correctly.' });
        if (!(await isMember(tgId, task.channelId))) return res.status(400).json({ error: 'not_member' });
      } else {
        if (!startTime || !signature) return res.status(400).json({ error: 'missing_task_token' });
        startNum = Number(startTime);
        if (signTask(tgId, task.id, startNum) !== signature) return res.status(400).json({ error: 'invalid_task_token' });
        const elapsed = (Date.now() - startNum) / 1000;
        if (!(elapsed >= 0)) return res.status(400).json({ error: 'invalid_task_token' });
        if (elapsed < TASK_MIN_WAIT_SECONDS) return res.status(400).json({ error: 'claimed_too_fast' });
        if (elapsed > 600) return res.status(400).json({ error: 'task_token_expired' });
        if ((user.taskTok?.[task.id] || 0) >= startNum) return res.status(400).json({ error: 'task_token_already_used' });
      }

      // Reserve one of the task's limited slots first (tasks can be capped by how many completions were bought).
      const slotRes = task.maxCompletions
        ? await tasksCol.findOneAndUpdate(
            { id: task.id, active: true, $expr: { $lt: [{ $ifNull: ['$completedCount', 0] }, '$maxCompletions'] } },
            { $inc: { completedCount: 1 } }, { returnDocument: 'after' })
        : await tasksCol.findOneAndUpdate({ id: task.id, active: true }, { $inc: { completedCount: 1 } }, { returnDocument: 'after' });
      const slot = slotRes?.value !== undefined ? slotRes.value : slotRes;
      if (!slot) return res.status(400).json({ error: 'Task is full or no longer available.' });
      if (slot.maxCompletions && slot.completedCount >= slot.maxCompletions)
        await tasksCol.updateOne({ id: task.id }, { $set: { active: false, completedAt: new Date() } });

      // Atomic claim: only succeeds if this task is not already done and the start token was never used.
      const tokOk = startNum ? { [`taskTok.${task.id}`]: { $not: { $gte: startNum } } } : {};
      const tokSet = startNum ? { [`taskTok.${task.id}`]: startNum } : {};
      const result = await users.findOneAndUpdate(
        { telegramId: tgId, completedTasks: { $ne: task.id }, ...tokOk },
        { $inc: { tpBalance: task.reward, tasksDoneTotal: 1, ...cyInc('task', task.reward) }, $min: cyMin(), $set: tokSet, $push: { completedTasks: task.id } },
        { returnDocument: 'after' }
      );
      const updated = result?.value || result;
      if (!updated) {
        await tasksCol.updateOne({ id: task.id }, { $inc: { completedCount: -1 }, $set: { active: true }, $unset: { completedAt: '' } }); // give the slot back
        return res.status(400).json({ error: 'Task already completed.' });
      }

      await refCheck(db, updated); // referral step 2: friend finished 10 tasks
      return res.status(200).json({ success: true, reward: task.reward, balance: updated.tpBalance, tasksDone: updated.tasksDoneTotal || 0 });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('tasks.js error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
    }
