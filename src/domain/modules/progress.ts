import { z } from 'zod';

import { counted, day, daysUntil, elapsed, instant, itemId, line, Line, monthDay, phrase, sentence, title, weekday } from './definition.ts';
import type { ItemsOf, ModuleDefinition, ModuleId, ModuleItem } from './definition.ts';

/** The active items of a list, typed as the list's own content (checked when each was written). */
function active<Content>(itemsOf: ItemsOf, module: ModuleId, slot: string): ModuleItem<Content>[] {
  return (itemsOf(module, slot) as ModuleItem<Content>[]).filter((item) => item.state === 'active');
}

const Outcome = z.strictObject({
  title: title.describe('写成达到后的状态；不超过 8 个英文词，中文不超过 16 个字'),
  done_when: sentence.describe('怎样算完成，一句话'),
  status: z.enum(['planned', 'doing', 'done', 'dropped']).describe('计划、进行、完成、放弃'),
  depends_on: z.array(itemId).max(7).default([]).describe('必须先完成的成果，填它们的条目 id'),
});
export type OutcomeContent = z.infer<typeof Outcome>;

const path: ModuleDefinition = {
  id: 'path',
  label: 'Path',
  question: 'Which outcomes make it up, and how far is each?',
  slots: [{
    id: 'outcomes', label: 'Outcomes', cap: 7, statusField: 'status', settled: ['done', 'dropped'], fields: Outcome, headline: 'title',
    refers: { field: 'depends_on', slot: 'outcomes' },
  }],
  guidance: {
    belongs: '项目由哪几个成果组成。每个成果的标题写成达到后的状态，配一句完成标准，标明状态和它依赖的成果。可以并行，也可以汇合。成果做完了就把状态改成 done，留在原位。页面显示排在最前的 7 个还没完成的成果（计划或进行中），做完和放弃的不占名额，所以把最要紧的未完成成果排在前面。',
    excludes: '不写任务和步骤（归 Now / Next）；不写备选方案和分叉（归 Options）；不写假设和走不通的尝试（归 Hypotheses）。',
    example: { outcomes: [{ title: '导入支持十万行表格', done_when: '十万行的样例在两分钟内导入完成。', status: 'doing', depends_on: [] }] },
  },
  position: (itemsOf, _now, language) => {
    // A dropped outcome is no longer part of the project.
    const outcomes = active<OutcomeContent>(itemsOf, 'path', 'outcomes').filter((outcome) => outcome.content.status !== 'dropped');
    if (outcomes.length === 0) return null;
    const finished = outcomes.filter((outcome) => outcome.content.status === 'done').length;
    const current = outcomes.find((outcome) => outcome.content.status === 'doing');
    if (language === 'en') return `${finished} of ${outcomes.length} outcomes done` + (current ? `, working on ${current.content.title}` : '');
    return `${outcomes.length} 个成果完成 ${finished} 个` + (current ? `，正在做 ${current.content.title}` : '');
  },
};

const Hypothesis = z.strictObject({
  statement: sentence.describe('假设，一句话'),
  metric: phrase.describe('用什么度量'),
  status: z.enum(['open', 'supported', 'refuted', 'dropped']).describe('未决、支持、否定、放弃'),
  strongest_evidence: sentence.nullable().default(null).describe('目前最强的证据，一句话；还没有就留空'),
});
export type HypothesisContent = z.infer<typeof Hypothesis>;

const Experiment = z.strictObject({
  change: sentence.describe('相对上一次改了什么；基线写它是什么'),
  metric: phrase.describe('关键数字是什么指标；与 baseline 测同一指标时必须逐字完全复用 baseline 的 metric'),
  value: z.number().describe('关键数字'),
  unit: line(12).nullable().default(null).describe('单位，如 % 或 ms；与 baseline 测同一指标时必须一致；没有就留空'),
  conclusion: sentence.describe('结论，一句话'),
  ran_on: day.nullable().default(null).describe('实验实际运行的日期 YYYY-MM-DD；从材料时间里取，推不出来就填 null'),
});
export type ExperimentContent = z.infer<typeof Experiment>;

const HYPOTHESIS_STATUS_ZH: Record<HypothesisContent['status'], string> = { open: '未决', supported: '支持', refuted: '否定', dropped: '放弃' };

