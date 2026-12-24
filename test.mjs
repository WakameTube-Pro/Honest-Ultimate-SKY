import assert from 'node:assert';
import { setup, play, aiMove } from './rules.js';
const c = setup('chess');
for (const [from, to] of [[53, 45], [12, 28], [54, 38], [3, 39]]) play('chess', c, { from, to });
assert.equal(c.win, 1);
const s = setup('shogi');
assert.throws(() => play('shogi', s, { from: 56, to: 38 }));
play('shogi', s, { from: 56, to: 47 });
s.hand[1].push('歩');
assert.throws(() => play('shogi', s, { drop: '歩', to: 36 }));
const g = setup('go');
for (const to of [1, 2, 9, 12, 19, 20, 80, 10]) play('go', g, { to });
play('go', g, { to: 11 });
assert.throws(() => play('go', g, { to: 10 }), /コウ/);
console.log('rules ok');
for (const game of ['shogi', 'chess', 'go']) {
  const a = setup(game);
  for (let i = 0; i < 6; i++) aiMove(game, a);
  assert.equal(a.turn, 0);
}
console.log('ai ok');
for (const game of ['shogi', 'chess', 'go']) for (const level of [0, 2, 3]) {
  const a = setup(game), start = Date.now();
  aiMove(game, a, level); aiMove(game, a, level);
  assert.equal(a.turn, 0);
  console.log(game, level, Date.now() - start, 'ms');
}
