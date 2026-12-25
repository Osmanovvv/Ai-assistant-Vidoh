import type { TextProfile } from '../../texts/index.js';
import type { StatusButton } from '../presenter/status.service.js';
import { titleWithoutDate } from '../resolver/title-date.js';
import { toShortId } from '../shared/short-id.js';
import { CHECKLIST_ACTION } from './checklist-actions.js';
import { withCapital } from './item-text.js';

/** Подпись длиннее этого Telegram всё равно обрежет — режем сами, с многоточием. */
const LABEL_MAX = 48;

const GRAPHEMES = new Intl.Segmenter('ru', { granularity: 'grapheme' });

/** Обрезать по видимым знакам, с многоточием: эмодзи и буквы не рвутся. */
export function clipText(text: string, max: number): string {
  const symbols = Array.from(GRAPHEMES.segment(text), (part) => part.segment);
  return symbols.length > max ? `${symbols.slice(0, max - 1).join('')}…` : text;
}

/** Название дела для кнопки: без даты, с заглавной, не длиннее `LABEL_MAX`. */
export function shortTitle(text: string): string {
  return clipText(withCapital(titleWithoutDate(text)), LABEL_MAX);
}

/** Сколько дел предлагать на «какое это дело?»: больше — уже список, для него «Весь список». */
export const CHOICES_MAX = 3;

/**
 * Кнопки вопроса «Какое это дело?» (заказчица, 20.11.2026).
 *
 * По одной на дело, затем «Весь список» — экран галочек — и «Ничего не
 * менять». Строит конвейер, нажатия ловит `bot/handlers/checklist.ts`.
 */
export function chooseButtons(
  choices: readonly { readonly id: string; readonly text: string }[],
  action: 'complete' | 'cancel',
  texts: TextProfile,
): StatusButton[] {
  const prefix = action === 'cancel' ? CHECKLIST_ACTION.chooseCancel : CHECKLIST_ACTION.chooseDone;
  return [
    ...choices.map((choice) => ({
      label: shortTitle(choice.text),
      action: `${prefix}${toShortId(choice.id)}`,
    })),
    { label: texts.checklist.buttonAll, action: CHECKLIST_ACTION.openNew },
    { label: texts.checklist.buttonNone, action: CHECKLIST_ACTION.chooseNone },
  ];
}
