#!/usr/bin/env node
// Usage Guard для Claude Code: следит за лимитами и не даёт сжечь их раньше времени.
// Режимы: statusline | prompt | report
const fs = require('fs'), path = require('path'), os = require('os');

// ===== НАСТРОЙКИ (меняйте под себя) =====
const CFG = {
  fiveHourWarn: 70,    // % 5-часового окна: предупреждать
  fiveHourBlock: 95,   // % 5-часового окна: блокировать новые запросы
  weekWarn: 80,        // % недельного лимита: режим строгой экономии
  weekBlock: 97,       // % недельного лимита: блокировать
  paceMargin: 10,      // на сколько % можно обгонять «равномерный» темп недели
  forceWord: '!force', // начните запрос с этого слова, чтобы обойти блок
};
// ========================================

const DIR = path.join(os.homedir(), '.claude', 'usage-guard');
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(DIR, 'log.jsonl');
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

function assess(s) {
  const f = s.five, w = s.week, pace = weekPace(s.weekResets);
  const out = { level: 'ok', msgs: [] };
  const bump = (lvl) => { const o = { ok: 0, warn: 1, block: 2 }; if (o[lvl] > o[out.level]) out.level = lvl; };
  if (f != null && f >= CFG.fiveHourBlock) { bump('block'); out.msgs.push(`5-часовой лимит ${f}% — сброс через ${fmtLeft(toMs(s.fiveResets) - Date.now())}`); }
  else if (f != null && f >= CFG.fiveHourWarn) { bump('warn'); out.msgs.push(`5-часовой лимит ${f}%`); }
  if (w != null && w >= CFG.weekBlock) { bump('block'); out.msgs.push(`недельный лимит ${w}% — сброс через ${fmtLeft(toMs(s.weekResets) - Date.now())}`); }
  else if (w != null && w >= CFG.weekWarn) { bump('warn'); out.msgs.push(`недельный лимит ${w}%`); }
  else if (w != null && pace != null && w > pace + CFG.paceMargin) { bump('warn'); out.msgs.push(`неделя: потрачено ${w}%, а по плану ~${Math.round(pace)}% — тратите быстрее, чем нужно, чтобы дотянуть до конца недели`); }
  return out;
}

const mode = process.argv[2];
const input = readStdin();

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
  const a = assess(s), icon = { ok: '🟢', warn: '🟡', block: '🔴' }[a.level];
  const parts = [icon, s.model || ''];
  if (s.five != null) parts.push(`5ч:${Math.round(s.five)}%`);
  if (s.week != null) { const p = weekPace(s.weekResets); parts.push(`нед:${Math.round(s.week)}%` + (p != null ? `/план ${Math.round(p)}%` : '')); }
  if (s.ctx != null) parts.push(`контекст:${Math.round(s.ctx)}%`);
  if (s.cost != null) parts.push(`$${s.cost.toFixed(2)}`);
  if (s.five == null && s.week == null) parts.push('(лимиты не переданы — см. /usage)');
  process.stdout.write(parts.filter(Boolean).join(' · '));
}

else if (mode === 'prompt') {
  const s = readState();
  if (!s.t || Date.now() - s.t > 30 * 6e4) process.exit(0); // данных нет/устарели — не мешаем
  const a = assess(s);
  const prompt = (input.prompt || '').trim();
  if (a.level === 'block' && !prompt.startsWith(CFG.forceWord)) {
    process.stderr.write(`⛔ Usage Guard остановил запрос: ${a.msgs.join('; ')}.\nПодождите сброса или начните запрос с "${CFG.forceWord}", если это срочно.`);
    process.exit(2);
  }
  if (a.level !== 'ok') {
    process.stdout.write(`[Usage Guard] Лимиты на исходе: ${a.msgs.join('; ')}. Режим строгой экономии: отвечай кратко, не запускай субагентов, не читай файлы целиком без нужды, не делай необязательных проверок и скриншотов; если задача большая — сначала предложи пользователю перенести её или сделать на Sonnet/Haiku.`);
  }
}

else if (mode === 'report') {
  if (!fs.existsSync(LOG)) { console.log('Лог пуст — поработайте в Claude Code со включённой строкой статуса.'); process.exit(0); }
  const rows = fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const byDay = {};
  for (const r of rows) {
    const d = new Date(r.t).toISOString().slice(0, 10);
    const D = byDay[d] ||= { sessions: {}, maxWeek: null, max5: null, models: {} };
    D.sessions[r.session] = Math.max(D.sessions[r.session] || 0, r.cost || 0);
    if (r.week != null) D.maxWeek = Math.max(D.maxWeek ?? 0, r.week);
    if (r.five != null) D.max5 = Math.max(D.max5 ?? 0, r.five);
    if (r.model) D.models[r.model] = (D.models[r.model] || 0) + 1;
  }
  console.log('Дата        Сессий  ~$ (экв.)  Пик 5ч  Неделя  Модели');
  for (const [d, D] of Object.entries(byDay).sort()) {
    const cost = Object.values(D.sessions).reduce((a, b) => a + b, 0);
    console.log(`${d}  ${String(Object.keys(D.sessions).length).padStart(6)}  ${cost.toFixed(2).padStart(9)}  ${String(D.max5 ?? '-').padStart(6)}  ${String(D.maxWeek ?? '-').padStart(6)}  ${Object.keys(D.models).join(', ')}`);
  }
}
