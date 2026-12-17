#!/usr/bin/env bash
# Ставит Usage Guard глобально: для всех проектов Claude Code на этом компьютере.
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.claude/usage-guard"
mkdir -p "$DEST"
cp "$SRC/guard.js" "$DEST/guard.js"

# Правила экономии -> ~/.claude/CLAUDE.md (один раз)
MD="$HOME/.claude/CLAUDE.md"
touch "$MD"
if ! grep -q "Usage Guard" "$MD"; then printf '\n' >> "$MD"; cat "$SRC/rules.md" >> "$MD"; fi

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
