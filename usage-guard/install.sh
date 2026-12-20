#!/usr/bin/env bash
# Ставит Usage Guard глобально: для всех проектов Claude Code на этом компьютере.
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.claude/usage-guard"
mkdir -p "$DEST"
cp "$SRC/guard.js" "$DEST/guard.js"

# Правила экономии -> ~/.claude/CLAUDE.md (один раз)
# При обновлении старый блок правил заменяется новым, остальной текст не трогаем
MD="$HOME/.claude/CLAUDE.md"
touch "$MD"
node - "$MD" "$SRC/rules.md" <<'JS'
const fs = require('fs'); const [md, rules] = process.argv.slice(2);
const lines = fs.readFileSync(md, 'utf8').split('\n');
const i = lines.findIndex(l => l.startsWith('# ') && l.includes('(Usage Guard)'));
if (i >= 0) {
  let j = i + 1;
  while (j < lines.length && (lines[j].trim() === '' || lines[j].startsWith('- '))) j++;
  lines.splice(i, j - i);
}
const rest = lines.join('\n').replace(/\s+$/, '');
fs.writeFileSync(md, (rest ? rest + '\n\n' : '') + fs.readFileSync(rules, 'utf8'));
JS

# Строка статуса и хук -> ~/.claude/settings.json (остальные настройки не трогаем)
node - "$HOME/.claude/settings.json" "$DEST/guard.js" <<'JS'
const fs = require('fs'); const [file, guard] = process.argv.slice(2);
let s = {}; try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
s.statusLine = { type: 'command', command: `node "${guard}" statusline` };
s.hooks ||= {}; s.hooks.UserPromptSubmit ||= [];
const cmd = `node "${guard}" prompt`;
if (!JSON.stringify(s.hooks.UserPromptSubmit).includes('usage-guard'))
  s.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: cmd }] });
fs.writeFileSync(file, JSON.stringify(s, null, 2));
JS
echo "✅ Usage Guard установлен. Перезапустите Claude Code."
echo "   Отчёт по дням: node \"$DEST/guard.js\" report"