/**
 * Whether two spellings of a metric's name (`isUnit` false) or of a unit name the same thing: they agree once width
 * (full- and half-width), case and spacing are set aside, and for a metric also punctuation, which a unit is made of
 * ("%"). Nothing looser counts, so a run of a genuinely different metric stays apart from the baseline.
 */
function isSpelledAlike(a: string, b: string, isUnit: boolean): boolean {
  const key = (name: string): string => name.normalize('NFKC').toLowerCase().replace(isUnit ? /\s/gu : /[\s\p{P}]/gu, '');
  return key(a) !== '' && key(a) === key(b);
}

/**
 * The run with the baseline's own spelling of its metric and unit where it wrote either another way (`isSpelledAlike`),
 * so the two compare; fields named in `kept` stay as they are.
 */
export function alignedWithBaseline(run: ExperimentContent, baseline: ExperimentContent, kept: string[] = []): ExperimentContent {
  const isSameMetric = run.metric === baseline.metric || (!kept.includes('metric') && isSpelledAlike(run.metric, baseline.metric, false));
  if (!isSameMetric) return run;
  const isSameUnit = run.unit !== null && baseline.unit !== null && !kept.includes('unit') && isSpelledAlike(run.unit, baseline.unit, true);
  return { ...run, metric: baseline.metric, unit: isSameUnit ? baseline.unit : run.unit };
}

/**
 * How far a run is from the baseline, in the baseline's unit. `null` without a baseline, or when the run measured
 * another metric or in another unit: a difference means something only between two runs measured the same way.
 */
export function deltaFromBaseline(run: ExperimentContent, baseline: ExperimentContent | undefined): number | null {
  if (!baseline || run.metric !== baseline.metric || run.unit !== baseline.unit) return null;
  // Four decimals keep float noise such as 0.30000000000000004 out of the number.
  return Number((run.value - baseline.value).toFixed(4));
}

const hypotheses: ModuleDefinition = {
  id: 'hypotheses',
  label: 'Hypotheses',
  question: 'What are we trying to find out?',
  slots: [{ id: 'hypotheses', label: 'Hypotheses', cap: 5, statusField: 'status', settled: ['supported', 'refuted', 'dropped'], fields: Hypothesis, headline: 'statement' }],
  guidance: {
    belongs: '正在验证的假设：一句话的假设、用什么度量、状态和目前最强的一条证据。结论出来后只改状态，条目留在原位。页面显示排在最前的 5 条未决的假设，有了结论或放弃的不占名额。',
    excludes: '不写实验的过程和数字（归 Experiments）；不写待办；不把同一个假设换个说法再写一条。',
    example: { hypotheses: [{ statement: '把批大小加倍不会降低验证集准确率。', metric: '验证集准确率', status: 'open', strongest_evidence: '两次小规模运行的差距都在误差范围内。' }] },
  },
  // The research position also covers Experiments: how far the best run is from the baseline.
  position: (itemsOf, _now, language) => {
    const current = active<HypothesisContent>(itemsOf, 'hypotheses', 'hypotheses');
    const lead = current.find((hypothesis) => hypothesis.content.status === 'open') ?? current[0];
    const [baseline] = active<ExperimentContent>(itemsOf, 'experiments', 'baseline');
    const [best] = active<ExperimentContent>(itemsOf, 'experiments', 'best');
    const en = language === 'en';
    const parts: string[] = [];
    if (lead) parts.push(`H${lead.seq} ${en ? lead.content.status : HYPOTHESIS_STATUS_ZH[lead.content.status]}`);
    const gain = best ? deltaFromBaseline(best.content, baseline?.content) : null;
    if (best && gain !== null) {
      const signed = `${gain >= 0 ? '+' : ''}${gain}${best.content.unit ?? ''}`;
      parts.push(en ? `best run ${signed} over baseline` : `最好结果比基线 ${signed}`);
    } else if (best) {
      parts.push(`${en ? 'best run' : '最好结果'} ${best.content.value}${best.content.unit ?? ''}`);
    }
    return parts.length === 0 ? null : parts.join(en ? ', ' : '，');
  },
};

