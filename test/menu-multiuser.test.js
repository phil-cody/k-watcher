import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { KworkWatcherBot, buildTelegramCommands, dispatchCommand } from '../src/bot/kwork-watcher-bot.js';
import { MENU_ACTIONS } from '../src/telegram/command-menu.js';
import { TelegramState } from '../src/telegram/state.js';
import { TelegramClient } from '../src/telegram/client.js';
import { ProfileStore } from '../src/storage/profile-store.js';
import { JobStore } from '../src/storage/job-store.js';
import { CategoryPreferences, createCategoryCatalog } from '../src/storage/category-store.js';
import { KworkListingParser } from '../src/parser/job-parser.js';
import { createCycleRunner } from '../src/scheduler/cycle.js';
import { createTexts } from '../src/texts/texts.js';
import { analyzeReport } from '../src/analysis/compose-analysis.js';
import { buildPrompt } from '../src/analysis/model-adapter.js';

const rootDir = resolve(import.meta.dirname, '..');
const texts = createTexts({ rootDir });
const fullCatalog = JSON.parse(await readFile(resolve(rootDir, 'config/categories.json'), 'utf8'));
const catalog = createCategoryCatalog({}, { fullCatalog });
const profile = (name) => ({ profile_version: 3, headline: name, skills: [name], portfolio: [], services: [name] });

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'kwork-menu-multi-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('все составные действия доступны в допустимом меню Telegram с подсказками', () => {
  const general = buildTelegramCommands({ texts });
  const owner = buildTelegramCommands({ texts, owner: true });
  for (const menu of [general, owner]) {
    assert.ok(menu.length <= 100);
    assert.equal(new Set(menu.map(item => item.command)).size, menu.length);
    for (const entry of menu) {
      assert.match(entry.command, /^[a-z0-9_]{1,32}$/);
      assert.ok(entry.description.length >= 1 && entry.description.length <= 256);
    }
  }
  for (const alias of Object.keys(MENU_ACTIONS)) assert.ok(general.some(entry => entry.command === alias), alias);
  for (const name of ['pause', 'resume', 'users', 'usage']) {
    assert.ok(!general.some(item => item.command === name));
    assert.ok(owner.some(item => item.command === name));
  }
});

test('меню выполняет действия и собирает параметры отдельно для каждого пользователя', () => withDir(async dir => {
  const state = await new TelegramState({ dataDir: dir, ownerId: 111 }).init();
  for (const id of [111, 222]) { state.rememberUser({ userId: id, chatId: id }); state.approveUser(id); }
  const categories = new CategoryPreferences({ dataDir: dir, catalog });
  const profiles = new ProfileStore({ dataDir: dir });
  const sent = [], documents = [];
  let now = Date.now();
  const bot = new KworkWatcherBot({ config: { rootDir, dataDir: dir }, telegramState: state, profiles,
    categories, categoryCatalog: catalog, texts, now: () => now,
    profileTemplate: { text: JSON.stringify({ ...profile('OWNER'), portfolio: [{ name: 'OWNER CASE' }] }) },
    client: { chatId: 111, sendMessage: async (text, options) => { sent.push({ text, options }); },
      sendDocument: async item => { documents.push(item); } }
  });
  const input = (id, text) => bot.handleIncoming({ fromId: id, chatId: id, text });
  for (const [alias, action] of Object.entries(MENU_ACTIONS)) {
    if (!action.prompt) continue;
    const result = await input(111, `/${alias}`);
    assert.equal(result.action, 'command-input', alias);
    assert.match(sent.at(-1).text, /\/cancel/);
    await input(111, '/cancel');
  }
  await input(111, '/categories_select');
  await input(222, '/categories_select');
  await input(222, '79');
  await input(111, '37,38');
  assert.deepEqual(await categories.get(111), [37, 38]);
  assert.deepEqual(await categories.get(222), [79]);
  await input(222, '/categories_all');
  assert.equal(await categories.get(222), 'all');
  await input(222, '/categories_search');
  await input(222, 'дизайн');
  assert.match(sent.at(-1).text, /Дизайн/);
  for (const id of [111, 222]) {
    await input(id, '/funnel_add');
    await input(id, `1234567 Задача пользователя ${id}`);
  }
  await input(111, '/funnel_sent');
  await input(111, '1234567');
  const first = JSON.parse(await readFile(join(dir, 'funnel/111.json'), 'utf8'));
  const second = JSON.parse(await readFile(join(dir, 'funnel/222.json'), 'utf8'));
  assert.equal(first.leads[0].stage, 'sent');
  assert.equal(second.leads[0].stage, 'selected');
  await input(111, '/funnel_report');
  await input(111, `2000-01-01 ${new Date().toISOString().slice(0, 10)} Asia/Ho_Chi_Minh`);
  assert.match(sent.at(-1).text, /Биржа: группа по дате отправки/);
  await input(222, '/profile_template');
  const publicProfile = JSON.parse(documents.at(-1).content);
  assert.equal(publicProfile.profile_version, 3);
  assert.deepEqual(publicProfile.portfolio, []);
  assert.doesNotMatch(documents.at(-1).content, /OWNER/);
  await profiles.save(111, { ...profile('OWNER'), portfolio: [{ name: 'OWN SAVED CASE' }] });
  await input(111, '/profile_template');
  assert.match(documents.at(-1).content, /OWN SAVED CASE/);
  await input(222, '/profile_template');
  assert.doesNotMatch(documents.at(-1).content, /OWN SAVED CASE/);
  await input(222, '/profile_upload');
  assert.equal(bot.isWaitingForProfile(222), true);
  await input(222, '/cancel');
  assert.equal(bot.isWaitingForProfile(222), false);
  await input(222, '/categories_select');
  now += 300001;
  await input(222, '37');
  assert.match(sent.at(-1).text, /истекло/);
  assert.equal(await categories.get(222), 'all');
}));

