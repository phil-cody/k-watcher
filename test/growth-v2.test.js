import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeReport } from '../src/analysis/compose-analysis.js';
import { buildPrompt } from '../src/analysis/model-adapter.js';
import { buildDashboardHtml } from '../src/dashboard/server.js';
import { dispatchFunnel } from '../src/telegram/funnel-command.js';
import { dispatchCommand } from '../src/bot/kwork-watcher-bot.js';
import { makeFixtureJob, makeFixtureProfile } from './helpers/text-fixtures.js';

const samples=[
 ['Правки сайта Тильды','Добавить страницу акции, ссылки в меню и пункты формы.',1000,3000,'Tilda'],
 ['Замена документов WordPress','Заменить файлы через админку.',500,1500,'WordPress'],
 ['Вёрстка и Битрикс','Сверстать макет и подключить управление контентом в Битрикс. CRM делает заказчик.',60000,180000,'Битрикс'],
 ['500 товаров WordPress','Добавить вручную 500 карточек товаров. Автоматизация не подходит.',5000,5000,'WordPress']
];

test('панель не выдаёт архивный вердикт и старый минимум за актуальную рекомендацию',()=>{
 const html=buildDashboardHtml({profile:{headline:'<Сайты>',pricing:{minimum_project_price:777777,currency:'RUB'},portfolio:[]},recent:[{title:'<Задача>',payload:{verdict:'не подходит',notified:true}}]});
 assert.match(html,/Архивный разбор/);
 assert.doesNotMatch(html,/не подходит|777777|Рекомендация/);
 assert.match(html,/&lt;Задача&gt;/);
});

test('старые ограничения профиля не возвращаются через контекст модели',async()=>{
 const job=makeFixtureJob({title:'CMS',description:'Доработать сайт'});
 const profile=makeFixtureProfile({headline:'stale-headline',skills:['stale-skill'],services:['stale-service'],excluded_work:['stale-exclusion'],pricing:{minimum_project_price:777777},experience_summary:'stale-experience',notes:['stale-note'],availability:{deadline_note:'stale-deadline'},portfolio:[{name:'Подтверждённая работа',description:'Реальный вклад',stack:['HTML']}]});
 const analysis=await analyzeReport(job,profile);
 for(const mode of ['report','proposal']){
  const prompt=buildPrompt(job,analysis,profile,{mode});
  assert.doesNotMatch(prompt,/stale-|777777/);
  assert.match(prompt,/Подтверждённая работа/);
 }
});
test('сценарии выборки разбираются независимо от старых ограничений и кейсов',async()=>{
 for(const [title,description,min,max,platform] of samples){
  const result=await analyzeReport(makeFixtureJob({title,description,budget:{min,max,currency:'RUB',text:`${min} ₽`},offersCount:300}),makeFixtureProfile({portfolio:[],excluded_work:['CMS','Битрикс'],matching_preferences:{negative_keywords:['WordPress','Tilda']}}));
  assert.equal(result.analysisVersion,2);
  assert.equal(result.pricing.known,false);
  assert.equal(result.budget.desired,min);assert.equal(result.budget.maximum,max);
  assert.ok(result.platforms.includes(platform));
  assert.equal(result.verdict,'Требуется ручной разбор');
 }
 const plain=await analyzeReport(makeFixtureJob({description:'Сверстать страницу без CMS. Backend не требуется.'}),makeFixtureProfile());
 assert.equal(plain.workTypes.some(x=>x.id==='cms'),false);
});

test('команда журнала сохраняет этапы и баланс раздельно по пользователям',async()=>{
 const dataDir=await mkdtemp(join(tmpdir(),'growth-command-'));
 const opts={dataDir,userId:111,now:'2026-12-02T10:00:00Z'};
 try{
  await dispatchFunnel(['balance','23','30','2026-12-17'],opts);
  await dispatchFunnel(['add','123','Сайт'],opts);
  let text=await dispatchFunnel(['stage','123','drafted'],opts);assert.match(text,/23 из 30/);
  text=await dispatchFunnel(['stage','123','sent'],opts);assert.match(text,/22 из 30/);
  assert.match(await dispatchFunnel(['status'],{...opts,userId:222}),/Остаток неизвестен/);
  assert.match(text,/ничего на Kwork не отправляется/);
 }finally{await rm(dataDir,{recursive:true,force:true});}
});

test('журнал бота недоступен чужому пользователю и в групповом чате',async()=>{
 const telegramState={isApproved:id=>id===111};
 for(const [fromUserId,fromChatId] of [[222,222],[111,-100]]){
  const result=await dispatchCommand('/funnel',{config:{dataDir:'/not-used'},telegramState,fromUserId,fromChatId});
  assert.equal(result.action,null);assert.match(result.reply,/личном чате/);
 }
});
