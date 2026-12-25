// Offline, without the binary: replies that the proved rules never give, handed to the decoders by hand. Each must be refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caseRuleForm, listing, Reply, settingsForm, type CaseRuleForm, type ListingQuestion } from './rattle.ts';

const u64 = (value: number) => [value, 0, 0, 0, 0, 0, 0, 0];
const reply = (...bytes: number[]) => new Reply(Buffer.from(bytes));

test('an accepted form without a choice of reviewers is refused, never saved as no reviewers', () => {
  const form: CaseRuleForm = { names: [], intents: [], runModels: [], modes: [], models: [], known: [], offered: [], backs: [], cases: [] };
  assert.deepEqual(settingsForm.read(reply(0, 3, 1), form), { flaw: undefined, reviewers: 'off', runModel: 'keep' });
  assert.deepEqual(settingsForm.read(reply(3, 0, 1), form), { flaw: 'mode', reviewers: undefined, runModel: 'keep' }, 'a refused form may leave it out');
  assert.throws(() => settingsForm.read(reply(0, 0, 1), form), /without a choice of reviewers/);

  assert.deepEqual(caseRuleForm.read(reply(0, ...u64(0), 2, 1, 3), form), { flaw: undefined, at: 0, reviewers: 'inherit', runModel: 'keep', page: 'settings' });
  assert.throws(() => caseRuleForm.read(reply(0, ...u64(0), 0, 1, 3), form), /without a choice of reviewers/);
});

test('a place outside the catalog is refused, never read as a missing case', () => {
  const question: ListingQuestion = { search: false, offset: 0, cases: ['a', 'b'].map((group) => ({ zone: 'Z', group, hit: false })) };
  const page = (count: number, next: number[], places: number[]) =>
    reply(...u64(2), ...u64(count), ...next.length ? [1, ...u64(next[0])] : [0], ...places.flatMap((at) => [1, ...u64(at)]), 0);
  assert.deepEqual(listing.read(page(2, [], [0, 1]), question), { active: 2, count: 2, next: undefined, places: [0, 1] });
  assert.throws(() => listing.read(page(2, [], [0, 2]), question), /outside the catalog/);
  assert.throws(() => listing.read(page(0, [], [0]), { ...question, cases: [] }), /outside the catalog/);
  assert.equal(listing.read(page(2, [1], [0]), question).next, 1);
  assert.throws(() => listing.read(page(2, [2], [0]), question), /outside the catalog/);
});
