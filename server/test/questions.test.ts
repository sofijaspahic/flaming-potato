import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadQuestions, toDTO, validateQuestions } from '../src/questions.js';

describe('content/questions.json', () => {
  it('has a valid format', () => {
    const questions = loadQuestions(resolve(process.cwd(), 'content/questions.json'));
    expect(questions.length).toBeGreaterThan(0);
  });
});

describe('validateQuestions', () => {
  const valid = { id: 'x', ide: 'WebStorm', text: '?', choices: ['a', 'b', 'c', 'd'], answer: 0, difficulty: 1 };

  it('accepts a valid question', () => {
    expect(() => validateQuestions([valid])).not.toThrow();
  });

  it('rejects a wrong number of choices, an answer out of range and duplicate ids', () => {
    expect(() => validateQuestions([{ ...valid, choices: ['a', 'b', 'c'] }])).toThrow(/exactly 4/);
    expect(() => validateQuestions([{ ...valid, answer: 4 }])).toThrow(/answer/);
    expect(() => validateQuestions([valid, valid])).toThrow(/duplicate/);
  });
});

describe('toDTO', () => {
  it('never sends the correct answer to the client', () => {
    const dto = toDTO({ id: 'x', ide: 'IDEA', text: '?', choices: ['a', 'b', 'c', 'd'], answer: 2, difficulty: 1 });
    expect(dto).not.toHaveProperty('answer');
    expect(dto).not.toHaveProperty('difficulty');
  });
});