test('обычный пользователь не управляет общим опросом, группы не меняют личные чаты', () => withDir(async dir => {
  const state = await new TelegramState({ dataDir: dir, ownerId: 111 }).init();
  state.approveUser(222); state.rememberUser({ userId: 222, chatId: 222 });
  let changed = 0;
  for (const command of ['/pause', '/resume']) {
    const result = await dispatchCommand(command, { config: { rootDir }, texts, telegramState: state, fromUserId: 222,
      scheduler: { pause: () => changed++, resume: () => changed++ } });
    assert.match(result.reply, /владельцу/);
  }
  assert.equal(changed, 0);
  const updates = [{ update_id: 1, message: { from: { id: 222 }, chat: { id: -999 }, text: '/start' } }];
  const client = new TelegramClient({ token: 'test-token', telegramState: state,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: updates }) }) });
  const result = await client.pollOnce({ timeoutSeconds: 0 });
  assert.deepEqual(result.messages, []);
  assert.equal(state.chatIdOf(222), 222);
  const empty = new TelegramState({ dataDir: dir });
  assert.equal(empty.primaryUserId, null);
  empty.rememberUser({ userId: 333, chatId: 333 });
  assert.equal(empty.primaryUserId, 333);
  empty.approveUser(444);
  assert.deepEqual(empty.recipientChatIds, [], 'чужой пользователь не наследует основной чат');
}));

function listing(wants) {
  return `<html><h1>Биржа проектов</h1><script>window.__INITIAL_STATE__ = ${JSON.stringify({ projects: { page: 'projects', wants } })};</script></html>`;
}

const makeWant = (category, index) => ({ id: 9000000 + index, name: `Работа ${category.name}`, description: 'Нужен согласованный результат по предоставленным материалам.',
  category_id: String(category.id), categoryLinksIdRu: category.id, status: 'active', isWantActive: true,
  priceLimit: '5000.00', possiblePriceLimit: 5000, isHigherPrice: false, files: [], lang: 'ru' });

