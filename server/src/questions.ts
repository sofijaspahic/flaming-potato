import { readFileSync } from 'node:fs';
import type { QuestionDTO } from '../../shared/events.js';

/** A question as stored in content/questions.json (with the correct answer, which is never sent to clients). */
export interface Question extends QuestionDTO {
  /** Index of the correct answer in choices. */
  answer: number;
  /** 1 = easy, 2 = medium, 3 = hard */
  difficulty: 1 | 2 | 3;
}

export function toDTO(q: Question): QuestionDTO {
  return { id: q.id, ide: q.ide, text: q.text, choices: [...q.choices] };
}

/** Checks the format; throws an error listing every problem, so the author knows what to fix. */
export function validateQuestions(data: unknown): Question[] {
  if (!Array.isArray(data)) throw new Error('questions.json must be an array of questions');
  if (data.length === 0) throw new Error('questions.json must not be empty');

  const errors: string[] = [];
  const ids = new Set<string>();

  data.forEach((q: any, i) => {
    const where = `question #${i} (${q?.id ?? 'no id'})`;
    if (typeof q?.id !== 'string' || !q.id) errors.push(`${where}: missing id`);
    else if (ids.has(q.id)) errors.push(`${where}: duplicate id`);
    else ids.add(q.id);
    if (typeof q?.ide !== 'string' || !q.ide) errors.push(`${where}: missing ide`);
    if (typeof q?.text !== 'string' || !q.text) errors.push(`${where}: missing text`);
    if (!Array.isArray(q?.choices) || q.choices.length !== 4 || q.choices.some((c: unknown) => typeof c !== 'string' || !c))
      errors.push(`${where}: choices must have exactly 4 non-empty strings`);
    else if (new Set(q.choices).size !== 4) errors.push(`${where}: choices contains duplicates`);
    if (!Number.isInteger(q?.answer) || q.answer < 0 || q.answer > 3) errors.push(`${where}: answer must be 0–3`);
    if (![1, 2, 3].includes(q?.difficulty)) errors.push(`${where}: difficulty must be 1, 2 or 3`);
  });

  if (errors.length) throw new Error(`Invalid questions.json:\n  - ${errors.join('\n  - ')}`);
  return data as Question[];
}

export function loadQuestions(path: string): Question[] {
  return validateQuestions(JSON.parse(readFileSync(path, 'utf8')));
}
