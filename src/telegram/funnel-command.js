import { runFunnel } from '../funnel.js';

const LABELS = { selected: 'Рассмотрены', drafted: 'Черновики', sent: 'Отправлены', replied: 'Ответы', ordered: 'Заказы', completed: 'Завершены', reviewed: 'Отзывы', lost: 'Потери' };
const HELP = '/funnel — сводка\n/funnel balance 23 30 2026-12-17 — сверить остаток, лимит и дату пополнения\n/funnel add 123 Название проекта\n/funnel inbound client-1 Название обращения\n/funnel stage 123 sent\nЭтапы: selected, drafted, sent, replied, ordered, completed, reviewed, lost. Для lost добавьте причину. Все отметки ручные, ничего на Kwork не отправляется.';

export async function dispatchFunnel(args, { dataDir, userId, now } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) <= 0 || !dataDir) throw new Error('Неизвестен пользователь или каталог данных.');
  const [action = 'status', ...rest] = args;
  const argv = [];
  if (action === 'status') argv.push('status');
  else if (action === 'balance' && rest.length === 3) argv.push('balance', `--remaining=${rest[0]}`, `--limit=${rest[1]}`, `--resets=${rest[2]}`);
  else if (['add', 'inbound'].includes(action) && rest.length >= 2) argv.push('add', `--id=${rest[0]}`, `--title=${rest.slice(1).join(' ')}`, `--source=${action === 'inbound' ? 'inbound' : 'exchange'}`);
  else if (action === 'stage' && rest.length >= 2) {
    argv.push('stage', `--id=${rest[0]}`, `--stage=${rest[1]}`);
    if (rest.length > 2) argv.push(`--note=${rest.slice(2).join(' ')}`);
  } else return HELP;
  const report = await runFunnel([...argv, `--account=${userId}`, `--data-dir=${dataDir}`], { now });
  const balance = report.balance;
  const lines = ['Воронка — ручной учёт', balance && !balance.needsRefresh
    ? `Остаток коннектов по журналу: ${balance.estimatedRemaining} из ${balance.limit}. Пополнение: ${balance.resets}.`
    : 'Остаток неизвестен: сверьте блок коннектов на Kwork командой /funnel balance.'];
  for (const [key, label] of [['exchange', 'Биржа'], ['inbound', 'Входящие']]) {
    lines.push('', label);
    for (const [stage, name] of Object.entries(LABELS)) lines.push(`${name}: ${report[key].reached[stage]}`);
  }
  lines.push('', 'Числа — за всю историю, по фактически отмеченным этапам.', HELP);
  return lines.join('\n');
}