const experiments: ModuleDefinition = {
  id: 'experiments',
  label: 'Experiments',
  question: 'What ran lately, and what did it show?',
  slots: [
    { id: 'baseline', label: 'Baseline', cap: 1, fields: Experiment, headline: 'change' },
    { id: 'best', label: 'Best so far', cap: 1, fields: Experiment, headline: 'change' },
    { id: 'recent', label: 'Recent', cap: 5, fields: Experiment, headline: 'change' },
  ],
  guidance: {
    belongs: '跑过的实验：改了什么、关键数字（指标、数值、单位）、一句结论，以及实验实际运行的日期 ran_on（从章节或记录的时间里取 YYYY-MM-DD，不要填今天）。基线放 baseline，目前最好的一次放 best（有了更好的就修改这一条），最近的放 recent 并把最新的排最前。凡是和 baseline 测同一个指标的实验，metric 和 unit 必须与 baseline 逐字完全一致，代码才能自动算出与基线的差值。',
    excludes: '不写还没跑的计划（归 Now / Next）；不写假设本身（归 Hypotheses）；没有数字的尝试不写；数字不要写进结论那一句里代替 value；不要为同一指标换写法或加前缀。',
    example: {
      baseline: [{ change: '原始配置，批大小 64。', metric: '验证集准确率', value: 71.2, unit: '%', conclusion: '作为之后所有对比的基准。', ran_on: '2026-03-01' }],
      best: [{ change: '批大小 128 并把学习率减半。', metric: '验证集准确率', value: 73, unit: '%', conclusion: '目前最好，训练时间缩短三成。', ran_on: '2026-03-05' }],
      recent: [{ change: '批大小 256。', metric: '验证集准确率', value: 70.4, unit: '%', conclusion: '准确率下降，不再加大。', ran_on: '2026-03-07' }],
    },
  },
};

const Option = z.strictObject({
  title: title.describe('选项；不超过 8 个英文词，中文不超过 16 个字'),
  pros: z.array(sentence).max(2).default([]).describe('支持的理由，最多 2 条'),
  cons: z.array(sentence).max(2).default([]).describe('反对的理由，最多 2 条'),
});
export type OptionContent = z.infer<typeof Option>;

const Deadline = z.strictObject({ due: day.describe('必须定下来的日期') });
export type DeadlineContent = z.infer<typeof Deadline>;

const Choice = z.strictObject({ chosen: itemId.describe('选中的选项的条目 id'), reason: sentence.describe('为什么选它，一句话') });
export type ChoiceContent = z.infer<typeof Choice>;

const options: ModuleDefinition = {
  id: 'options',
  label: 'Options',
  question: 'What are the options, what decides, and by when?',
  slots: [
    { id: 'options', label: 'Options', cap: 4, fields: Option, headline: 'title' },
    { id: 'criteria', label: 'What decides', cap: 3, fields: Line, headline: 'text' },
    { id: 'deadline', label: 'Decide by', cap: 1, fields: Deadline, headline: 'due' },
    { id: 'choice', label: 'Decided', cap: 1, fields: Choice, headline: 'chosen', refers: { field: 'chosen', slot: 'options' } },
  ],
  guidance: {
    belongs: '要在几个选项里选一个时用：每个选项配最多两条支持和两条反对，另写按什么来定、最晚哪天定。定了之后在 choice 里写选了哪个和理由。',
    excludes: '不写已经否决且没人再提的方案；不写执行步骤；还没定的时候不要写 choice；不把决定因素写进某个选项的支持或反对里。',
    example: {
      options: [{ title: '自建队列', pros: ['没有额外的服务费用。'], cons: ['要自己处理重试和监控。'] }],
      criteria: [{ text: '每月运维投入不能超过半天。' }],
      deadline: [{ due: '2026-03-20' }],
      choice: [{ chosen: 'mi_example', reason: '运维投入最小，费用在预算内。' }],
    },
  },
  position: (itemsOf, _now, language) => {
    const en = language === 'en';
    const [choice] = active<ChoiceContent>(itemsOf, 'options', 'choice');
    if (choice) {
      // The chosen option may itself be marked done once the decision is made, so look past the active list.
      const chosen = (itemsOf('options', 'options') as ModuleItem<OptionContent>[]).find((option) => option.id === choice.content.chosen);
      if (!chosen) return en ? 'Decided' : '已定';
      return en ? `Decided: ${chosen.content.title}` : `已定：${chosen.content.title}`;
    }
    const open = active<OptionContent>(itemsOf, 'options', 'options');
    if (open.length === 0) return null;
    const [deadline] = active<DeadlineContent>(itemsOf, 'options', 'deadline');
    if (en) return `${open.length} option${open.length === 1 ? '' : 's'}, undecided` + (deadline ? `, due ${monthDay(deadline.content.due, language)}` : '');
    return `${open.length} 个选项，未定` + (deadline ? `，${monthDay(deadline.content.due, language)}到期` : '');
  },
};

