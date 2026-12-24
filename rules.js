export class Bad extends Error {}
export const must = (ok, msg) => { if (!ok) throw new Bad(msg); };

const PRO = { 歩: 'と', 香: '杏', 桂: '圭', 銀: '全', 角: '馬', 飛: '龍' };
const ORTH = [[0, 1], [0, -1], [1, 0], [-1, 0]], DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]], ALL = [...ORTH, ...DIAG];
const GOLD = [[-1, 1], [0, 1], [1, 1], [-1, 0], [1, 0], [0, -1]];
// [1マス動き, 走り]。yは前方向が+
const MOVES = {
  歩: [[[0, 1]]], 香: [[], [[0, 1]]], 桂: [[[-1, 2], [1, 2]]], 銀: [[...DIAG, [0, 1]]], 金: [GOLD], と: [GOLD], 杏: [GOLD], 圭: [GOLD], 全: [GOLD],
  玉: [ALL], 角: [[], DIAG], 飛: [[], ORTH], 馬: [ORTH, DIAG], 龍: [DIAG, ORTH],
  '♚': [ALL], '♛': [[], ALL], '♜': [[], ORTH], '♝': [[], DIAG], '♞': [[[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]],
};

export function setup(game) {
  const n = game === 'chess' ? 8 : 9, b = Array(n * n).fill('');
  const row = (y, side, list) => [...list].forEach((p, x) => { if (p !== ' ') b[y * n + x] = side + p; });
  if (game === 'chess') { row(0, 1, '♜♞♝♛♚♝♞♜'); row(1, 1, '♟'.repeat(8)); row(6, 0, '♟'.repeat(8)); row(7, 0, '♜♞♝♛♚♝♞♜'); }
  if (game === 'shogi') { row(0, 1, '香桂銀金玉金銀桂香'); row(1, 1, ' 飛     角 '); row(2, 1, '歩'.repeat(9)); row(6, 0, '歩'.repeat(9)); row(7, 0, ' 角     飛 '); row(8, 0, '香桂銀金玉金銀桂香'); }
  return { n, b, turn: 0, hand: [[], []], win: null };
}

// 利き(王手放置は考えない)。attack=true は「そのマスを攻撃できるか」
function targets(s, from, attack) {
  const { n, b } = s, t = +b[from][0], p = b[from].slice(1), f = t ? 1 : -1, x = from % n, y = Math.floor(from / n), out = [];
  const add = (dx, dy) => {
    const X = x + dx, Y = y + dy * f, i = Y * n + X;
    if (X < 0 || X >= n || Y < 0 || Y >= n || b[i].startsWith(String(t))) return false;
    out.push(i); return !b[i];
  };
  if (p === '♟') {
    const free = (X, Y) => Y >= 0 && Y < n && !b[Y * n + X];
    if (!attack && free(x, y + f)) { out.push(from + 8 * f); if (y === (t ? 1 : 6) && free(x, y + 2 * f)) out.push(from + 16 * f); }
    for (const X of [x - 1, x + 1]) {
      const i = (y + f) * n + X;
      if (X >= 0 && X < n && y + f >= 0 && y + f < n && (attack || (b[i] && +b[i][0] !== t) || i === s.ep)) out.push(i);
    }
    return out;
  }
  const [steps, slides = []] = MOVES[p];
  for (const [dx, dy] of steps) add(dx, dy);
  for (const [dx, dy] of slides) for (let k = 1; add(dx * k, dy * k); k++);
  const home = t ? 4 : 60;
  if (!attack && p === '♚' && from === home && !(s.moved || []).includes(home) && !attacked(s, home, 1 - t)) {
    for (const [rook, to, between] of [[home + 3, home + 2, [home + 1, home + 2]], [home - 4, home - 2, [home - 1, home - 2, home - 3]]])
      if (b[rook] === t + '♜' && !(s.moved || []).includes(rook) && between.every(i => !b[i]) && !attacked(s, (home + to) / 2, 1 - t)) out.push(to);
  }
  return out;
}
const attacked = (s, sq, by) => s.b.some((p, i) => p.startsWith(String(by)) && targets(s, i, true).includes(sq));
export const inCheck = (s, t) => attacked(s, s.b.findIndex(p => p === t + '玉' || p === t + '♚'), 1 - t);

// 指した後の盤を返す(元は変えない)
function after(s, from, to, piece) {
  const b = [...s.b];
  if (from !== null) {
    if (piece[1] === '♟' && to === s.ep) b[to + (+piece[0] ? -8 : 8)] = '';
    if (piece[1] === '♚' && Math.abs(to - from) === 2) { const r = to > from ? from + 3 : from - 4; b[(from + to) / 2] = b[r]; b[r] = ''; }
    b[from] = '';
  }
  b[to] = piece;
  return { ...s, b, ep: null };
}
const rank = (t, i) => (t ? 8 - Math.floor(i / 9) : Math.floor(i / 9)); // 敵陣の端から何段目か
const stuck = (p, t, i) => ((p === '歩' || p === '香') && rank(t, i) === 0) || (p === '桂' && rank(t, i) < 2);
const safe = (s, t, from, to, piece) => !inCheck(after(s, from, to, piece), t);
function canDrop(s, t, p, to) {
  if (s.b[to] || stuck(p, t, to)) return false;
  if (p === '歩' && s.b.some((q, i) => q === t + '歩' && i % 9 === to % 9)) return false; // 二歩
  if (!safe(s, t, null, to, t + p)) return false;
  if (p === '歩') { const next = after(s, null, to, t + p); if (inCheck(next, 1 - t) && !hasMove(next, 1 - t)) return false; } // 打ち歩詰め
  return true;
}
function hasMove(s, t) {
  return s.b.some((p, i) => p.startsWith(String(t)) && targets(s, i).some(to => safe(s, t, i, to, p)))
    || s.hand[t].some(p => s.b.some((q, to) => canDrop(s, t, p, to)));
}

function playGo(s, m) {
  const t = s.turn, b = s.b, before = b.join();
  const near = i => [i - 9, i + 9, i % 9 ? i - 1 : -1, i % 9 < 8 ? i + 1 : -1].filter(j => j >= 0 && j < 81);
  const group = i => { const g = new Set([i]), edge = new Set(); for (const x of g) for (const y of near(x)) (b[y] === b[i] ? g : edge).add(y); return [g, edge]; };
  if (m.pass) {
    s.passes = (s.passes || 0) + 1; s.prev = before; s.turn = 1 - t;
    if (s.passes < 2) return;
    // 中国ルール(石+地)、コミ6.5。死に石は終局前に取っておく
    const score = [0, 6.5], seen = new Set();
    b.forEach((p, i) => {
      if (p) return score[+p[0]]++;
      if (seen.has(i)) return;
      const [g, edge] = group(i), owners = new Set([...edge].map(j => b[j][0]));
      g.forEach(j => seen.add(j));
      if (owners.size === 1) score[+[...owners][0]] += g.size;
    });
    s.win = score[0] > score[1] ? 0 : 1; s.note = `黒${score[0]} - 白${score[1]}`;
    return;
  }
  const to = Number(m.to), taken = [];
  must(b[to] === '', 'そこには置けません');
  b[to] = t + '●';
  const dead = i => { const [g, edge] = group(i); return [...edge].some(j => !b[j]) ? [] : [...g]; };
  for (const j of near(to)) if (b[j] && b[j] !== b[to]) for (const k of dead(j)) { b[k] = ''; taken.push('●'); }
  must(!dead(to).length, '自殺手は打てません');
  must(b.join() !== s.prev, 'コウです。すぐには取り返せません');
  s.hand[t].push(...taken); s.prev = before; s.passes = 0; s.turn = 1 - t;
}

export function play(game, s, m) {
  must(s.win === null, '対局は終了しています');
  if (game === 'go') return playGo(s, m);
  const t = s.turn, to = Number(m.to);
  let next, ep = null;
  must(Number.isInteger(to) && to >= 0 && to < s.b.length, 'そこには置けません');
  if (m.drop) {
    const i = s.hand[t].indexOf(m.drop);
    must(game === 'shogi' && i >= 0 && canDrop(s, t, m.drop, to), 'そこには打てません(二歩・打ち歩詰め・王手放置など)');
    next = after(s, null, to, t + m.drop);
    s.hand[t].splice(i, 1);
  } else {
    const from = Number(m.from), piece = s.b[from];
    must(piece?.startsWith(String(t)), '自分の駒を選んでください');
    must(targets(s, from).includes(to), 'その駒はそこへ動けません');
    let p = piece.slice(1);
    const hit = s.b[to].slice(1);
    if (game === 'shogi') {
      if (PRO[p] && (rank(t, to) <= 2 || rank(t, from) <= 2) && (m.promote || stuck(p, t, to))) p = PRO[p];
    } else {
      if (p === '♟' && (to < 8 || to >= 56)) p = '♛';
      if (p === '♟' && Math.abs(to - from) === 16) ep = (from + to) / 2;
    }
    next = after(s, from, to, t + p);
    must(!inCheck(next, t), '王手を放置する手は指せません');
    if (game === 'shogi' && hit) s.hand[t].push(Object.keys(PRO).find(k => PRO[k] === hit) || hit);
    s.moved = [...(s.moved || []), from, to];
  }
  s.b = next.b; s.ep = ep; s.turn = 1 - t; s.check = inCheck(s, s.turn);
  if (!hasMove(s, s.turn)) {
    const stalemate = game === 'chess' && !s.check;
    s.win = stalemate ? 'draw' : t; s.note = stalemate ? 'ステイルメイト' : '詰み';
  }
}

const VAL = { 歩: 1, 香: 3, 桂: 3, 銀: 5, 金: 6, 角: 8, 飛: 10, と: 6, 杏: 6, 圭: 6, 全: 6, 馬: 11, 龍: 13, '♟': 1, '♞': 3, '♝': 3, '♜': 5, '♛': 9 };
// AIの強さ 0:ほぼランダム 1:1手読み 2:有力6手の応手まで読む 3:有力20手の応手まで読む
export const aiLevel = bet => (bet > 10000 ? 3 : bet > 1000 ? 2 : bet > 100 ? 1 : 0);

function candidates(game, s) {
  const t = s.turn, moves = [], out = [];
  if (game === 'go') {
    const own = i => [i - 9, i + 9, i % 9 ? i - 1 : -1, i % 9 < 8 ? i + 1 : -1].filter(j => j >= 0 && j < 81).every(j => s.b[j][0] === String(t));
    s.b.forEach((p, to) => { if (!p && !own(to)) moves.push({ to }); });
  } else {
    s.b.forEach((p, from) => { if (p[0] === String(t)) for (const to of targets(s, from)) moves.push({ from, to, promote: true }); });
    for (const drop of new Set(s.hand[t])) s.b.forEach((p, to) => { if (!p) moves.push({ drop, to }); });
  }
  for (const m of moves) {
    const c = structuredClone(s);
    try { play(game, c, m); } catch (e) { if (e instanceof Bad) continue; throw e; }
    out.push({ m, c });
  }
  return out;
}
// side から見た形勢
function evaluate(game, c, side) {
  if (c.win !== null) return c.win === side ? 1e6 : c.win === 'draw' ? 0 : -1e6;
  if (game !== 'go') {
    const sum = t => c.b.reduce((n, p) => n + (p[0] === String(t) ? VAL[p.slice(1)] || 0 : 0), 0) + c.hand[t].reduce((n, p) => n + (VAL[p] || 0), 0);
    return sum(side) - sum(1 - side);
  }
  let score = (c.hand[side].length - c.hand[1 - side].length) * 10;
  const seen = new Set();
  c.b.forEach((p, i) => { // 呼吸点が1つの石の集まりは危ない
    if (!p || seen.has(i)) return;
    const g = new Set([i]), libs = new Set();
    for (const x of g) for (const y of [x - 9, x + 9, x % 9 ? x - 1 : -1, x % 9 < 8 ? x + 1 : -1]) {
      if (y < 0 || y > 80) continue;
      if (!c.b[y]) libs.add(y); else if (c.b[y] === p) g.add(y);
    }
    g.forEach(x => seen.add(x));
    const v = libs.size === 1 ? -4 * g.size : Math.min(libs.size, 4) * 0.3;
    score += +p[0] === side ? v : -v;
  });
  return score;
}
export function aiMove(game, s, level = 1) {
  const t = s.turn;
  if (game === 'go' && s.passes) return play(game, s, { pass: true });
  const list = candidates(game, s);
  if (!list.length) return play(game, s, { pass: true });
  for (const x of list) {
    x.score = Math.random();
    if (level === 0) continue;
    x.score += evaluate(game, x.c, t) + (x.c.check ? 0.5 : 0);
    if (game !== 'go' && attacked(x.c, x.m.to, 1 - t)) x.score -= VAL[x.c.b[x.m.to].slice(1)] || 0;
  }
  list.sort((a, b) => b.score - a.score);
  let best = list[0];
  if (level >= 2) {
    const until = Date.now() + (level === 3 ? 4000 : 2000); // 他の人を待たせすぎない
    let top = -Infinity;
    for (const x of list.slice(0, level === 3 ? 20 : 6)) {
      let worst = evaluate(game, x.c, t);
      if (x.c.win === null) for (const r of candidates(game, x.c)) worst = Math.min(worst, evaluate(game, r.c, t));
      if (worst + Math.random() * 0.3 > top) { top = worst; best = x; }
      if (Date.now() > until) break;
    }
  }
  Object.assign(s, best.c);
}
