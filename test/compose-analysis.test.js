import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeReport, generateProposal } from '../src/analysis/compose-analysis.js';
import { renderJobMessage } from '../src/telegram/format.js';
import { makeFixtureJob, makeFixtureProfile } from './helpers/text-fixtures.js';

const profile = makeFixtureProfile({ excluded_work: ['CMS', 'backend'], pricing: {minimum_project_price: 2000, hourly_rate: 700}, portfolio: [] });

test('CMS, низкий бюджет, конкуренция и отсутствие кейса не дают автоматического отказа', async () => {
  const job = makeFixtureJob({title:'Правки сайта Тильды', description:'Настроить форму и CMS', offersCount:300, budget:{min:500,max:1500,currency:'RUB',text:'500 ₽'}});
  const result = await analyzeReport(job, profile);
  assert.equal(result.analysisVersion, 2);
  assert.equal(result.verdict, 'Требуется ручной разбор');
  assert.deepEqual(result.platforms, ['Tilda']);
  assert.equal(result.rate.known, false);
  assert.equal(result.pricing.known, false);
  assert.deepEqual(result.risks, []);
  assert.ok(result.questions.some(q=>/CMS/.test(q)));
  const message = renderJobMessage(job,result);
  assert.match(message,/Допустимый максимум/);
  assert.doesNotMatch(message,/не подходит|ниже минимальной|Стоимость: 1400|Рекомендация:/);
});

test('модель дополняет вопросы, но её вердикт не определяет пригодность и не меняет факты', async () => {
  const job=makeFixtureJob();
  const result=await analyzeReport(job,profile,{modelAdapter:{shouldEnrich:()=>true,enrich:async()=>({verdict:'не подходит',summary:'Нужна структура сайта',questions:['Какая CMS?'],conditions:['Утвердить страницы'],notes:[]})}});
  assert.equal(result.verdict,'Требуется ручной разбор');
  assert.equal(result.facts.find(f=>f.field==='title').value,job.title);
  assert.deepEqual(result.questions,['Какая CMS?']);
  assert.equal(result.modelUsed,true);
  assert.equal(result.draft,null);
});

test('офлайн-черновик не переносит прежние ограничения и не обещает неизвестные условия', async () => {
  const text=await generateProposal(makeFixtureJob({title:'Настроить WordPress',description:'CMS и форма'}),profile);
  assert.match(text,/Здравствуйте/);
  assert.match(text,/На Kwork не отправлен/);
  assert.doesNotMatch(text,/Без backend|CMS — на стороне заказчика|Макет посмотрел|700|2 000|приступить сразу/);
});

test('пустой ответ внешней модели уступает офлайн-черновику и для backend-задачи', async () => {
  let calls=0;
  const modelAdapter={available:true,provider:'openai-compatible',enrich:async()=>{calls++;return null;}};
  const text=await generateProposal(makeFixtureJob({title:'Backend API',description:'Нужен backend и API'}),profile,{modelAdapter});
  assert.equal(calls,1);
  assert.match(text,/Черновик для ручной проверки/);
});