test('все 54 категории, неизвестный будущий ID, all и новые пользователи доставляются независимо', () => withDir(async dir => {
  const matrix = [...fullCatalog.categories, { id: 999999, name: 'Будущая категория' }];
  const wants = matrix.map(makeWant);
  const profiles = new ProfileStore({ dataDir: dir });
  const categories = new CategoryPreferences({ dataDir: dir, catalog });
  const recipients = [{ userId: 900, chatId: 900 }];
  await profiles.save(900, profile('Разные услуги'));
  await categories.set(900, 'all');
  for (let index = 0; index < matrix.length; index++) {
    const id = 1000 + index;
    recipients.push({ userId: id, chatId: id });
    await profiles.save(id, profile(matrix[index].name));
    await categories.set(id, [matrix[index].id]);
  }
  const store = await new JobStore({ dataDir: dir }).init();
  const sent = [], urls = [];
  const options = { store, profiles, categories, recipients: () => recipients, categoryCatalog: catalog, texts,
    parser: new KworkListingParser({}), config: { rootDir, source: { baseUrl: 'https://kwork.ru' } },
    source: { fetchPage: async url => {
      urls.push(url);
      const id = Number(new URL(url).searchParams.get('c'));
      return { html: listing(id ? wants.filter(want => Number(want.category_id) === id) : wants) };
    } },
    notifier: { sendMessage: async (text, options) => { sent.push({ text, ...options }); } }
  };
  let runner = createCycleRunner(options);
  const first = await runner.runOnce();
  assert.equal(fullCatalog.categories.length, 54);
  assert.equal(first.sent, matrix.length * 2);
  assert.equal(sent.filter(item => item.chatId === 900).length, matrix.length);
  for (let index = 0; index < matrix.length; index++) {
    const received = sent.filter(item => item.chatId === 1000 + index);
    assert.equal(received.length, 1, matrix[index].name);
    assert.ok(urls.includes(`https://kwork.ru/projects?c=${matrix[index].id}`));
    const request = await store.readProposalRequest(received[0].replyMarkup.inline_keyboard[0][0].callback_data.slice('proposal:'.length));
    assert.equal(request.job.kworkCategoryId, matrix[index].id);
    assert.equal(request.userId, 1000 + index);
  }
  assert.equal((await runner.runOnce()).sent, 0);
  // The job is already in the shared listing index; a late user still receives it.
  recipients.push({ userId: 2000, chatId: 2000 });
  await profiles.save(2000, profile('Новый исполнитель'));
  await categories.set(2000, [matrix[0].id]);
  assert.equal((await runner.runOnce()).sent, 1);
  assert.equal(sent.at(-1).chatId, 2000);
  await categories.set(2000, [matrix[1].id]);
  assert.equal((await runner.runOnce()).sent, 1);
  // A restart keeps each user's receipts and does not replay the listing.
  runner = createCycleRunner({ ...options, store: await new JobStore({ dataDir: dir }).init() });
  assert.equal((await runner.runOnce()).sent, 0);
  for (const category of matrix) {
    const job = { title: `Работа ${category.name}`, description: 'Результат по материалам.', kworkCategoryId: category.id };
    const analysis = await analyzeReport(job, profile(category.name), { texts });
    assert.equal(analysis.verdict, 'Требуется ручной разбор');
    assert.doesNotMatch(analysis.questions.join(' '), /страницы|CMS|формы/);
    const prompt = buildPrompt(job, analysis, profile(category.name), { texts, mode: 'proposal' });
    const context = JSON.parse(prompt.split('Контекст исполнителя: ')[1]);
    assert.deepEqual(context.skills, [category.name]);
    assert.deepEqual(context.services, [category.name]);
  }
}));

test('исторические доставки мигрируют без очистки индекса и без присвоения их новым людям', () => withDir(async dir => {
  let store = await new JobStore({ dataDir: dir }).init();
  const job = { id: '42', title: 'Старый проект', url: 'https://kwork.ru/projects/42', dedupKey: 'stable-id:42' };
  await store.record(job);
  await store.appendMessageLog({ userId: 111, jobId: '42', url: job.url, notified: true });
  await rm(store.paths.deliveries);
  store = await new JobStore({ dataDir: dir }).init();
  assert.equal(store.isProcessed(job).isDuplicate, true);
  assert.equal(store.isNotified(job, 111), true);
  assert.equal(store.isNotified(job, 222), false);
  await writeFile(store.paths.deliveries, '{broken');
  await assert.rejects(() => new JobStore({ dataDir: dir }).init());
  assert.equal(await readFile(store.paths.deliveries, 'utf8'), '{broken');
}));

