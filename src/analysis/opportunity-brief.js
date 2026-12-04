/** Разбор требований без рейтинга пригодности, вероятности заказа и автоматического отказа. */
import { createTexts } from '../texts/texts.js';

const PLATFORMS = [
  ['WordPress', /wordpress|вордпресс/iu], ['Tilda', /tilda|тильд[а-яё]*/iu],
  ['Битрикс', /bitrix|битрикс[а-яё0-9]*/iu], ['MODX', /modx/iu], ['OpenCart', /opencart/iu]
];
const TYPES = [
  ['content', /наполн|карточ[а-яё]*\s+товар|замен[а-яё]*\s+(?:несколько\s+)?(?:файл|документ)|добав[а-яё]*\s+товар/iu],
  ['layout', /в[её]рст|сверста|figma|макет|адаптив|отступ|css/iu],
  ['cms', /wordpress|вордпресс|tilda|тильд[а-яё]*|битрикс|bitrix|modx|cms|админк|панел[а-яё]*\s+управлен/iu],
  ['diagnostics', /ошиб|не\s+работ|перестал|восстанов|сбой|обнов[а-яё]*\s+модул/iu],
  ['support', /поддержк|сопровожден|администрирован/iu],
  ['integration', /интеграц|api|crm|кросспост|автопубликац|n8n|make|плат[её]ж|авторизац/iu],
  ['website', /сайт|лендинг|каталог|web|веб/iu]
];

function requested(pattern, text) {
  return [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].some((match) => {
    const before = text.slice(Math.max(0, match.index - 30), match.index);
    const after = text.slice(match.index + match[0].length);
    return !/(?:без|нет|no)\s*$/iu.test(before) && !/^\s*[-—–]?\s*не\s+(?:нуж|требу|предусмотр)/iu.test(after);
  });
}

export function buildOpportunityBrief(job, profile, { texts = null } = {}) {
  const tx = texts ?? createTexts({ rootDir: process.cwd() });
  const t = (key, values) => tx.t(`brief.${key}`, values);
  const source = [job.title, job.description].filter(Boolean).join('\n');
  const platforms = PLATFORMS.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
  const workTypes = TYPES.filter(([, pattern]) => requested(pattern, source)).map(([id]) => ({ id, label: t(id) }));
  const desired = job.budget?.desiredAmount ?? job.budget?.min ?? null;
  const maximum = job.budget?.acceptableAmount ?? job.budget?.max ?? null;
  const budget = { desired, maximum, currency: job.budget?.currency ?? null, text: job.budget?.text ?? null };
  const unknown = [t('listOnly'), t('acceptanceUnknown'), t('availabilityUnknown')];
  if (!job.description) unknown.push(t('descriptionAbsent'));
  if (!job.budget) unknown.push(t('budgetAbsent'));
  if (maximum !== null && maximum !== desired) unknown.push(t('maximumNotAgreed'));
  const questions = [t('scopeQuestion'), t('acceptanceQuestion')];
  if (workTypes.some(({ id }) => id === 'cms')) questions.unshift(t('cmsQuestion'));
  const mentionsForm = /(?:^|[^\p{L}])(?:форм(?:а|ы|у|е|ой|ами|ах)|заявк[а-яё]*)(?=$|[^\p{L}])/iu.test(source);
  const onlineFormContext = workTypes.some(({ id }) => ['website', 'cms', 'integration'].includes(id)) || /html|форм[а-яё]*\s+(?:заяв|обратн|заказ)|отправ[а-яё]*\s+(?:заяв|форм)/iu.test(source);
  if (mentionsForm && onlineFormContext) questions.unshift(t('formQuestion'));
  if (workTypes.some(({ id }) => id === 'integration')) questions.unshift(t('integrationQuestion'));
  if (/\d+\s*(?:карточ|товар|страниц)/iu.test(source)) questions.unshift(t('volumeQuestion'));
  const facts = ['title', 'url', 'description'].map((field) => ({ field, value: job[field] ?? null, source: t('cardSource') }));
  return {
    analysisVersion: 2, verdict: t('manualReview'), verdictLabel: t('manualReview'),
    preliminary: false, provider: 'requirements', workTypes, platforms, budget, facts,
    // Старые исключения, минимум цены, ключевые слова и отсутствие кейса не оценивают заказ.
    profileCompleteness: { complete: true, missing: [] },
    inferences: { positive: workTypes.map(({ label }) => label), negative: [], summary: t('manualReview') },
    risks: [], unknown, questions: [...new Set(questions)].slice(0, 4),
    pricing: { known: false, text: t('priceUnknown'), warnings: [] },
    estimate: { known: false, text: t('deadlineUnknown') },
    assumptions: [t('listOnly')], matchedKeywords: [], excludedWork: [], negativeKeywords: [],
    texts: tx
  };
}

export function buildOpportunityDraft(job, analysis) {
  const t = (key, values) => analysis.texts.t(`brief.${key}`, values);
  const questions = analysis.questions.slice(0, 2).map((question, i) => `${i + 1}. ${question}`);
  return [t('greeting'), '', t('draftContext', { title: job.title ?? t('untitled') }), '',
    ...questions, '', t('draftNextStep'), '', t('draftFooter')].join('\n');
}
