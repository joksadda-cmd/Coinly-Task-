// FILE PATH: lib/humanCheck.js
// "Tap the matching emoji" human check. Used by api/human.js and by the claim/withdraw routes.
// A user is flagged (users.humanRequired = true) by lib/botGuard.js; until they pass, claims answer 'human_check_required'.
import crypto from 'crypto';

export const HUMAN = {
  SKIP_BOTGUARD_MS: 6 * 3600 * 1000,  // after passing, botGuard does not ask again for 6h
  MIN_SOLVE_MS: 400,                  // faster than this = a script
  MAX_AGE_MS: 10 * 60 * 1000,         // a challenge is valid for 10 minutes
  MAX_FAILS: 5,                       // wrong answers allowed per user (in memory) before a short cool-down
};

const EMOJIS = [
  ['🍎', 'apple'], ['🐶', 'dog'], ['🚗', 'car'], ['⭐', 'star'], ['🔥', 'fire'],
  ['🎈', 'balloon'], ['🐱', 'cat'], ['🍕', 'pizza'], ['🏠', 'house'],
];

const key = () => crypto.createHash('sha256').update('humancheck:' + (process.env.BOT_TOKEN || 'x')).digest();
const sign = (s) => crypto.createHmac('sha256', key()).update(s).digest('hex');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Should the caller answer 403 human_check_required for this user right now?
export function humanNeeded(user /*, kind */) {
  return !!(user && user.humanRequired);
}

export function makeChallenge(tgId) {
  const pool = [...EMOJIS].sort(() => Math.random() - 0.5).slice(0, 3);   // only 3 big, very different choices = easiest
  const [target, name] = pool[Math.floor(Math.random() * pool.length)];
  const t = Date.now();
  const nonce = crypto.randomBytes(6).toString('hex');
  const body = `${tgId}.${t}.${nonce}.${crypto.createHash('sha256').update(target).digest('hex').slice(0, 16)}`;
  return {
    token: `${body}.${sign(body)}`,
    question: 'Tap the same picture',   // shown with the big picture below: no reading needed
    target,                             // the picture to match (an emoji)
    options: pool.map(p => p[0]),
  };
}

// → 'ok' | 'wrong' | 'too_fast' | 'expired' | 'invalid'
export function checkAnswer(tgId, token, answer) {
  const parts = String(token || '').split('.');
  if (parts.length !== 5) return 'invalid';
  const body = parts.slice(0, 4).join('.');
  if (!eq(sign(body), parts[4])) return 'invalid';
  const [id, t, , h] = parts;
  if (id !== String(tgId)) return 'invalid';
  const age = Date.now() - Number(t);
  if (!(age >= 0) || age > HUMAN.MAX_AGE_MS) return 'expired';
  if (age < HUMAN.MIN_SOLVE_MS) return 'too_fast';
  const given = crypto.createHash('sha256').update(String(answer || '')).digest('hex').slice(0, 16);
  return eq(given, h) ? 'ok' : 'wrong';
}
