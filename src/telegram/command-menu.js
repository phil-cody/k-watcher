/** Telegram command names cannot contain spaces; aliases reuse the existing dispatcher. */
export const MENU_ACTIONS = {
  profile_show: { command: 'profile show' },
  profile_template: { command: 'profile template' },
  profile_upload: { command: 'profile upload' },
  profile_reset: { command: 'profile reset' },
  categories_list: { command: 'categories list' },
  categories_search: { command: 'categories list', prompt: 'Введите название категории или раздела для поиска.' },
  categories_select: { command: 'categories', prompt: 'Введите номера или названия категорий через запятую. Пример: 37,38,79. Выбор заменит предыдущий.' },
  categories_all: { command: 'categories all' },
  categories_reset: { command: 'categories reset' },
  funnel_help: { command: 'funnel help' },
  funnel_report: { command: 'funnel report', prompt: 'Введите начало и конец периода: ГГГГ-ММ-ДД ГГГГ-ММ-ДД. Можно добавить часовой пояс, например Asia/Ho_Chi_Minh.' },
  funnel_balance: { command: 'funnel balance', prompt: 'Введите остаток, лимит и дату пополнения с Kwork. Формат: ОСТАТОК ЛИМИТ ГГГГ-ММ-ДД. Например: 18 30 2026-12-17. Отправьте свои актуальные значения.' },
  funnel_add: { command: 'funnel add', prompt: 'Введите ID проекта и его название через пробел. Пример: 1234567 Название проекта.' },
  funnel_inbound: { command: 'funnel inbound', prompt: 'Введите свой уникальный ID обращения и название. Пример: client-1 Название обращения.' },
  funnel_stage: { command: 'funnel stage', prompt: 'Введите ID и этап: selected, drafted, sent, replied, ordered, completed, reviewed или lost. Для lost добавьте причину. Пример: 1234567 sent. Отмечайте только состоявшиеся события.' }
};
for (const stage of ['selected', 'drafted', 'sent', 'replied', 'ordered', 'completed', 'reviewed', 'lost']) {
  MENU_ACTIONS[`funnel_${stage}`] = {
    command: 'funnel stage', stage,
    prompt: stage === 'lost' ? 'Введите ID проекта и причину закрытия через пробел.' :
      'Введите ID проекта. Кнопка только запишет выбранный этап; сообщений на Kwork она не отправляет.'
  };
}

export function resolveMenuCommand(text) {
  const [raw, ...args] = String(text ?? '').trim().split(/\s+/);
  const alias = raw?.slice(1).split('@')[0].toLowerCase();
  const action = raw?.startsWith('/') && MENU_ACTIONS[alias];
  if (!action) return { text };
  if (action.prompt && args.length === 0) return { alias, prompt: action.prompt + '\nДля отмены: /cancel.' };
  const values = action.stage ? [args[0], action.stage, ...args.slice(1)] : args;
  return { text: `/${action.command}${values.length ? ` ${values.join(' ')}` : ''}` };
}
