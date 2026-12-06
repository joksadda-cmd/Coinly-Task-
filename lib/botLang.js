// FILE PATH: lib/botLang.js
// Languages for the messages the BOT sends to ordinary users (welcome message + the 12-hour reminder).
// The admin panel stays English. The app screens are translated by i18n.js in the browser.
// The user's language is saved in users.lang when they pick it in the app; for a brand-new user we use Telegram's language.
export const BOT_LANGS = ['en', 'bn', 'hi', 'ar', 'ru', 'es', 'zh'];

export const pickLang = (code) => {
  const c = String(code || '').toLowerCase().slice(0, 2);
  return BOT_LANGS.includes(c) ? c : 'en';
};

// {first} {rate} {ref} {comm} are filled in by welcomeText()
const WELCOME = {
  en: { hi: 'Welcome, {first}!', sub: 'Earn TP. Withdraw real money.',
    l: ['✅ Finish simple tasks and earn TP', '🎬 Watch ads and get TP instantly', '🎲 Roll the Lucky Dice every 2 hours', '💸 Withdraw USDT to your Tonkeeper wallet ({rate} TP = $1)', '👥 Invite friends: earn up to <b>{ref} TP</b> per friend{comm}'],
    comm: ' + <b>{pct}%</b> of their withdrawals', cta: 'Tap below and start earning!', open: '🚀 Open Coinly Task', proof: '💸 Payment Proofs', share: '👥 Share & Earn', shareText: '⚡ Join Coinly Task! Finish tasks, watch ads, roll the dice and withdraw real money!' },
  bn: { hi: 'স্বাগতম, {first}!', sub: 'TP ইনকাম করো। আসল টাকা উইথড্র করো।',
    l: ['✅ সহজ টাস্ক শেষ করে TP ইনকাম করো', '🎬 অ্যাড দেখো, সাথে সাথে TP পাও', '🎲 প্রতি ২ ঘণ্টায় লাকি ডাইস রোল করো', '💸 তোমার Tonkeeper ওয়ালেটে USDT উইথড্র করো ({rate} TP = $1)', '👥 বন্ধুদের ইনভাইট করো: প্রতি বন্ধুতে <b>{ref} TP</b> পর্যন্ত ইনকাম{comm}'],
    comm: ' + তাদের উইথড্রর <b>{pct}%</b>', cta: 'নিচে চাপ দিয়ে ইনকাম শুরু করো!', open: '🚀 Coinly Task খোলো', proof: '💸 পেমেন্ট প্রুফ', share: '👥 শেয়ার করে ইনকাম', shareText: '⚡ Coinly Task এ জয়েন করো! টাস্ক করো, অ্যাড দেখো, ডাইস রোল করো আর আসল টাকা উইথড্র করো!' },
  hi: { hi: 'स्वागत है, {first}!', sub: 'TP कमाओ। असली पैसे निकालो।',
    l: ['✅ आसान टास्क पूरे करो और TP कमाओ', '🎬 विज्ञापन देखो और तुरंत TP पाओ', '🎲 हर 2 घंटे में लकी डाइस रोल करो', '💸 अपने Tonkeeper वॉलेट में USDT निकालो ({rate} TP = $1)', '👥 दोस्तों को बुलाओ: हर दोस्त पर <b>{ref} TP</b> तक कमाओ{comm}'],
    comm: ' + उनकी निकासी का <b>{pct}%</b>', cta: 'नीचे दबाओ और कमाई शुरू करो!', open: '🚀 Coinly Task खोलो', proof: '💸 पेमेंट प्रूफ', share: '👥 शेयर करो और कमाओ', shareText: '⚡ Coinly Task से जुड़ो! टास्क करो, विज्ञापन देखो, डाइस रोल करो और असली पैसे निकालो!' },
  ar: { hi: 'أهلًا بك، {first}!', sub: 'اربح TP. اسحب أموالًا حقيقية.',
    l: ['✅ أنهِ مهام بسيطة واربح TP', '🎬 شاهد الإعلانات واحصل على TP فورًا', '🎲 ارمِ النرد المحظوظ كل ساعتين', '💸 اسحب USDT إلى محفظة Tonkeeper ({rate} TP = $1)', '👥 ادعُ أصدقاءك: اربح حتى <b>{ref} TP</b> لكل صديق{comm}'],
    comm: ' + <b>{pct}%</b> من سحوباتهم', cta: 'اضغط أدناه وابدأ الربح!', open: '🚀 افتح Coinly Task', proof: '💸 إثباتات الدفع', share: '👥 شارك واربح', shareText: '⚡ انضم إلى Coinly Task! أنجز المهام وشاهد الإعلانات وارمِ النرد واسحب أموالًا حقيقية!' },
  ru: { hi: 'Добро пожаловать, {first}!', sub: 'Зарабатывайте TP. Выводите реальные деньги.',
    l: ['✅ Выполняйте простые задания и получайте TP', '🎬 Смотрите рекламу и мгновенно получайте TP', '🎲 Бросайте Счастливые кости каждые 2 часа', '💸 Выводите USDT на кошелёк Tonkeeper ({rate} TP = $1)', '👥 Приглашайте друзей: до <b>{ref} TP</b> за каждого{comm}'],
    comm: ' + <b>{pct}%</b> от их выводов', cta: 'Нажмите ниже и начните зарабатывать!', open: '🚀 Открыть Coinly Task', proof: '💸 Подтверждения выплат', share: '👥 Поделиться и заработать', shareText: '⚡ Присоединяйся к Coinly Task! Выполняй задания, смотри рекламу, бросай кости и выводи реальные деньги!' },
  es: { hi: '¡Bienvenido, {first}!', sub: 'Gana TP. Retira dinero real.',
    l: ['✅ Completa tareas sencillas y gana TP', '🎬 Mira anuncios y recibe TP al instante', '🎲 Lanza los Dados de la suerte cada 2 horas', '💸 Retira USDT a tu billetera Tonkeeper ({rate} TP = $1)', '👥 Invita amigos: gana hasta <b>{ref} TP</b> por amigo{comm}'],
    comm: ' + <b>{pct}%</b> de sus retiros', cta: '¡Toca abajo y empieza a ganar!', open: '🚀 Abrir Coinly Task', proof: '💸 Pruebas de pago', share: '👥 Compartir y ganar', shareText: '⚡ ¡Únete a Coinly Task! Completa tareas, mira anuncios, lanza los dados y retira dinero real.' },
  zh: { hi: '欢迎，{first}！', sub: '赚取 TP，提现真钱。',
    l: ['✅ 完成简单任务赚取 TP', '🎬 观看广告，立即获得 TP', '🎲 每 2 小时掷一次幸运骰子', '💸 将 USDT 提现到你的 Tonkeeper 钱包（{rate} TP = $1）', '👥 邀请好友：每位好友最高赚 <b>{ref} TP</b>{comm}'],
    comm: ' + 对方提现的 <b>{pct}%</b>', cta: '点击下方开始赚钱！', open: '🚀 打开 Coinly Task', proof: '💸 付款证明', share: '👥 分享赚钱', shareText: '⚡ 加入 Coinly Task！做任务、看广告、掷骰子，提现真钱！' },
};

