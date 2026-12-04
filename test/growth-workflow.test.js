import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyFunnel, updateFunnel, reportFunnel, runFunnel } from '../src/funnel.js';
import { dispatchFunnel, formatFunnelReport } from '../src/telegram/funnel-command.js';
import { KworkWatcherBot, dispatchCommand } from '../src/bot/kwork-watcher-bot.js';
import { JobStore } from '../src/storage/job-store.js';
import { ProfileStore } from '../src/storage/profile-store.js';
import { makeFixtureJob } from './helpers/text-fixtures.js';

const now = '2026-12-04T10:00:00.000Z';

test('когорта по отправке исключает старые отклики и учитывает поздние исходы той же группы', () => {
  let state = emptyFunnel();
  const apply = (action, input, at) => { state = updateFunnel(state, action, input, at); };
  const add = (id, at, source = 'exchange') => apply('add', { id, title: id, source }, at);
  const stage = (id, stage, at, note) => apply('stage', { id, stage, note }, at);
  add('old', '2026-11-30T08:00:00Z'); stage('old', 'sent', '2026-11-30T09:00:00Z');
  stage('old', 'ordered', '2026-12-02T09:00:00Z');
  add('a', '2026-12-01T08:00:00Z'); stage('a', 'sent', '2026-12-01T09:00:00Z');
  stage('a', 'ordered', '2026-12-03T09:00:00Z'); stage('a', 'completed', '2026-12-04T09:00:00Z');
  stage('a', 'reviewed', '2026-12-05T09:00:00Z');
  add('b', '2026-11-30T08:00:00Z'); stage('b', 'sent', '2026-12-02T09:00:00Z');
  stage('b', 'replied', '2026-12-03T09:00:00Z'); stage('b', 'lost', '2026-12-04T09:00:00Z', 'Выбран другой исполнитель');
  add('skip', '2026-12-02T08:00:00Z'); stage('skip', 'lost', '2026-12-02T09:00:00Z', 'Срок несовместим с загрузкой');
  add('in', '2026-12-01T08:00:00Z', 'inbound'); stage('in', 'ordered', '2026-12-03T09:00:00Z');
  const report = reportFunnel(state, { from: '2026-12-01', to: '2026-12-02' }, now);
  assert.equal(report.exchange.leads, 2);
  assert.equal(report.exchange.considered, 2);
  assert.equal(report.exchange.skippedBeforeSending, 1);
  assert.deepEqual(report.exchange.rates.orders, { numerator: 1, denominator: 2, percent: 50 });
  assert.equal(report.exchange.reached.replied, 1, 'заказ не выдумывает пропущенный ответ');
  assert.equal(report.exchange.reached.completed, 1);
  assert.equal(report.exchange.reached.reviewed, 0, 'будущее событие исключено');
  assert.equal(report.exchange.pending, 0);
  assert.deepEqual(report.exchange.lossReasons, [{ id: 'b', reason: 'Выбран другой исполнитель' }]);
  assert.equal(report.inbound.leads, 1);
  assert.equal(report.inbound.rates.orders.percent, 100);
  assert.equal(report.inbound.pending, 1);
});

test('период использует местную дату, нулевая группа не превращается в нулевую конверсию', () => {
  let state = updateFunnel(emptyFunnel(), 'add', { id: '1', title: 'Сайт' }, '2026-12-01T20:00:00Z');
  state = updateFunnel(state, 'stage', { id: '1', stage: 'sent' }, '2026-12-01T21:30:00Z');
  const options = { from: '2026-12-02', to: '2026-12-02' };
  assert.equal(reportFunnel(state, options, now).exchange.leads, 1);
  const utc = reportFunnel(state, { ...options, timezone: 'UTC' }, now);
  assert.equal(utc.exchange.leads, 0);
  assert.equal(utc.exchange.rates.orders.percent, null);
  assert.match(formatFunnelReport(utc), /0\/0 — нет данных/);
  for (const period of [{ from: '2026-02-30', to: '2026-12-02' }, { from: '2026-12-03', to: '2026-12-02' },
    { from: '2026-12-01', to: '2026-12-05' }]) assert.throws(() => reportFunnel(state, period, now));
});

test('добавление из уведомления идемпотентно, сохраняет ссылку, не сбрасывает отправку', () => {
  const input = { id: '5001', title: 'Сайт', url: 'https://kwork.ru/projects/5001/site' };
  let state = updateFunnel(emptyFunnel(), 'track', input, now);
  state = updateFunnel(state, 'stage', { id: '5001', stage: 'sent' }, now);
  assert.deepEqual(updateFunnel(state, 'track', input, now), state);
  assert.equal(state.leads[0].url, input.url);
  assert.throws(() => updateFunnel(state, 'track', { ...input, source: 'inbound' }, now), /другим источником/);
  for (const url of ['javascript:alert(1)', 'https://evil.test/projects/5001', 'https://kwork.ru@evil.test/projects/5001',
    'https://user:pass@kwork.ru/projects/5001', 'https://kwork.ru/inbox']) {
    assert.throws(() => updateFunnel(emptyFunnel(), 'track', { ...input, url }, now));
  }
});

