#!/usr/bin/env bash
set -euo pipefail

service=kwork-bot.service
app_user=$(systemctl show "$service" -p User --value)
app_dir=$(systemctl show "$service" -p WorkingDirectory --value)
: "${app_user:?Не найден пользователь службы}"
: "${app_dir:?Не найден рабочий каталог службы}"
cd "$app_dir"

git_owner=$(stat -c '%U' .git)
app_git() {
  runuser -u "$git_owner" -- git "$@"
}

if [[ $(app_git branch --show-current) != main ]]; then
  echo 'На VPS ожидается ветка main.' >&2
  exit 1
fi

app_git fetch origin main
if ! app_git merge-base --is-ancestor HEAD FETCH_HEAD; then
  echo 'На VPS есть коммиты, отсутствующие в origin/main.' >&2
  exit 1
fi

umask 077
backup=$(mktemp /root/kwork-config-XXXXXXXX.json)
cp config/default.json "$backup"
echo "Копия config/default.json: $backup"

app_git merge --ff-only --autostash FETCH_HEAD
if [[ -n $(app_git ls-files -u) ]]; then
  echo "Конфликт при восстановлении локальных правок. Копия конфига: $backup" >&2
  exit 1
fi

runuser -u "$app_user" -- /usr/bin/node --test
systemctl restart "$service"
systemctl is-active "$service"
app_git log -1 --oneline