const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (_, k) => (v[k] !== undefined ? v[k] : ''));

// → { text, open, proof, share, shareText }  (all already HTML-safe except the {first} you pass in must be escaped by the caller)
export function welcomeText(lang, v) {
  const W = WELCOME[pickLang(lang)];
  const comm = v.pct > 0 ? fill(W.comm, v) : '';
  const vv = { ...v, comm };
  const text = `🌅 <b>${fill(W.hi, vv)}</b>\n━━━━━━━━━━━━━━\n⚡ <b>Coinly Task</b>\n<i>${W.sub}</i>\n\n` +
    W.l.map((x) => fill(x, vv)).join('\n') + `\n\n👇 <b>${W.cta}</b>`;
  return { text, open: W.open, proof: W.proof, share: W.share, shareText: W.shareText };
}

// The 12-hourly "open the app" reminder, 4 rotating texts per language
const NOTIFY = {
  en: ['🎬 <b>Ads are ready!</b>\n\nWatch ads and get TP straight into your balance.', '🎲 <b>Your Lucky Dice is ready!</b>\n\nOpen Coinly Task and roll for up to 70 TP.', '✅ <b>New tasks are waiting!</b>\n\nFinish them and earn TP today.', '💰 <b>Earn TP today!</b>\n\nTasks, ads and the dice are ready. Every day counts!'],
  bn: ['🎬 <b>অ্যাড রেডি!</b>\n\nঅ্যাড দেখো, TP সরাসরি ব্যালেন্সে পাও।', '🎲 <b>তোমার লাকি ডাইস রেডি!</b>\n\nCoinly Task খুলে রোল করো, ৭০ TP পর্যন্ত জিতো।', '✅ <b>নতুন টাস্ক অপেক্ষা করছে!</b>\n\nশেষ করো, আজই TP ইনকাম করো।', '💰 <b>আজই TP ইনকাম করো!</b>\n\nটাস্ক, অ্যাড আর ডাইস রেডি। প্রতিটি দিন গুরুত্বপূর্ণ!'],
  hi: ['🎬 <b>विज्ञापन तैयार हैं!</b>\n\nविज्ञापन देखो और TP सीधे बैलेंस में पाओ।', '🎲 <b>आपका लकी डाइस तैयार है!</b>\n\nCoinly Task खोलो और 70 TP तक जीतो।', '✅ <b>नए टास्क इंतज़ार कर रहे हैं!</b>\n\nउन्हें पूरा करो और आज ही TP कमाओ।', '💰 <b>आज TP कमाओ!</b>\n\nटास्क, विज्ञापन और डाइस तैयार हैं। हर दिन मायने रखता है!'],
  ar: ['🎬 <b>الإعلانات جاهزة!</b>\n\nشاهد الإعلانات واحصل على TP مباشرة في رصيدك.', '🎲 <b>نردك المحظوظ جاهز!</b>\n\nافتح Coinly Task وارمِ لتربح حتى 70 TP.', '✅ <b>مهام جديدة بانتظارك!</b>\n\nأنهِها واربح TP اليوم.', '💰 <b>اربح TP اليوم!</b>\n\nالمهام والإعلانات والنرد جاهزة. كل يوم له قيمته!'],
  ru: ['🎬 <b>Реклама готова!</b>\n\nСмотрите рекламу и получайте TP прямо на баланс.', '🎲 <b>Ваши Счастливые кости готовы!</b>\n\nОткройте Coinly Task и бросайте — до 70 TP.', '✅ <b>Новые задания ждут!</b>\n\nВыполните их и заработайте TP сегодня.', '💰 <b>Заработайте TP сегодня!</b>\n\nЗадания, реклама и кости готовы. Каждый день важен!'],
  es: ['🎬 <b>¡Los anuncios están listos!</b>\n\nMira anuncios y recibe TP directo en tu saldo.', '🎲 <b>¡Tus Dados de la suerte están listos!</b>\n\nAbre Coinly Task y lanza para ganar hasta 70 TP.', '✅ <b>¡Hay tareas nuevas!</b>\n\nCompleta y gana TP hoy.', '💰 <b>¡Gana TP hoy!</b>\n\nTareas, anuncios y dados listos. ¡Cada día cuenta!'],
  zh: ['🎬 <b>广告已就绪！</b>\n\n观看广告，TP 直接到账。', '🎲 <b>幸运骰子已就绪！</b>\n\n打开 Coinly Task 掷骰，最高赢 70 TP。', '✅ <b>新任务等你来做！</b>\n\n完成任务，今天就赚 TP。', '💰 <b>今天就赚 TP！</b>\n\n任务、广告和骰子都已就绪，每一天都重要！'],
};
export const notifyText = (lang, i) => { const a = NOTIFY[pickLang(lang)]; return a[i % a.length]; };
