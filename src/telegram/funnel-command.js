import { nextFunnelStages, runFunnel } from '../funnel.js';

const LABELS = { selected: 'Рассмотрены', drafted: 'Черновики', sent: 'Отправлены', replied: 'Ответы', ordered: 'Заказы', completed: 'Завершены', reviewed: 'Отзывы', lost: 'Потери' };
const HELP = '/funnel — сводка\n/funnel report 2026-12-01 2026-12-04 — исходы одной группы отправок\n/funnel balance 23 30 2026-12-17 — сверить остаток, лимит и дату пополнения\n/funnel add 123 Название проекта\n/funnel inbound client-1 Название обращения\n/funnel stage 123 sent\nЭтапы: selected, drafted, sent, replied, ordered, completed, reviewed, lost. Для lost добавьте причину. Все отметки ручные, ничего на Kwork не отправляется.';

export function formatFunnelReport(report) {
  const { from, to, timezone } = report.period;
  const lines = [`Воронка за ${from} — ${to} (${timezone})`, `Исходы на ${report.observedAt}.`];
  const percent = ({ numerator, denominator, percent }) =>
    `${numerator}/${denominator}${percent === null ? ' — нет данных' : ` (${percent}%)`}`;
  for (const [key, name] of [['exchange', 'Биржа: группа по дате отправки'], ['inbound', 'Входящие: группа по дате добавления']]) {
    const part = report[key];
    lines.push('', name, `В группе: ${part.leads}. Рассмотрено вручную за период: ${part.considered}.`);
    if (key === 'exchange') lines.push(`Пропущено до отправки среди рассмотренных: ${part.skippedBeforeSending}.`);
    lines.push(`Ответы по отметкам: ${percent(part.rates.replies)}`,
      `Заказы: ${percent(part.rates.orders)}`, `Завершено / заказы: ${percent(part.rates.completions)}`,
      `Отзывы / завершено: ${percent(part.rates.reviews)}`, `Ещё в работе или ожидании: ${part.pending}.`);
    for (const loss of part.lossReasons.slice(0, 3)) lines.push(`Потеря ${loss.id}: ${String(loss.reason ?? '').slice(0, 180)}`);
    if (part.lossReasons.length > 3) lines.push(`Ещё причин потерь: ${part.lossReasons.length - 3}. Полный список — в CLI-отчёте.`);
  }
  lines.push('', 'Исходы учитывают события после конца периода для той же группы. Малые числа не доказывают причину результата. Отсутствие ответа не записывается как отказ. Рассмотренные вручную — не весь поток биржи.');
  return lines.join('\n');
}

/** Кнопки отмечают уже состоявшиеся события, действий на Kwork нет. */
export function funnelLeadMessage(lead, requestId) {
  const events = { drafted: 'черновик готов', sent: 'отклик отправлен', replied: 'получен ответ',
    ordered: 'заказ оформлен', completed: 'заказ завершён', reviewed: 'отзыв получен' };
  const buttons = nextFunnelStages(lead).map((stage) => [{
    text: `Отметить: ${events[stage]}`,
    callback_data: `funnel:${stage}:${requestId}`
  }]);
  const text = [`В журнале: ${lead.title}`, `ID: ${lead.id}`, lead.url,
    `Этап: ${lead.stage === 'selected' ? 'рассмотрение' : lead.stage === 'lost' ? 'закрыто с причиной' : events[lead.stage]}.`,
    'Кнопки только записывают факт. Отклик и сообщения покупателю не отправляются.',
    !['completed', 'reviewed', 'lost'].includes(lead.stage)
      ? `Для пропуска или потери: /funnel stage ${lead.id} lost Причина` : 'Итоги: /funnel report ДАТА_НАЧАЛА ДАТА_КОНЦА'
  ].filter(Boolean).join('\n');
  return { text, replyMarkup: { inline_keyboard: buttons } };
}

export async function dispatchFunnel(args, { dataDir, userId, now } = {}) {
  if (!Number.isSafeInteger(Number(userId)) || Number(userId) <= 0 || !dataDir) throw new Error('Неизвестен пользователь или каталог данных.');
  const [action = 'status', ...rest] = args;
  const argv = [];
  if (action === 'status') argv.push('status');
  else if (action === 'report' && [2, 3].includes(rest.length)) {
    argv.push('report', `--from=${rest[0]}`, `--to=${rest[1]}`);
    if (rest[2]) argv.push(`--timezone=${rest[2]}`);
  }
  else if (action === 'balance' && rest.length === 3) argv.push('balance', `--remaining=${rest[0]}`, `--limit=${rest[1]}`, `--resets=${rest[2]}`);
  else if (['add', 'inbound'].includes(action) && rest.length >= 2) argv.push('add', `--id=${rest[0]}`, `--title=${rest.slice(1).join(' ')}`, `--source=${action === 'inbound' ? 'inbound' : 'exchange'}`);
  else if (action === 'stage' && rest.length >= 2) {
    argv.push('stage', `--id=${rest[0]}`, `--stage=${rest[1]}`);
    if (rest.length > 2) argv.push(`--note=${rest.slice(2).join(' ')}`);
  } else return HELP;
  const report = await runFunnel([...argv, `--account=${userId}`, `--data-dir=${dataDir}`], { now });
  if (action === 'report') return formatFunnelReport(report);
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
