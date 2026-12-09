import { z } from 'zod';

export const MODULE_IDS = [
  'status', 'goal', 'now_next', 'sessions',
  'path', 'hypotheses', 'experiments', 'options', 'pipeline', 'readiness', 'cadence', 'decisions',
] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

/**
 * Everything but `active` has left the list and is kept as history: `done` was finished, `superseded` stopped holding,
 * `archived` was set aside unfinished (what the old board carried over and nobody picked up).
 */
export type ItemState = 'active' | 'done' | 'superseded' | 'archived';

/** What the model may do to a module item; deleting one is the user's alone. */
export const MODEL_CHANGE_OPS = ['add_module_item', 'edit_module_item', 'rank_module_items', 'complete_module_item', 'supersede_module_item'] as const;
export type ModelChangeOp = (typeof MODEL_CHANGE_OPS)[number];

/** Actor recorded on writes done by the one-time migration from the old board; excluded from the weekly review. */
export const MIGRATION_ACTOR = 'ai:migration' as const;

/** The language of the sentences code writes (positions, the briefing). What they quote stays in the project's own. */
export type Language = 'en' | 'zh';

/** A stored item that is not deleted, as positions and reads see it. */
export type ModuleItem<Content = Record<string, unknown>> = {
  id: string;
  /** Its number within its list, in the order items were added; never reused, so `H2` keeps meaning the same item. */
  seq: number;
  state: ItemState;
  /** When it left the active list; for `superseded`, the instant it held until. */
  ended_at: string | null;
  content: Content;
  sources: string[];
  /** Content fields (and `rank`, `state`) an AI may not change. */
  locks: string[];
  created_by: string;
  created_at: string;
};

/** One project's items of a list: active ones in rank order, then the history. */
export type ItemsOf = (module: ModuleId, slot: string) => ModuleItem[];

/** A list inside a module, such as Now and Next. */
export type SlotDefinition = {
  id: string;
  /** English, shown above the list. */
  label: string;
  /** The label in a template that never ends, where "done" does not apply: Goal's criteria read "Healthy when". */
  labelWhenOngoing?: string;
  /** How many active items are shown. More may be stored, and none is refused for the list being full: the rest sit below the line. */
  cap: number;
  /**
   * The field that says how far an item is. Such items stay in place and only that field changes: they are never
   * marked done into history, which would say the same thing a second way.
   */
  statusField?: string;
  /**
   * The values of `statusField` that settle an item (done, dropped). A settled item keeps its place and is always
   * shown, taking none of the `cap` places: those go to the items still open.
   */
  settled?: string[];
  /** One item's fields. Every key is always present in stored content; optional ones hold `null`. */
  fields: z.ZodObject;
  /** The field that names an item in one line: an AI's add is compared on it against live items and tombstones. */
  headline: string;
  /** A field holding ids of other items of this module, which must be live items of `slot`. */
  refers?: { field: string; slot: string };
  /**
   * A date field that orders the shown items, newest first, for a list read as a history (Decisions). Which items are
   * shown is still decided by rank, so the fold keeps below the line what it would anyway.
   */
  newestFirst?: string;
};

export type ModuleDefinition = {
  id: ModuleId;
  /** English name of the card. */
  label: string;
  /** English: the question the card answers, shown as its title. */
  question: string;
  /** Empty for a module whose content is computed (Sessions). */
  slots: SlotDefinition[];
  /** For the model that fills it, in Chinese: what belongs, what does not, and one example per list. */
  guidance: { belongs: string; excludes: string; example: Record<string, Array<Record<string, unknown>>> };
  /** Progress modules only: where the project stands, for its home line. `null` while there is nothing to say. */
  position?: (itemsOf: ItemsOf, now: Date, language: Language) => string | null;
};

export function isSettled(slot: SlotDefinition, content: Record<string, unknown>): boolean {
  return slot.statusField !== undefined && slot.settled !== undefined && slot.settled.includes(String(content[slot.statusField]));
}

/** A list's active items, given in rank order, on either side of the fold line: `cap` counts the ones that are not settled. */
export function foldLine<Item extends { content: Record<string, unknown> }>(slot: SlotDefinition, active: Item[]): { shown: Item[]; below: Item[] } {
  const shown: Item[] = [];
  const below: Item[] = [];
  let open = 0;
  for (const item of active) {
    if (isSettled(slot, item.content) || ++open <= slot.cap) shown.push(item);
    else below.push(item);
  }
  return { shown, below };
}

// A model's structured output cannot enforce lengths, so these limits are what the operations check.
const SENTENCE_CHARS = 200;
const PHRASE_CHARS = 60;
const TITLE_CHARS = 80;
/** A title holds eight words of Latin text or sixteen Chinese characters: a word counts as two characters. */
export const TITLE_MAX_WORDS = 8;
export const TITLE_MAX_CJK_CHARS = 16;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** A title's length in Chinese characters: each CJK character is one, each other word two. */
export function titleLength(title: string): number {
  const words = title.replace(CJK, ' ').split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
  return (title.match(CJK)?.length ?? 0) + words * (TITLE_MAX_CJK_CHARS / TITLE_MAX_WORDS);
}

/** Prose on one line: trimmed, not empty, at most `max` characters. */
export function line(max: number): z.ZodString {
  return z.string().trim().min(1).max(max).regex(/^[^\r\n]*$/, 'must be a single line');
}

export const sentence = line(SENTENCE_CHARS);
export const phrase = line(PHRASE_CHARS);
export const title = line(TITLE_CHARS).refine((text) => titleLength(text) <= TITLE_MAX_CJK_CHARS, `at most ${TITLE_MAX_WORDS} words or ${TITLE_MAX_CJK_CHARS} CJK characters (a word counts as two characters)`);
export const day = z.iso.date();
export const instant = z.iso.datetime();
export const itemId = z.string().min(1).max(PHRASE_CHARS);

/** The item of every list that is just sentences. */
export const Line = z.strictObject({ text: sentence.describe('一句话') });
export type LineContent = z.infer<typeof Line>;

const DAY_MS = 86_400_000;
const WEEKDAYS: Record<Language, string[]> = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  zh: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type TimeUnit = 'minute' | 'hour' | 'day';
const ZH_UNITS: Record<TimeUnit, string> = { minute: '分钟', hour: '小时', day: '天' };

/** `count` with its unit: `1 hour`, `9 days`; Chinese units do not inflect. */
export function counted(count: number, unit: TimeUnit, language: Language): string {
  return language === 'en' ? `${count} ${unit}${count === 1 ? '' : 's'}` : `${count} ${ZH_UNITS[unit]}`;
}

/** How long `ms` is, in the largest unit that fits: `40 minutes`, `2 hours`, `9 days`. */
export function elapsed(ms: number, language: Language): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return counted(minutes, 'minute', language);
  if (minutes < 48 * 60) return counted(Math.floor(minutes / 60), 'hour', language);
  return counted(Math.floor(ms / DAY_MS), 'day', language);
}

/** Whole days from the reader's today to the calendar day `date`; negative when it has passed. */
export function daysUntil(date: string, now: Date): number {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((Date.parse(date) - today) / DAY_MS);
}

export function monthDay(date: string, language: Language): string {
  const month = Number(date.slice(5, 7));
  const dayOfMonth = Number(date.slice(8, 10));
  return language === 'en' ? `${MONTHS[month - 1]} ${dayOfMonth}` : `${month} 月 ${dayOfMonth} 日`;
}

export function weekday(date: string, language: Language): string {
  return WEEKDAYS[language][new Date(date).getUTCDay()];
}