const Stage = z.strictObject({
  name: phrase.describe('阶段名'),
  count: z.int().min(0).describe('现在有多少条目在这个阶段'),
  terminal: z.boolean().default(false).describe('条目到这里就算结束（成交、淘汰等），不再计入在途'),
});
export type StageContent = z.infer<typeof Stage>;

const Stuck = z.strictObject({
  item: sentence.describe('卡住的是哪一条'),
  stage: phrase.describe('停在哪个阶段'),
  since: day.describe('从哪天起没有动'),
});
export type StuckContent = z.infer<typeof Stuck>;

const pipeline: ModuleDefinition = {
  id: 'pipeline',
  label: 'Pipeline',
  question: 'How many items are at each stage, and which are stuck?',
  slots: [
    { id: 'stages', label: 'Stages', cap: 7, fields: Stage, headline: 'name' },
    { id: 'stuck', label: 'Stuck', cap: 3, fields: Stuck, headline: 'item' },
  ],
  guidance: {
    belongs: '同类条目一批批流过固定阶段时用：每个阶段现在有多少条（按流程顺序排），以及卡住的条目、停在哪个阶段、从哪天起没有动。数量变了就修改数字。',
    excludes: '不逐条罗列正常流动的条目；不写停了多久（由代码按日期算）；条目动了就把它从 stuck 标为完成，不要留着。',
    example: {
      stages: [{ name: '初筛', count: 8, terminal: false }],
      stuck: [{ item: '第三位候选人的技术面还没约上时间。', stage: '技术面', since: '2026-03-02' }],
    },
  },
  position: (itemsOf, now, language) => {
    const stages = active<StageContent>(itemsOf, 'pipeline', 'stages');
    if (stages.length === 0) return null;
    const inFlight = stages.filter((stage) => !stage.content.terminal).reduce((sum, stage) => sum + stage.content.count, 0);
    const stuck = active<StuckContent>(itemsOf, 'pipeline', 'stuck');
    const moving = language === 'en' ? `${inFlight} in flight` : `${inFlight} 条在途`;
    if (stuck.length === 0) return moving;
    const longest = counted(Math.max(...stuck.map((entry) => -daysUntil(entry.content.since, now))), 'day', language);
    return language === 'en' ? `${moving}, longest stuck ${longest}` : `${moving}，最久的 ${longest}`;
  },
};

const Check = z.strictObject({
  name: phrase.describe('检查的是什么'),
  passing: z.boolean().describe('上次验证是否通过'),
  verified_at: instant.describe('上次验证的时间'),
});
export type CheckContent = z.infer<typeof Check>;

const Incident = z.strictObject({ summary: sentence.describe('出了什么事、影响了什么，一句话'), on: day.describe('发生的日期') });
export type IncidentContent = z.infer<typeof Incident>;

const readiness: ModuleDefinition = {
  id: 'readiness',
  label: 'Readiness',
  question: 'Does it work, and is it still healthy?',
  slots: [
    { id: 'checks', label: 'Checks', cap: 10, statusField: 'passing', fields: Check, headline: 'name' },
    { id: 'incidents', label: 'Recent incidents', cap: 3, fields: Incident, headline: 'summary' },
  ],
  guidance: {
    belongs: '长期运行的东西是否可用：每个检查项写检查什么、上次是否通过、上次验证的时间；再写最近的事故。重新验证后修改同一条的结果和时间，检查项留在原位。',
    excludes: '不写从没验证过的猜测；不写改进计划（归 Now / Next）；同一个检查项不要每验证一次就新增一条。',
    example: {
      checks: [{ name: '每晚备份成功并能恢复', passing: true, verified_at: '2026-03-08T02:10:00Z' }],
      incidents: [{ summary: '磁盘写满导致采集停了四个小时。', on: '2026-03-01' }],
    },
  },
  position: (itemsOf, now, language) => {
    const checks = active<CheckContent>(itemsOf, 'readiness', 'checks');
    if (checks.length === 0) return null;
    const passing = checks.filter((check) => check.content.passing).length;
    // The oldest verification: the sentence then holds for every check, not just the one looked at last.
    const since = elapsed(now.getTime() - Math.min(...checks.map((check) => Date.parse(check.content.verified_at))), language);
    if (language === 'en') return `${passing} of ${checks.length} checks passing, verified ${since} ago`;
    return `${checks.length} 项通过 ${passing} 项，${since}前验证`;
  },
};

