#!/usr/bin/env node
// Usage Guard для Claude Code: следит за лимитами и не даёт сжечь их раньше времени.
// Режимы: statusline | prompt | report | test-notify
const fs = require('fs'), path = require('path'), os = require('os');

// ===== НАСТРОЙКИ (меняйте под себя) =====
const CFG = {
  fiveHourWarn: 70,    // % 5-часового окна: предупреждать
  fiveHourBlock: 95,   // % 5-часового окна: блокировать новые запросы
  weekWarn: 80,        // % недельного лимита: режим строгой экономии
  weekBlock: 97,       // % недельного лимита: блокировать
  paceMargin: 10,      // на сколько % можно обгонять «равномерный» темп недели
  forceWord: '!force', // начните запрос с этого слова, чтобы обойти блок
  notify: true,        // присылать уведомления на рабочий стол (macOS / Linux)
  notifyRepeatMin: 30, // повторять то же предупреждение не чаще, чем раз в N минут
  phonePush: true,     // просить Claude прислать push в приложение Claude (нужен Remote Control)
  rateWindow5hMin: 60, // за сколько минут смотреть темп 5-часового окна
  rateWindowWeekH: 72, // за сколько часов смотреть темп недели
};
// ========================================

const DIR = path.join(os.homedir(), '.claude', 'usage-guard');
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(DIR, 'log.jsonl');
const NOTIFY = path.join(DIR, 'notify.json');
const PUSH = path.join(DIR, 'push.json');
fs.mkdirSync(DIR, { recursive: true });

const readStdin = () => { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } };
const pct = (w) => (w && typeof w.used_percentage === 'number') ? w.used_percentage : null;
const toMs = (t) => t == null ? null : (typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : Date.parse(t));
const fmtLeft = (ms) => { if (!ms || ms < 0) return '?'; const h = Math.floor(ms / 36e5), m = Math.floor(ms % 36e5 / 6e4); return h >= 24 ? `${Math.floor(h/24)}д${h%24}ч` : `${h}ч${m}м`; };

// Какой % недели «положено» потратить к этому моменту при равномерном расходе
function weekPace(resetsAt) {
  const r = toMs(resetsAt); if (!r) return null;
  const elapsed = 7 * 864e5 - (r - Date.now());
  return Math.max(0, Math.min(100, elapsed / (7 * 864e5) * 100));
}

