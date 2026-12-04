import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emptyFunnel, updateFunnel, summarizeFunnel, runFunnel } from '../src/funnel.js';

const now = '2026-12-02T10:00:00.000Z';
const apply = (state, action, input) => updateFunnel(state, action, input, now);
const snapshot = (state = emptyFunnel()) => apply(state, 'balance', {
  limit: '30', remaining: '23', resets: '2026-12-17'
});
const add = (state, id = '1', source = 'exchange') => apply(state, 'add', { id, title: 'Вёрстка', source });
const stage = (state, value, id = '1', note) => apply(state, 'stage', { id, stage: value, note });

test('черновик не тратит коннект; фактическая отправка учитывается ровно один раз', () => {
  const initial = add(snapshot());
  const draft = stage(initial, 'drafted');
  assert.equal(summarizeFunnel(draft, now).balance.estimatedRemaining, 23);
  const sent = stage(draft, 'sent');
  assert.equal(summarizeFunnel(sent, now).balance.estimatedRemaining, 22);
  assert.deepEqual(stage(sent, 'sent'), sent);
  assert.equal(initial.leads[0].stage, 'selected', 'входное состояние не мутируется');
});

test('входящие не расходуют коннекты, пропущенный ответ не выдумывается', () => {
  let state = add(snapshot(), 'in-1', 'inbound');
  state = stage(state, 'ordered', 'in-1');
  state = stage(state, 'completed', 'in-1');
  const report = summarizeFunnel(state, now);
  assert.equal(report.balance.estimatedRemaining, 23);
  assert.equal(report.inbound.reached.completed, 1);
  assert.equal(report.inbound.reached.replied, 0);
  assert.equal(report.inbound.reached.reviewed, 0);
  assert.throws(() => stage(add(snapshot(), '2', 'inbound'), 'sent', '2'), /не расходует/);
});

test('заказ из биржи требует отметки отправки; отзыв требует завершения', () => {
  const state = add(snapshot());
  assert.throws(() => stage(state, 'ordered'), /отправленный отклик/);
  assert.throws(() => stage(state, 'reviewed'), /Недопустимый переход/);
  let result = stage(stage(state, 'sent'), 'ordered');
  result = stage(stage(result, 'completed'), 'reviewed');
  assert.equal(summarizeFunnel(result, now).exchange.reached.reviewed, 1);
  assert.throws(() => stage(result, 'sent'), /Недопустимый переход/);
});

test('причина потери обязательна; потеря не возвращает коннект', () => {
  const sent = stage(add(snapshot()), 'sent');
  assert.throws(() => stage(sent, 'lost'), /причину/);
  const lost = stage(sent, 'lost', '1', 'Выбран другой исполнитель');
  const report = summarizeFunnel(lost, now);
  assert.equal(report.exchange.reached.sent, 1);
  assert.equal(report.exchange.reached.lost, 1);
  assert.equal(report.balance.estimatedRemaining, 22);
});

test('баланс сверяется с сайтом, автоматически не пополняется и сохраняет историю', () => {
  const sent = stage(add(snapshot()), 'sent');
  const refreshed = snapshot(sent);
  assert.equal(summarizeFunnel(refreshed, now).balance.estimatedRemaining, 23);
  assert.equal(refreshed.leads.length, 1);
  const stale = summarizeFunnel(sent, '2026-12-16T21:00:00Z');
  assert.equal(stale.balance.needsRefresh, true, 'полночь даты пополнения в указанном поясе');
  assert.equal(stale.balance.estimatedRemaining, null);
  assert.equal(summarizeFunnel(emptyFunnel(), now).balance, null);
});

test('расход сверх остатка показывается, факт отправки не скрывается', () => {
  let state = apply(emptyFunnel(), 'balance', { limit: '30', remaining: '0', resets: '2026-12-17' });
  state = stage(add(state), 'sent');
  assert.equal(summarizeFunnel(state, now).balance.estimatedRemaining, -1);
});

test('ошибочные данные и дубликаты отклоняются', () => {
  const state = add(snapshot());
  assert.throws(() => add(state), /уже есть/);
  assert.throws(() => add(state, '2', 'other'), /Источник/);
  assert.throws(() => stage(state, 'bad'), /Этап/);
  assert.throws(() => apply(state, 'balance', { limit: '30', remaining: '31', resets: '2026-12-17' }), /остаток/);
  for (const resets of ['2026-02-30', '2026-12-02', 'tomorrow']) {
    assert.throws(() => apply(state, 'balance', { limit: '30', remaining: '23', resets }), /Дата/);
  }
});

test('CLI сохраняет данные раздельно по аккаунтам и переживает повторное чтение', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'funnel-'));
  const run = (args) => runFunnel(args, { cwd, now });
  try {
    await run(['balance', '--account=a', '--limit=30', '--remaining=23', '--resets=2026-12-17']);
    await run(['add', '--account=a', '--id=1', '--title=Вёрстка']);
    await run(['stage', '--account=a', '--id=1', '--stage=sent']);
    const saved = await run(['status', '--account=a']);
    assert.equal(saved.balance.estimatedRemaining, 22);
    assert.equal((await run(['status', '--account=b'])).exchange.leads, 0);
    await assert.rejects(run(['status', '--account=../escape']), /account/);
    await assert.rejects(run(['status', '--account=a', '--unknown=1']));
    const file = join(cwd, 'data/funnel/a.json');
    const before = await readFile(file, 'utf8');
    await mkdir(`${file}.lock`);
    await assert.rejects(run(['stage', '--account=a', '--id=1', '--stage=replied']), /занят/);
    assert.equal(await readFile(file, 'utf8'), before, 'конкурентная запись не затирает журнал');
    await rm(`${file}.lock`, { recursive: true });
    await writeFile(file, 'broken JSON');
    await assert.rejects(run(['add', '--account=a', '--id=2', '--title=Другое']));
    assert.equal(await readFile(file, 'utf8'), 'broken JSON', 'повреждённый журнал не обнуляется');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