const Schedule = z.strictObject({ period: phrase.describe('多久交一次，如"每周"'), next_due: day.describe('下一期的到期日') });
export type ScheduleContent = z.infer<typeof Schedule>;

const Delivery = z.strictObject({
  delivered_on: day.describe('上一期交付的日期'),
  on_time: z.boolean().describe('是否按时'),
  note: sentence.nullable().default(null).describe('需要说明时写一句，否则留空'),
});
export type DeliveryContent = z.infer<typeof Delivery>;

const DAYS_NAMED_BY_WEEKDAY = 7;

const cadence: ModuleDefinition = {
  id: 'cadence',
  label: 'Cadence',
  question: 'When is the next one due, and did the last one ship?',
  slots: [
    { id: 'schedule', label: 'Schedule', cap: 1, fields: Schedule, headline: 'period' },
    { id: 'last_delivery', label: 'Last delivery', cap: 1, fields: Delivery, headline: 'delivered_on' },
    { id: 'checklist', label: 'This period', cap: 5, fields: Line, headline: 'text' },
  ],
  guidance: {
    belongs: '按固定周期交付的事：周期和下一期的到期日、上一期哪天交的和是否按时、本期要做的清单。每交一期就更新到期日和上一期，清单里做完的标为完成。',
    excludes: '不写一次性的任务；不写更早各期的流水账；不写"周五到期"这类相对说法，到期日写具体日期。',
    example: {
      schedule: [{ period: '每周', next_due: '2026-03-13' }],
      last_delivery: [{ delivered_on: '2026-03-06', on_time: true, note: null }],
      checklist: [{ text: '汇总本周各项目的进展。' }],
    },
  },
  position: (itemsOf, now, language) => {
    const [schedule] = active<ScheduleContent>(itemsOf, 'cadence', 'schedule');
    if (!schedule) return null;
    const due = schedule.content.next_due;
    const left = daysUntil(due, now);
    const [last] = active<DeliveryContent>(itemsOf, 'cadence', 'last_delivery');
    if (language === 'en') {
      const when = left < 0 ? `${counted(-left, 'day', language)} overdue` : left === 0 ? 'Due today' : `Due ${left < DAYS_NAMED_BY_WEEKDAY ? weekday(due, language) : monthDay(due, language)}`;
      return last ? `${when}, last one ${last.content.on_time ? 'on time' : 'late'}` : when;
    }
    const when = left < 0 ? `已逾期 ${-left} 天` : left === 0 ? '今天到期' : `${left < DAYS_NAMED_BY_WEEKDAY ? weekday(due, language) : monthDay(due, language)}到期`;
    return last ? `${when}，上期${last.content.on_time ? '按时' : '逾期'}` : when;
  },
};

const Decision = z.strictObject({
  decision: sentence.describe('定了什么，一句话'),
  reason: sentence.describe('为什么，一句话'),
  decided_on: day.describe('定下来的日期'),
});
export type DecisionContent = z.infer<typeof Decision>;

/** Takes no part in the position. A decision that no longer holds is superseded, which keeps "was X until <date>". */
const decisions: ModuleDefinition = {
  id: 'decisions',
  label: 'Decisions',
  question: 'What was decided, and why?',
  // A decision is read against the ones around it in time: ranked by importance, the dates jump back and forth.
  slots: [{ id: 'decisions', label: 'In effect', cap: 5, fields: Decision, headline: 'decision', newestFirst: 'decided_on' }],
  guidance: {
    belongs: '已经定下来并且还在生效的决定：一句决定、一句理由、日期。只记会影响后续工作的取舍。',
    excludes: '不写还在讨论的事（归 Options）；不写实现细节和例行操作；决定被推翻时不要改写原来那条。',
    example: { decisions: [{ decision: '导入任务用后台队列执行，不在请求里同步跑。', reason: '大文件会超过请求的超时上限。', decided_on: '2026-03-04' }] },
  },
};

export const PROGRESS_MODULES = [path, hypotheses, experiments, options, pipeline, readiness, cadence, decisions];