// Хвост лога (последние ~512 КБ), чтобы не читать файл целиком
function readLog(maxBytes = 512 * 1024) {
  try {
    const size = fs.statSync(LOG).size, start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(LOG, 'r'), buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n'); if (start > 0) lines.shift();
    return lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// Темп расхода (% в час) по замерам одного окна: идём назад, пока не встретим сброс
function rate(rows, key, cur, now, windowMs) {
  const pts = rows.filter(r => r[key] != null && r.t <= now).sort((a, b) => a.t - b.t);
  pts.push({ t: now, [key]: cur });
  let i = pts.length - 1;
  while (i > 0 && pts[i - 1][key] <= pts[i][key] && now - pts[i - 1].t <= windowMs) i--;
  const span = now - pts[i].t;
  if (span < Math.min(windowMs / 6, 3 * 36e5)) return null; // мало данных
  return (cur - pts[i][key]) / (span / 36e5);
}

// Прогноз: когда кончится лимит при текущем темпе и успеет ли он до сброса
function forecast(s, rows) {
  const now = s.t || Date.now(), res = {};
  for (const [key, resetsKey, win] of [['five', 'fiveResets', CFG.rateWindow5hMin * 6e4], ['week', 'weekResets', CFG.rateWindowWeekH * 36e5]]) {
    const cur = s[key]; if (cur == null) continue;
    const r = rate(rows, key, cur, now, win), resetIn = toMs(s[resetsKey]) ? toMs(s[resetsKey]) - now : null;
    const etaMs = r && r > 0 ? (100 - cur) / r * 36e5 : null;
    res[key] = { rate: r, etaMs, resetIn, short: etaMs != null && resetIn != null && etaMs < resetIn };
  }
  return res;
}

function assess(s, fc = {}) {
  const f = s.five, w = s.week, pace = weekPace(s.weekResets);
  const out = { level: 'ok', msgs: [] };
  const bump = (lvl) => { const o = { ok: 0, warn: 1, block: 2 }; if (o[lvl] > o[out.level]) out.level = lvl; };
  if (f != null && f >= CFG.fiveHourBlock) { bump('block'); out.msgs.push(`5-часовой лимит ${f}% — сброс через ${fmtLeft(toMs(s.fiveResets) - Date.now())}`); }
  else if (f != null && f >= CFG.fiveHourWarn) { bump('warn'); out.msgs.push(`5-часовой лимит ${f}%`); }
  if (w != null && w >= CFG.weekBlock) { bump('block'); out.msgs.push(`недельный лимит ${w}% — сброс через ${fmtLeft(toMs(s.weekResets) - Date.now())}`); }
  else if (w != null && w >= CFG.weekWarn) { bump('warn'); out.msgs.push(`недельный лимит ${w}%`); }
  else if (w != null && pace != null && w > pace + CFG.paceMargin) { bump('warn'); out.msgs.push(`неделя: потрачено ${w}%, а по плану ~${Math.round(pace)}% — тратите быстрее, чем нужно, чтобы дотянуть до конца недели`); }
  if (out.level !== 'block') {
    if (fc.five && fc.five.short) { bump('warn'); out.msgs.push(`при текущем темпе (${fc.five.rate.toFixed(0)}%/ч) 5-часовой лимит кончится через ${fmtLeft(fc.five.etaMs)}, а сброс только через ${fmtLeft(fc.five.resetIn)}`); }
    if (fc.week && fc.week.short) { bump('warn'); out.msgs.push(`при темпе последних дней недельный лимит кончится через ${fmtLeft(fc.week.etaMs)}, а сброс только через ${fmtLeft(fc.week.resetIn)}`); }
  }
  return out;
}

// Уведомление на рабочий стол: только когда предупреждение новое или прошло notifyRepeatMin
function notify(a, fc) {
  if (!CFG.notify || a.level === 'ok') return;
  const key = a.level + ':' + [fc.five && fc.five.short, fc.week && fc.week.short].join(',') + ':' + a.msgs.length;
  let last = {}; try { last = JSON.parse(fs.readFileSync(NOTIFY, 'utf8')); } catch {}
  if (last.key === key && Date.now() - last.t < CFG.notifyRepeatMin * 6e4) return;
  fs.writeFileSync(NOTIFY, JSON.stringify({ key, t: Date.now() }));
  const title = a.level === 'block' ? '⛔ Usage Guard: лимит почти исчерпан' : '⚠️ Usage Guard: притормозите';
  const text = a.msgs.join('; ').slice(0, 240);
  const { spawn } = require('child_process');
  const run = (cmd, args) => { try { spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch {} };
  if (process.platform === 'darwin')
    run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, text]);
  else if (process.platform === 'linux') run('notify-send', [title, text]);
}

const mode = process.argv[2];
const input = (mode === 'report' || mode === 'test-notify') ? {} : readStdin();

if (mode === 'statusline') {
  const rl = input.rate_limits || {};
  const s = {
    t: Date.now(),
    five: pct(rl.five_hour), fiveResets: rl.five_hour && rl.five_hour.resets_at,
    week: pct(rl.seven_day), weekResets: rl.seven_day && rl.seven_day.resets_at,
    model: input.model && (input.model.display_name || input.model.id),
    cost: input.cost && input.cost.total_cost_usd,
    ctx: input.context_window && input.context_window.used_percentage,
    session: input.session_id, project: input.workspace && input.workspace.project_dir,
  };
  fs.writeFileSync(STATE, JSON.stringify(s));
  // лог: не чаще раза в 5 минут на сессию
  try {
    const lines = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n') : [];
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    if (!last || last.session !== s.session || s.t - last.t > 5 * 6e4) fs.appendFileSync(LOG, JSON.stringify(s) + '\n');
  } catch {}
  const fc = forecast(s, readLog()), a = assess(s, fc), icon = { ok: '🟢', warn: '🟡', block: '🔴' }[a.level];
  notify(a, fc);
  const parts = [icon, s.model || ''];
  const eta = (x) => x && x.short ? `⏳${fmtLeft(x.etaMs)}` : '';
  if (s.five != null) parts.push(`5ч:${Math.round(s.five)}%` + eta(fc.five));
  if (s.week != null) { const p = weekPace(s.weekResets); parts.push(`нед:${Math.round(s.week)}%` + (p != null ? `/план ${Math.round(p)}%` : '') + eta(fc.week)); }
  if (s.ctx != null) parts.push(`контекст:${Math.round(s.ctx)}%`);
  if (s.cost != null) parts.push(`$${s.cost.toFixed(2)}`);
  if (s.five == null && s.week == null) parts.push('(лимиты не переданы — см. /usage)');
  process.stdout.write(parts.filter(Boolean).join(' · '));
}

else if (mode === 'prompt') {
  const s = readState();
  if (!s.t || Date.now() - s.t > 30 * 6e4) process.exit(0); // данных нет/устарели — не мешаем
  const fc = forecast(s, readLog()), a = assess(s, fc);
  const prompt = (input.prompt || '').trim();
  if (a.level === 'block' && !prompt.startsWith(CFG.forceWord)) {
    process.stderr.write(`⛔ Usage Guard остановил запрос: ${a.msgs.join('; ')}.\nПодождите сброса или начните запрос с "${CFG.forceWord}", если это срочно.`);
    process.exit(2);
  }
  if (a.level !== 'ok') {
    process.stdout.write(`[Usage Guard] Лимиты на исходе: ${a.msgs.join('; ')}. Режим строгой экономии: отвечай кратко, не запускай субагентов, не читай файлы целиком без нужды, не делай необязательных проверок и скриншотов; если задача большая — сначала предложи пользователю перенести её или сделать на Sonnet/Haiku.`);
    // Push в приложение Claude: только для нового предупреждения, не на каждый запрос
    if (CFG.phonePush) {
      const key = a.level + ':' + [fc.five && fc.five.short, fc.week && fc.week.short].join(',') + ':' + a.msgs.length;
      let last = {}; try { last = JSON.parse(fs.readFileSync(PUSH, 'utf8')); } catch {}
      if (last.key !== key || Date.now() - last.t > CFG.notifyRepeatMin * 6e4) {
        fs.writeFileSync(PUSH, JSON.stringify({ key, t: Date.now() }));
        process.stdout.write(` Это новое предупреждение: в начале ответа один раз вызови PushNotification с текстом «Usage Guard: ${a.msgs[0].slice(0, 150)}».`);
      }
    }
  } else {
    // Короткая сводка бюджета, чтобы Claude мог прикинуть, влезет ли задача
    const b = [];
    if (s.five != null) { const x = []; if (toMs(s.fiveResets)) x.push(`сброс через ${fmtLeft(toMs(s.fiveResets) - Date.now())}`); if (fc.five && fc.five.rate != null) x.push(`темп ~${fc.five.rate.toFixed(0)}%/ч`); b.push(`5ч: ${Math.round(s.five)}%` + (x.length ? ` (${x.join(', ')})` : '')); }
    if (s.week != null) { const p = weekPace(s.weekResets); b.push(`неделя: ${Math.round(s.week)}%${p != null ? ` при плане ~${Math.round(p)}%` : ''}`); }
    if (b.length) process.stdout.write(`Бюджет лимитов (Usage Guard): ${b.join('; ')}. Перед крупной задачей прикинь её цену в % и сравни с остатком.`);
  }
}

else if (mode === 'test-notify') {
  try { fs.unlinkSync(NOTIFY); } catch {}
  notify({ level: 'warn', msgs: ['это проверка — уведомления работают'] }, {});
  console.log('Отправлено тестовое уведомление.');
}

else if (mode === 'report') {
  if (!fs.existsSync(LOG)) { console.log('Лог пуст — поработайте в Claude Code со включённой строкой статуса.'); process.exit(0); }
  const rows = readLog(8 * 1024 * 1024).sort((a, b) => a.t - b.t);
  const byDay = {}, prev = {};
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const hot = new Array(24).fill(0);
  for (const r of rows) {
    const d = dayKey(r.t);
    const D = byDay[d] ||= { sessions: {}, maxWeek: null, max5: null, models: {}, spent: 0, dow: new Date(r.t).getDay() };
    D.sessions[r.session] = Math.max(D.sessions[r.session] || 0, r.cost || 0);
    if (r.week != null) {
      D.maxWeek = Math.max(D.maxWeek ?? 0, r.week);
      if (prev.week != null && r.week >= prev.week) D.spent += r.week - prev.week; // падение = сброс недели
      prev.week = r.week;
    }
    if (r.five != null) { D.max5 = Math.max(D.max5 ?? 0, r.five); if (r.five >= CFG.fiveHourWarn) hot[new Date(r.t).getHours()]++; }
    if (r.model) D.models[r.model] = (D.models[r.model] || 0) + 1;
  }
  console.log('Дата        Сессий  ~$ (экв.)  Пик 5ч  Неделя  +нед.%  Модели');
  for (const [d, D] of Object.entries(byDay).sort()) {
    const cost = Object.values(D.sessions).reduce((a, b) => a + b, 0);
    console.log(`${d}  ${String(Object.keys(D.sessions).length).padStart(6)}  ${cost.toFixed(2).padStart(9)}  ${String(D.max5 ?? '-').padStart(6)}  ${String(D.maxWeek ?? '-').padStart(6)}  ${D.spent.toFixed(0).padStart(6)}  ${Object.keys(D.models).join(', ')}`);
  }
  // Тенденции
  const days = Object.values(byDay), names = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  const avg = days.length ? days.reduce((a, D) => a + D.spent, 0) / days.length : 0;
  console.log(`\nСредний расход недельного лимита: ${avg.toFixed(1)}% в день (равномерно можно ~14.3%).`);
  const dowAvg = names.map((n, i) => { const ds = days.filter(D => D.dow === i); return ds.length ? `${n} ${(ds.reduce((a, D) => a + D.spent, 0) / ds.length).toFixed(0)}%` : null; }).filter(Boolean);
  if (dowAvg.length) console.log(`По дням недели: ${dowAvg.join(' · ')}`);
  const hotHours = hot.map((c, h) => [h, c]).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h]) => `${h}:00`);
  if (hotHours.length) console.log(`Чаще всего упираетесь в 5-часовой лимит около: ${hotHours.join(', ')}`);
  const last = rows.filter(r => r.week != null).pop();
  if (last) {
    const fc = forecast({ ...last, t: Date.now() }, rows).week;
    if (fc && fc.etaMs != null) console.log(fc.short ? `⚠️ При темпе последних дней недельный лимит кончится через ${fmtLeft(fc.etaMs)}, а сброс через ${fmtLeft(fc.resetIn)}.` : `✓ При темпе последних дней недельного лимита хватит до сброса (${fmtLeft(fc.resetIn)}).`);
  }
}
