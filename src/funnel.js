/** Локальный ручной журнал. Не подключается к Kwork, Telegram или модели. */
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const STAGES = ['selected', 'drafted', 'sent', 'replied', 'ordered', 'completed', 'reviewed', 'lost'];
const NEXT = {
  selected: ['drafted', 'sent', 'replied', 'ordered', 'lost'],
  drafted: ['sent', 'replied', 'ordered', 'lost'],
  sent: ['replied', 'ordered', 'lost'],
  replied: ['ordered', 'lost'],
  ordered: ['completed', 'lost'],
  completed: ['reviewed'],
  reviewed: [], lost: []
};

export function nextFunnelStages(lead) {
  return (NEXT[lead.stage] ?? []).filter((stage) => stage !== 'lost' &&
    !(stage === 'sent' && lead.source !== 'exchange') &&
    !(lead.source === 'exchange' && ['replied', 'ordered'].includes(stage) &&
      !lead.history.some((event) => event.stage === 'sent')));
}

export function emptyFunnel() {
  return { version: 1, balance: null, leads: [] };
}

function requiredText(value, label, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${label}: нужна непустая строка до ${max} символов.`);
  }
  return value.trim();
}

function dateInZone(now, timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(now));
}

function calendarDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error(`${label}: нужна дата YYYY-MM-DD.`);
  }
  return value;
}

/** Когорта определяется отправкой, исходы — по этой же группе на момент отчёта. */
export function reportFunnel(state, { from, to, timezone = 'Europe/Moscow' }, now = new Date().toISOString()) {
  calendarDate(from, 'Начало');
  calendarDate(to, 'Конец');
  const today = dateInZone(now, timezone);
  if (from > to || to > today) throw new Error('Период должен быть от начала до конца, без будущих дат.');
  const at = new Date(now).toISOString();
  const inPeriod = (event) => event && event.at <= at &&
    dateInZone(event.at, timezone) >= from && dateInZone(event.at, timezone) <= to;
  const observed = state.leads.map((lead) => ({ ...lead,
    history: lead.history.filter((event) => event.at <= at)
  }));
  const summarize = (source, anchor) => {
    const all = observed.filter((lead) => lead.source === source);
    const leads = all.filter((lead) => inPeriod(lead.history.find((event) => event.stage === anchor)));
    const reached = Object.fromEntries(STAGES.map((stage) => [stage,
      leads.filter((lead) => lead.history.some((event) => event.stage === stage)).length
    ]));
    const ratio = (numerator, denominator) => ({ numerator, denominator,
      percent: denominator ? Math.round(numerator / denominator * 1000) / 10 : null });
    const base = source === 'exchange' ? reached.sent : leads.length;
    return { basis: anchor, leads: leads.length, reached,
      considered: all.filter((lead) => inPeriod(lead.history.find((event) => event.stage === 'selected'))).length,
      skippedBeforeSending: source === 'exchange' ? all.filter((lead) =>
        inPeriod(lead.history.find((event) => event.stage === 'selected')) &&
        lead.history.some((event) => event.stage === 'lost') &&
        !lead.history.some((event) => event.stage === 'sent')).length : 0,
      pending: leads.filter((lead) => !lead.history.some((event) =>
        ['completed', 'reviewed', 'lost'].includes(event.stage))).length,
      lossReasons: leads.flatMap((lead) => lead.history.filter((event) => event.stage === 'lost')
        .map((event) => ({ id: lead.id, reason: event.note }))),
      rates: { replies: ratio(reached.replied, base), orders: ratio(reached.ordered, base),
        completions: ratio(reached.completed, reached.ordered), reviews: ratio(reached.reviewed, reached.completed) }
    };
  };
  return { period: { from, to, timezone }, observedAt: at,
    exchange: summarize('exchange', 'sent'), inbound: summarize('inbound', 'selected') };
}

export function summarizeFunnel(state, now = new Date().toISOString()) {
  const summarize = (source) => {
    const leads = state.leads.filter((lead) => lead.source === source);
    const reached = Object.fromEntries(STAGES.map((stage) => [stage,
      leads.filter((lead) => lead.history.some((event) => event.stage === stage)).length
    ]));
    return { leads: leads.length, reached };
  };
  const balance = state.balance;
  const needsRefresh = !balance || dateInZone(now, balance.timezone) >= balance.resets;
  const trackedSent = state.leads.filter((lead) => lead.source === 'exchange' &&
    lead.history.some((event) => event.stage === 'sent')).length;
  const spentSinceSnapshot = balance ? trackedSent - balance.trackedSent : 0;
  return {
    balance: balance ? {
      ...balance, needsRefresh, spentSinceSnapshot,
      estimatedRemaining: needsRefresh ? null : balance.remaining - spentSinceSnapshot
    } : null,
    exchange: summarize('exchange'), inbound: summarize('inbound'),
    // Считаем только известные этапы. Пропущенный этап не становится фактом.
    leads: state.leads
  };
}

/** Записываем факты; даже расход сверх остатка не скрываем и не обнуляем. */
export function updateFunnel(state, action, input, now = new Date().toISOString()) {
  if (state.version !== 1 || !Array.isArray(state.leads)) throw new Error('Неизвестный формат журнала.');
  const next = structuredClone(state);
  const at = new Date(now).toISOString();
  if (action === 'balance') {
    const limit = Number(input.limit);
    const remaining = Number(input.remaining);
    const resets = input.resets;
    const timezone = input.timezone ?? 'Europe/Moscow';
    if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(remaining) || remaining < 0 || remaining > limit) {
      throw new Error('Нужны целый лимит > 0 и остаток от 0 до лимита.');
    }
    if (typeof resets !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(resets) ||
        !Number.isFinite(Date.parse(resets)) || new Date(resets).toISOString().slice(0, 10) !== resets ||
        resets <= dateInZone(at, timezone)) {
      throw new Error('Дата пополнения должна быть будущей датой YYYY-MM-DD.');
    }
    const trackedSent = next.leads.filter((lead) => lead.source === 'exchange' &&
      lead.history.some((event) => event.stage === 'sent')).length;
    next.balance = { limit, remaining, resets, timezone, observedAt: at, trackedSent };
    return next;
  }
  const id = requiredText(input.id, 'ID', 100);
  const lead = next.leads.find((item) => item.id === id);
  if (action === 'add' || action === 'track') {
    const source = input.source ?? 'exchange';
    if (!['exchange', 'inbound'].includes(source)) throw new Error('Источник: exchange или inbound.');
    if (lead && action === 'track') {
      if (lead.source !== source) throw new Error('Этот ID уже используется другим источником.');
      return next; // Повторное нажатие не сбрасывает этапы и не дублирует лид.
    }
    if (lead) throw new Error('Этот ID уже есть в журнале.');
    let url = null;
    if (input.url) {
      const parsed = new URL(requiredText(input.url, 'Ссылка', 2000));
      if (parsed.protocol !== 'https:' || !['kwork.ru', 'www.kwork.ru'].includes(parsed.hostname) ||
          parsed.username || parsed.password || parsed.port || !/^\/projects\/\d+(?:\/|$)/.test(parsed.pathname)) {
        throw new Error('Нужна HTTPS-ссылка на проект Kwork.');
      }
      url = parsed.href;
    }
    next.leads.push({ id, source, title: requiredText(input.title, 'Название'), stage: 'selected',
      ...(url ? { url } : {}),
      history: [{ stage: 'selected', at, note: input.note ? requiredText(input.note, 'Заметка') : null }] });
    return next;
  }
  if (action !== 'stage') throw new Error('Команда: balance, add, stage или status.');
  if (!lead) throw new Error('Сначала добавьте проект командой add.');
  const stage = input.stage;
  if (!STAGES.includes(stage)) throw new Error(`Этап: ${STAGES.join(', ')}.`);
  if (lead.stage === stage) return next;
  if (!NEXT[lead.stage].includes(stage)) throw new Error(`Недопустимый переход ${lead.stage} → ${stage}.`);
  if (stage === 'sent' && lead.source !== 'exchange') throw new Error('Входящий заказ не расходует коннект.');
  if (lead.source === 'exchange' && ['replied', 'ordered'].includes(stage) &&
      !lead.history.some((event) => event.stage === 'sent')) {
    throw new Error('Сначала отметьте фактически отправленный отклик этапом sent.');
  }
  const note = input.note ? requiredText(input.note, 'Заметка') : null;
  if (stage === 'lost' && !note) throw new Error('Для lost укажите причину в --note.');
  lead.stage = stage;
  lead.history.push({ stage, at, note });
  return next;
}

export async function runFunnel(argv, { cwd = process.cwd(), now = new Date().toISOString() } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options:
    Object.fromEntries(['account', 'data-dir', 'id', 'title', 'source', 'stage', 'note', 'limit', 'remaining', 'resets', 'timezone', 'url', 'from', 'to']
      .map((key) => [key, { type: 'string' }]))
  });
  const action = positionals[0] ?? 'status';
  if (positionals.length > 1 || !['balance', 'add', 'track', 'stage', 'status', 'report'].includes(action)) {
    throw new Error('Команда: balance, add, track, stage, status или report.');
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(values.account ?? '')) throw new Error('Укажите --account (буквы, цифры, _ или -).');
  const dir = resolve(cwd, values['data-dir'] ?? 'data', 'funnel');
  const file = resolve(dir, `${values.account}.json`);
  const read = async () => {
    try {
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (state.version !== 1 || !Array.isArray(state.leads)) throw new Error('Неизвестный формат журнала.');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyFunnel();
      throw error; // Повреждённый журнал не заменяем пустым.
    }
  };
  if (action === 'status') return summarizeFunnel(await read(), now);
  if (action === 'report') return reportFunnel(await read(), values, now);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try { await mkdir(lock); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Журнал занят. Если процесс прерван, проверьте его перед удалением .lock.');
    throw error;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const next = updateFunnel(await read(), action, values, now);
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
    return summarizeFunnel(next, now);
  } finally {
    await rm(temporary, { force: true });
    await rm(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFunnel(process.argv.slice(2)).then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`Ошибка: ${error.message}\n`);
    process.exitCode = 1;
  });
}