test('не-web задачи не получают вопросов об отправке форм из-за слова формат', async () => {
  for (const description of ['Свести аудио в формате WAV', 'Перевести договор, сохранить формат PDF', 'Подготовить макет логотипа в Figma', 'Ведение рекламной кампании', 'Подготовить форму договора']) {
    const analysis = await analyzeReport({ title: description, description }, profile('Услуга'), { texts });
    assert.equal(analysis.verdict, 'Требуется ручной разбор');
    assert.doesNotMatch(analysis.questions.join(' '), /CMS|заявки|обработк[аи] формы/);
  }
  const web = await analyzeReport({ title: 'WordPress: форма не отправляет заявки', description: 'Нужно исправить отправку формы' }, profile('Поддержка'), { texts });
  assert.ok(web.questions.some(question => question.includes('Куда должны приходить заявки')));
});

test('сбой доставки одному человеку не дублирует другого и не теряет проект после загрузки профиля', () => withDir(async dir => {
  const profiles = new ProfileStore({ dataDir: dir });
  for (const id of [111, 222]) await profiles.save(id, profile('Переводы'));
  const recipients = [111, 222, 333].map(id => ({ userId: id, chatId: id }));
  const store = await new JobStore({ dataDir: dir }).init();
  const received = [];
  let failing = true;
  const options = { store, profiles, recipients, texts, config: { rootDir }, parser: new KworkListingParser({}),
    source: { fetchPage: async () => ({ html: listing([makeWant(fullCatalog.categories[0], 0)]) }) },
    notifier: { sendMessage: async (text, { chatId }) => {
      if (chatId === 222 && failing) throw new Error('Temporary delivery failure');
      received.push({ text, chatId });
    } }
  };
  let runner = createCycleRunner(options);
  await runner.runOnce();
  assert.equal(received.filter(item => item.chatId === 111).length, 1);
  assert.equal((await store.readState()).pendingNotifications.length, 1);
  failing = false;
  runner = createCycleRunner({ ...options, store: await new JobStore({ dataDir: dir }).init() });
  await runner.runOnce();
  assert.equal(received.filter(item => item.chatId === 111).length, 1);
  assert.equal(received.filter(item => item.chatId === 222).length, 1);
  await profiles.save(333, profile('Новый переводчик'));
  await runner.runOnce();
  assert.equal(received.filter(item => item.chatId === 333 && item.text.includes('Новое задание')).length, 1);
  assert.equal((await store.readState()).pendingNotifications.length, 0);
  assert.equal(received.filter(item => item.chatId === 111).length, 1);
}));

test('меню владельца обновляет область чата и не удаляет общее меню', () => withDir(async dir => {
  const { publishTelegramCommands, commandsFingerprint } = await import('../src/bot/kwork-watcher-bot.js');
  const state = await new TelegramState({ dataDir: dir, ownerId: 111 }).init();
  const general = buildTelegramCommands({ texts });
  const owner = buildTelegramCommands({ texts, owner: true });
  await state.save({ publishedMenus: { general: commandsFingerprint(general), owner: commandsFingerprint(owner), ownerChatId: 222 } });
  const calls = [];
  const client = { publishCommands: async (commands, options) => calls.push(['publish', options.chatId]),
    deleteCommands: async options => calls.push(['delete', options?.chatId]) };
  await publishTelegramCommands({ client, texts, telegramState: state, ownerChatId: 111 });
  assert.deepEqual(calls, [['publish', 111], ['delete', 222]]);
  assert.equal(state.publishedMenus.ownerChatId, 111);
  calls.length = 0;
  await publishTelegramCommands({ client, texts, telegramState: state, ownerChatId: null });
  assert.deepEqual(calls, [['delete', 111]]);
  assert.ok(state.publishedMenus.general);
}));