test('кнопки ведут один лид до отзыва; чужие и групповые запросы не меняют журнал', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'growth-workflow-'));
  try {
    const store = await new JobStore({ dataDir }).init();
    const requestId = await store.saveProposalRequest(makeFixtureJob(), { userId: 1, chatId: 1 });
    const groupId = await store.saveProposalRequest(makeFixtureJob(), { userId: 1, chatId: -100 });
    const messages = [];
    const bot = new KworkWatcherBot({ config: { dataDir }, store, now: () => Date.parse(now),
      telegramState: { isApproved: (id) => [1, 2].includes(id) },
      client: { call: async () => {}, sendMessage: async (text, options) => messages.push({ text, ...options }) } });
    const press = (stage, extra = {}) => bot.handleIncoming({ callbackId: 'click',
      callbackData: `funnel:${stage}:${requestId}`, fromId: 1, chatId: 1, ...extra });
    await press('track', { fromId: 2, chatId: 2 });
    await press('track', { callbackData: `funnel:track:${groupId}`, chatId: -100 });
    assert.equal(messages.length, 0);
    const cli = (args) => runFunnel([...args, '--account=1', `--data-dir=${dataDir}`], { now });
    assert.equal((await cli(['status'])).leads.length, 0);
    await cli(['balance', '--remaining=23', '--limit=30', '--resets=2026-12-17']);
    await press('track'); await press('track');
    let state = await cli(['status']);
    assert.equal(state.leads.length, 1);
    assert.equal(state.balance.estimatedRemaining, 23);
    assert.deepEqual(messages.at(-1).replyMarkup.inline_keyboard.map(([button]) => button.text),
      ['Отметить: черновик готов', 'Отметить: отклик отправлен']);
    await press('drafted'); await press('sent'); await press('sent');
    assert.equal((await cli(['status'])).balance.estimatedRemaining, 22);
    await press('drafted');
    assert.match(messages.at(-1).text, /Журнал не изменён/);
    for (const stage of ['ordered', 'completed', 'reviewed']) await press(stage);
    state = await cli(['status']);
    assert.equal(state.leads[0].stage, 'reviewed');
    assert.equal(state.leads[0].history.length, 6);
    assert.equal(state.exchange.reached.replied, 0);
    assert.equal(state.balance.estimatedRemaining, 22);
    assert.deepEqual(messages.at(-1).replyMarkup.inline_keyboard, []);
    assert.match(messages.at(-1).text, /не отправляются/);
    const file = join(dataDir, 'funnel/1.json');
    const before = await readFile(file, 'utf8');
    const report = await dispatchFunnel(['report', '2026-12-04', '2026-12-04'], { dataDir, userId: 1, now });
    assert.match(report, /Заказы: 1\/1 \(100%\)/);
    assert.equal(await readFile(file, 'utf8'), before, 'отчёт ничего не записывает');
    assert.equal((await runFunnel(['status', '--account=2', `--data-dir=${dataDir}`], { now })).leads.length, 0);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('актуальный шаблон проходит проверку загрузки, содержит девять кейсов без коммерческих ярлыков', async () => {
  const raw = await readFile(new URL('../config/performer-profile.json', import.meta.url), 'utf8');
  const result = new ProfileStore().parse(raw);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.profile.portfolio.length, 10);
  assert.ok(result.profile.portfolio.some((item) => item.demo_url === 'https://phil-cody.github.io/kotel/'));
  assert.doesNotMatch(raw, /Демонстрационный|демонстрационный|коммерческий/);
  assert.match(result.profile.portfolio.find((item) => /RE:FORM/.test(item.name)).description, /локально/);
});

test('длинный отчёт помещается в Telegram, причины показываются буквально без HTML', async () => {
  let state = emptyFunnel();
  for (const source of ['exchange', 'inbound']) {
    for (let i = 0; i < 10; i += 1) {
      const id = `${source}-${i}`.padEnd(100, 'x');
      state = updateFunnel(state, 'add', { id, source, title: 'Сайт' }, now);
      if (source === 'exchange') state = updateFunnel(state, 'stage', { id, stage: 'sent' }, now);
      state = updateFunnel(state, 'stage', { id, stage: 'lost', note: '<нет ответа>&'.repeat(35) }, now);
    }
  }
  const report = reportFunnel(state, { from: '2026-12-01', to: '2026-12-04' }, now);
  const text = formatFunnelReport(report);
  assert.ok(text.length < 4096, `Длина сообщения: ${text.length}`);
  assert.match(text, /Ещё причин потерь: 7/);
  assert.equal(report.exchange.lossReasons.length, 10, 'CLI сохраняет полный список');
  const dataDir = await mkdtemp(join(tmpdir(), 'growth-literal-'));
  try {
    await runFunnel(['add', '--account=1', `--data-dir=${dataDir}`, '--id=1', '--title=Сайт'], { now });
    await runFunnel(['stage', '--account=1', `--data-dir=${dataDir}`, '--id=1', '--stage=lost', '--note=<нет ответа>&'], { now });
    const result = await dispatchCommand('/funnel report 2026-12-01 2026-12-04', {
      config: { dataDir }, telegramState: { isApproved: () => true }, fromUserId: 1, fromChatId: 1
    });
    assert.equal(result.replyOptions.parseMode, null);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
