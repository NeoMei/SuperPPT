import { selectedCatalogReference, referenceDirection } from '../generation/style-reference.js';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { PlanBundleSchema, PlanPublicationSchema, type PlanBundle, type WorkflowReply } from './contracts.js';
import { readTask, readTaskJson, writeTaskJson, updateTask, withTaskLock, hash, json } from '../project/task-store.js';
import { compileSlidePrompt } from '../styles/prompt-compiler.js';
import { builtInStyleAssetsRoot, selectStyleVariant } from '../styles/catalog.js';
import type { ResolvedStyle } from '../styles/schemas.js';
import { submissionNote } from '../generation/image-intent.js';
import { styleSelection } from '../styles/selection.js';
import { writeStyleSelectionView } from '../styles/selection-view.js';
import { taskPath } from '../project/task-store.js';
import { readPlanningContext } from '../planning/context.js';
import { buildReviewModel, type ReviewModel } from '../planning/review-model.js';
import { findObsidianVault, markdownFileLink } from '../project/markdown-link.js';
import { loadRemoteStyleAssets, type RemoteStyleAssets } from '../styles/remote-assets.js';
import { chatInteractionEnabled, chatPlanReview } from '../planning/chat-review.js';

export const variantKey = (style: Pick<ResolvedStyle, 'id' | 'level' | 'paletteId'>) => `${style.id}/${style.level}/${style.paletteId}`;
export const samplePrompts = (plan: PlanBundle) => Object.fromEntries(plan.styles.flatMap(style =>
  style.tiers.flatMap(({ level }) => style.palettes.map(palette => {
    const selected = selectStyleVariant(style, { level, paletteId: palette.id });
    return [variantKey(selected), compileSlidePrompt({ spec: plan.slides.find(s => s.slideId === plan.representativeSlideId)!, style: selected }).text];
  }))));
export const selectionPath = (revision: string) => `planning/${revision}/style-selection.html`;
export const reviewModelPath = (revision: string) => `planning/${revision}/review-model.json`;
export const planDetails = (plan: PlanBundle, revision: string, publishedSelectionPath?: string, publishedReviewModelPath?: string) => ({
  chatInteractions: chatInteractionEnabled(process.env) && Boolean(publishedReviewModelPath),
  contentRevision: revision,
  planPath: `planning/${revision}/plan.json`,
  samplePromptsPath: `planning/${revision}/sample-prompts.json`,
  ...(publishedReviewModelPath ? { reviewModelPath: publishedReviewModelPath } : {}),
  planningContext: {
    narrativeSummary: plan.context?.narrativeSummary.trim() || '未提供叙事摘要',
    answers: plan.context?.answers ?? [],
    assumptions: plan.context?.assumptions ?? [],
  },
  submissionNote: submissionNote(plan.brief), referenceDirection,
  selectionOrder: ['styleId', 'level', 'paletteId'],
  previewBase: builtInStyleAssetsRoot(),
  styles: plan.styles.map(({id,name,engine,tiers,palettes,previews}) => ({
    id, name, engine: engine ?? 'image', tiers: tiers.map(({level}) => ({level})),
    palettes: palettes.map(({id,name}) => ({id,name})), previews,
  })),
  selection: styleSelection(plan.styles),
  ...(publishedSelectionPath ? { selectionPath: publishedSelectionPath } : {}),
  samplePromptKey: 'styleId/level/paletteId',
  representativeSlideId: plan.representativeSlideId, references: plan.references,
  callBudget: 1, executor: 'ai-image-to-ppt', output: 'generation',
});
export function renderPlanReview(plan: PlanBundle, selectionAbsolutePath?: string, vaultRoot?: string): string {
  return [`完整方案：${plan.brief.title} · ${plan.brief.targetSlides} 页`, `受众：${plan.brief.audience}；目标：${plan.brief.purpose}`,
    ...plan.outline.slides.map(s => { const detail = plan.slides.find(p => p.slideId === s.id)!; return `${s.order + 1}. ${s.title}：${detail.coreMessage}\n   内容关系：${detail.relationships.join('；')}\n   文字：${detail.requiredText.join('；')}`; }),
    `风格单选：${plan.styles.map(s => s.name).join(' / ')}`,
    selectionAbsolutePath ? `两轮选款页：${markdownFileLink('打开本地 HTML', selectionAbsolutePath, vaultRoot)}` : '',
    '图片可能需要联网加载。选款顺序：风格 → 档位 → 配色；回复确认选款元组即授权生成样页。专业风格使用 HTML，生图预算为 0 次；生图风格预算为 1 次。在现有 plan-review 边界披露确切样页 prompt、预算和输出位置后直接提交样页任务，不另行索要授权。',
  ].join('\n');
}

