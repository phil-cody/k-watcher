import { createTexts } from '../texts/texts.js';
import { buildOpportunityBrief, buildOpportunityDraft } from './opportunity-brief.js';

export async function analyzeReport(job, profile, { modelAdapter = null, config = {}, texts = null } = {}) {
  // Тексты создаются один раз на процесс и переиспользуются всеми слоями.
  const textsObject = texts ?? createTexts({ rootDir: config.rootDir ?? process.cwd() });
  const analysis = buildOpportunityBrief(job, profile, { texts: textsObject });

  const rate = { known: false };
  let modelNotes = null;
  if (modelAdapter) {
    // Адаптер сам проверяет доступность, интервал и квоту провайдера.
    const shouldEnrich =
      typeof modelAdapter.shouldEnrich !== 'function' || modelAdapter.shouldEnrich(job, analysis);
    const enrichment = shouldEnrich ? await modelAdapter.enrich(job, { ...analysis, rate }, profile, { mode: 'report' }) : null;
    if (enrichment) {
      modelNotes = {
        provider: enrichment.provider,
        summary: enrichment.summary,
        notes: enrichment.notes,
        questions: enrichment.questions,
        conditions: enrichment.conditions,
        verdict: enrichment.verdict
      };
      // Ответ модели не меняет факты и не становится вердиктом о пригодности.
      // Вопросы заказчику и предварительные условия модель составляет сама.
      if (enrichment.questions?.length > 0) analysis.questions = enrichment.questions;
      if (enrichment.conditions?.length > 0) analysis.conditions = enrichment.conditions;
      analysis.inferences.modelSummary = enrichment.summary;
      analysis.inferences.modelNotes = enrichment.notes;
    }
  }

  const analysisWithRate = { ...analysis, rate };

  return {
    ...analysisWithRate,
    draft: null,
    texts: textsObject,
    modelNotes,
    modelUsed: Boolean(modelNotes),
    // Явное разделение источников для сообщения и логов.
    sections: {
      facts: analysis.facts,
      inferences: analysis.inferences,
      unknown: analysis.unknown,
      factsSource: textsObject.t('analysis.sources.factsCard'),
      inferencesSource: modelNotes
        ? textsObject.t('analysis.sources.inferencesWithModel', { provider: modelNotes.provider })
        : textsObject.t('analysis.sources.inferencesHeuristic')
    }
  };
}

export async function generateProposal(job, profile, { modelAdapter, texts } = {}) {
  const analysis = await analyzeReport(job, profile, { texts });
  const result = modelAdapter?.available && modelAdapter.provider !== 'heuristic'
    ? await modelAdapter.enrich(job, analysis, profile, { mode: 'proposal' })
    : null;
  return result?.draft || buildOpportunityDraft(job, analysis);
}