export async function planReviewReply(root: string, plan: PlanBundle, revision: string, decisionId: string): Promise<WorkflowReply> {
  const path = selectionPath(revision);
  let absolutePath: string | undefined;
  let publishedReviewModelPath: string | undefined;
  try {
    const candidate = await taskPath(root, path);
    if (!(await lstat(candidate)).isFile()) throw new Error('Style selection must be a regular file');
    absolutePath = candidate;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const modelPath = reviewModelPath(revision);
    const candidate = await taskPath(root, modelPath);
    if (!(await lstat(candidate)).isFile()) throw new Error('Plan review model must be a regular file');
    publishedReviewModelPath = modelPath;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const obsidianVaultRoot = await findObsidianVault(root);
  let view: string;
  if (chatInteractionEnabled(process.env) && publishedReviewModelPath) {
    const review = await readTaskJson(root, publishedReviewModelPath) as ReviewModel;
    let remote: RemoteStyleAssets;
    try {
      remote = await loadRemoteStyleAssets(builtInStyleAssetsRoot());
    } catch {
      remote = {};
    }
    view = chatPlanReview(review, styleSelection(plan.styles), remote, absolutePath ? markdownFileLink('详细回看与 HTML 选款', absolutePath) : undefined);
  } else view = renderPlanReview(plan, absolutePath, obsidianVaultRoot);
  const details = planDetails(plan, revision, absolutePath ? path : undefined, publishedReviewModelPath);
  return { kind: 'decision', id: decisionId, stage: 'plan-review', view, details: { ...details, ...(obsidianVaultRoot ? { obsidianVaultRoot } : {}) } };
}
export async function publishPlan(root: string, raw: unknown): Promise<WorkflowReply> {
  return withTaskLock(root, async () => {
    const s = await readTask(root);
    let plan = (s.planPath ? PlanBundleSchema : PlanPublicationSchema).parse(raw);
    plan.outline.slides.sort((a, b) => a.order - b.order);
    if (s.stage !== 'planning' && s.stage !== 'plan-review') throw new Error('Plan cannot be changed at this stage; request a revision first');
    const path = `planning/${s.contentRevision}/plan.json`;
    if (s.planPath) {
      const old = PlanBundleSchema.parse(await readTaskJson(root, s.planPath));
      if (plan.context === undefined && old.context !== undefined) plan = { ...plan, context: old.context };
      if (hash(json(old)) !== hash(json(plan))) throw new Error('Published plan changed; request a revision');
      if (!s.pendingDecision || s.pendingDecision.kind !== 'plan-review') throw new Error('Published plan review decision is missing');
      return planReviewReply(root, plan, s.contentRevision, s.pendingDecision.id);
    }
    if (plan.context === undefined) plan = { ...plan, context: await readPlanningContext(root, s.contentRevision) };
    const decisionId = s.pendingDecision?.kind === 'plan-review' ? s.pendingDecision.id : randomUUID();
    const catalogReferences: NonNullable<Parameters<typeof buildReviewModel>[3]> = {};
    for (const style of plan.styles) for (const tier of style.tiers) for (const palette of style.palettes) {
      const reference = await selectedCatalogReference(style, { level: tier.level, paletteId: palette.id });
      if (reference) catalogReferences[`${style.id}/${tier.level}/${palette.id}`] = reference;
    }
    const review = buildReviewModel(plan, s.contentRevision, decisionId, catalogReferences);
    await writeTaskJson(root, path, plan);
    await writeTaskJson(root, `planning/${s.contentRevision}/sample-prompts.json`, samplePrompts(plan));
    await writeTaskJson(root, reviewModelPath(s.contentRevision), review);
    await writeStyleSelectionView(root, selectionPath(s.contentRevision), { title: plan.brief.title, purpose: plan.brief.purpose, audience: plan.brief.audience, selection: styleSelection(plan.styles), review }, builtInStyleAssetsRoot());
    const next = await updateTask(root, state => ({ ...state, planPath: path, stage: 'plan-review', work: null, pendingDecision: { id: decisionId, kind: 'plan-review' } }));
    return planReviewReply(root, plan, s.contentRevision, next.pendingDecision!.id);
  });
}
