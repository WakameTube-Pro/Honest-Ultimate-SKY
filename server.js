import express from 'express';
import { Bad, must, setup, play } from './rules.js';
import pg from 'pg';
import { randomBytes, scrypt, createHash, timingSafeEqual, randomInt } from 'node:crypto';
import { promisify } from 'node:util';

pg.types.setTypeParser(20, Number);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL を設定してください');
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
db.on('error', e => console.error(e));
const kdf = promisify(scrypt);
const sha = s => createHash('sha256').update(s).digest('hex');

await db.query(`
create table if not exists users(uid text primary key, nick text not null, email text unique, pass text not null,
  money bigint not null default 1000 check(money>=0), savings bigint not null default 0 check(savings>=0),
  savings_at timestamptz not null default now(), debt bigint not null default 0 check(debt>=0),
  worked_at timestamptz, company int);
create unique index if not exists u_uid on users(lower(uid));
create unique index if not exists u_nick on users(lower(nick));
create table if not exists sessions(token text primary key, uid text not null, expires timestamptz not null);
create table if not exists items(id serial primary key, seller text not null, title text not null, body text, price int not null, buyer text);
create table if not exists companies(id serial primary key, name text unique not null, owner text not null, money bigint not null check(money>=0));
create table if not exists chats(id serial primary key, uid text not null, body text not null, at timestamptz default now());
create table if not exists codes(id serial primary key, uid text not null, title text not null, body text not null, at timestamptz default now());
alter table users add column if not exists bonus_on date;
alter table chats add column if not exists dest text;
create table if not exists shares(uid text, company int, qty int not null check(qty>=0), primary key(uid,company));
create table if not exists jobs(id serial primary key, uid text not null, title text not null, reward int not null, worker text, done boolean not null default false);
create table if not exists ledger(id serial primary key, uid text not null, diff bigint not null, action text, at timestamptz default now());
create or replace function log_money() returns trigger language plpgsql as $$ begin
  insert into ledger(uid,diff,action) values(new.uid,new.money-old.money,current_setting('husky.action',true)); return new; end $$;
create or replace trigger t_money after update of money on users for each row when (old.money<>new.money) execute function log_money();
alter table users add column if not exists banned boolean not null default false;
alter table chats add column if not exists room text not null default '広場';
create table if not exists auctions(id serial primary key, seller text not null, title text not null, price int not null, bidder text, ends timestamptz not null, done boolean not null default false);
create table if not exists tickets(id serial primary key, uid text not null, day date not null);
create table if not exists news(id serial primary key, body text not null, at timestamptz default now());
create table if not exists gov(id int primary key, money bigint not null);
insert into gov values(1,0) on conflict do nothing;
alter table users add column if not exists title text not null default '';
alter table users add column if not exists bio text not null default '';
alter table users add column if not exists fished_at timestamptz;
alter table items add column if not exists value int;
alter table users add column if not exists edu int not null default 0;
alter table gov add column if not exists rate int not null default 5;
alter table gov add column if not exists paid_on date;
create table if not exists ballots(voter text primary key, cand text not null);
create table if not exists polls(id serial primary key, uid text not null, title text not null);
create table if not exists pollvotes(poll int, uid text, yes boolean not null, primary key(poll,uid));
create table if not exists reports(id serial primary key, uid text not null, body text not null, at timestamptz default now());
alter table users add column if not exists bj jsonb;
alter table users add column if not exists pk jsonb;
alter table users add column if not exists hl jsonb;
create table if not exists boards(id serial primary key, game text not null, black text not null, white text not null, state jsonb not null);
create table if not exists inquiries(id serial primary key, uid text, email text, subject text not null, body text not null, reply text, at timestamptz default now());
create table if not exists props(id serial primary key, uid text not null, kind int not null, at timestamptz not null default now());
`);

const str = (v, max, label) => { must(typeof v === 'string' && v.trim() && v.length <= max, `${label}は1〜${max}文字です`); return v.trim(); };
const num = (v, max = 1e9) => { const n = Number(v); must(Number.isInteger(n) && n >= 1 && n <= max, `1〜${max}の整数を入力してください`); return n; };

// shortcut: 全書き込みを1つのロックで直列化(二重払い防止)。利用者が増えて遅くなったら行ロックに変える
async function tx(fn) {
  const c = await db.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(1)');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) { await c.query('rollback'); throw e; }
  finally { c.release(); }
}
async function pay(c, uid, amount) {
  const r = await c.query('update users set money=money-$1 where uid=$2 and money>=$1', [amount, uid]);
  must(r.rowCount, '残高が足りません');
}
const give = (c, uid, amount) => c.query('update users set money=money+$1 where uid=$2', [amount, uid]);

async function stock(c, id) {
  const r = (await c.query('select money,(select coalesce(sum(qty),0) from shares where company=$1) as total from companies where id=$1', [id])).rows[0];
  must(r, '会社がありません');
  return { money: r.money, total: Number(r.total) };
}

const post = (c, body) => c.query('insert into news(body) values($1)', [body]);
const taxed = async (c, uid, amount) => {
  const tax = Math.floor(amount * (await c.query('select rate from gov')).rows[0].rate / 100);
  await c.query('update gov set money=money+$1', [tax]);
  await give(c, uid, amount - tax);
};
// 締切済みのオークションと宝くじは、次のアクセス時にまとめて精算する
async function settle(c) {
  await c.query(`select set_config('husky.action','settle',true)`);
  for (const a of (await c.query('update auctions set done=true where not done and ends<=now() returning *')).rows) {
    if (!a.bidder) continue;
    await taxed(c, a.seller, a.price);
    await c.query('insert into items(seller,title,body,price,buyer) values($1,$2,$3,$4,$5)', [a.seller, a.title, 'オークション落札品', a.price, a.bidder]);
    await post(c, `オークション「${a.title}」が${a.price}で落札されました`);
  }
  const old = (await c.query(`delete from tickets where day<(now() at time zone 'Asia/Tokyo')::date returning uid,day::text`)).rows;
  for (const day of new Set(old.map(t => t.day))) {
    const list = old.filter(t => t.day === day), win = list[randomInt(list.length)].uid;
    await taxed(c, win, list.length * 100);
    const u = (await c.query('select nick from users where uid=$1', [win])).rows[0];
    await post(c, `宝くじ(${day})の当選者は ${u.nick} さん！ 賞金総額 ${list.length * 100}（税引前）`);
  }
}
async function target(c, me, name) {
  must(me.admin, '管理者だけの操作です');
  const u = (await c.query('select uid from users where lower(uid)=lower($1) or lower(nick)=lower($1)', [str(name, 20, '相手')])).rows[0];
  must(u && u.uid !== me.uid, '相手が見つかりません');
  return u.uid;
}

const mayor = async c => (await c.query(`select b.cand from ballots b join users u on u.uid=b.cand where not u.banned group by b.cand order by count(*) desc, b.cand limit 1`)).rows[0]?.cand;
const FISH = [['長ぐつ', 1], ['アジ', 40], ['タイ', 120], ['マグロ', 400], ['空飛ぶクジラ', 2000]];
const PROPS = [[1000, 5], [5000, 30], [20000, 140]]; // [価格, 1時間の収入]
const TITLES = [['見習い商人', 500], ['実業家', 3000], ['大富豪', 10000], ['空の王', 50000]];

const stake = v => (v === 0 || v === '0' ? 0 : num(v, 100));
// 賭け金は先に引き、当たりだけ払い戻す
async function wager(c, me, b) { const bet = stake(b.bet); await pay(c, me.uid, bet); return bet; }
const card = () => randomInt(1, 14);
const total = h => { const t = h.reduce((s, n) => s + Math.min(n, 10), 0); return h.includes(1) && t <= 11 ? t + 10 : t; };
const show = h => h.map(n => ({ 1: 'A', 11: 'J', 12: 'Q', 13: 'K' }[n] || n)).join(' ');
const setBJ = (c, uid, v) => c.query('update users set bj=$1 where uid=$2', [v && JSON.stringify(v), uid]);
function chinchiro() {
  const d = [1, 2, 3].map(() => randomInt(1, 7)).sort(), [x, y, z] = d;
  const score = x === z ? 90 + x : x === y ? z : y === z ? x : d.join('') === '456' ? 80 : d.join('') === '123' ? -1 : 0;
  return { text: d.join('・'), score };
}

const draw = used => { let n; do n = randomInt(52); while (used.includes(n)); used.push(n); return n; };
function poker(h) {
  const r = h.map(n => n % 13 + 1).sort((a, b) => a - b), cnt = {};
  r.forEach(n => cnt[n] = (cnt[n] || 0) + 1);
  const same = Object.values(cnt).sort((a, b) => b - a), flush = new Set(h.map(n => Math.floor(n / 13))).size === 1;
  const straight = same[0] === 1 && (r[4] - r[0] === 4 || r.join() === '1,10,11,12,13');
  if (straight && flush) return ['ストレートフラッシュ', 50];
  if (same[0] === 4) return ['フォーカード', 25];
  if (same[0] === 3 && same[1] === 2) return ['フルハウス', 9];
  if (flush) return ['フラッシュ', 6];
  if (straight) return ['ストレート', 4];
  if (same[0] === 3) return ['スリーカード', 3];
  if (same[1] === 2) return ['ツーペア', 2];
  if (Object.keys(cnt).some(k => cnt[k] === 2 && (k == 1 || k >= 11))) return ['Jacks以上のペア', 1];
  return ['役なし', 0];
}
const actions = {
  async newgame(c, me, b) {
    must(['shogi', 'chess', 'go'].includes(b.game), 'ゲームを選んでください');
    let other = me.uid;
    if (b.to) other = (await c.query('select uid from users where lower(uid)=lower($1) or lower(nick)=lower($1)', [str(b.to, 20, '相手')])).rows[0]?.uid;
    must(other, '相手が見つかりません');
    await c.query('insert into boards(game,black,white,state) values($1,$2,$3,$4)', [b.game, me.uid, other, JSON.stringify(setup(b.game))]);
  },
  async move(c, me, b) {
    const g = (await c.query('select * from boards where id=$1 and (black=$2 or white=$2)', [num(b.id), me.uid])).rows[0];
    must(g && g.state.win === null, '対局がありません');
    must([g.black, g.white][g.state.turn] === me.uid, '相手の番です');
    play(g.game, g.state, b);
    await c.query('update boards set state=$1 where id=$2', [JSON.stringify(g.state), g.id]);
  },
  async endgame(c, me, b) { await c.query('delete from boards where id=$1 and (black=$2 or white=$2)', [num(b.id), me.uid]); },
  async pdeal(c, me, b) {
    must(!me.pk, '勝負の途中です');
    const bet = await wager(c, me, b), used = [];
    await c.query('update users set pk=$1 where uid=$2', [JSON.stringify({ bet, hand: [1, 2, 3, 4, 5].map(() => draw(used)) }), me.uid]);
    return '残す札を選んで交換してください';
  },
  async pdraw(c, me, b) {
    must(me.pk && Array.isArray(b.hold), '先にカードを配ってください');
    const used = [...me.pk.hand], hand = me.pk.hand.map((n, i) => b.hold.includes(i) ? n : draw(used));
    const [name, mult] = poker(hand), got = me.pk.bet * mult;
    if (got) await give(c, me.uid, got);
    await c.query('update users set pk=null where uid=$1', [me.uid]);
    return `${hand.map(n => '♠♥♦♣'[Math.floor(n / 13)] + (n % 13 + 1)).join(' ')} → ${name}${got ? ` 払い戻し${got}` : ''}`;
  },
  async hlstart(c, me, b) {
    must(!me.hl, '勝負の途中です');
    const bet = await wager(c, me, b);
    await c.query('update users set hl=$1 where uid=$2', [JSON.stringify({ bet, card: card() }), me.uid]);
    return 'カードをめくりました';
  },
  // 当たりにくい側ほど高配当。同じ数は負け
  async hlguess(c, me, b) {
    must(me.hl, '先にカードをめくってください');
    const { bet, card: a } = me.hl, ways = b.high ? 13 - a : a - 1;
    must(ways > 0, 'その予想は当たりません。反対を選んでください');
    const n = card(), win = b.high ? n > a : n < a, got = win ? Math.floor(bet * 12.3 / ways) : 0;
    if (got) await give(c, me.uid, got);
    await c.query('update users set hl=null where uid=$1', [me.uid]);
    return `次は${n}。${win ? `当たり！ ${got}` : 'はずれ'}`;
  },
  async roulette(c, me, b) {
    const bet = await wager(c, me, b), n = randomInt(37);
    const red = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36].includes(n);
    let mult;
    if (b.pick === 'red') mult = red ? 2 : 0;
    else if (b.pick === 'black') mult = n && !red ? 2 : 0;
    else { const p = Number(b.pick); must(b.pick !== '' && Number.isInteger(p) && p >= 0 && p <= 36, '0〜36を指定してください'); mult = p === n ? 36 : 0; }
    if (mult) await give(c, me.uid, bet * mult);
    return `出目は${n}（${n ? red ? '赤' : '黒' : '緑'}）${mult ? `当たり！${bet * mult}` : 'はずれ'}`;
  },
  async race(c, me, b) {
    const horses = [[40, 2.2], [25, 3.5], [18, 5], [12, 7.5], [5, 18]], h = Number(b.horse);
    must(horses[h], '馬を選んでください');
    const bet = await wager(c, me, b);
    let r = randomInt(100), win = 0;
    while (r >= horses[win][0]) r -= horses[win++][0];
    const got = win === h ? Math.floor(bet * horses[h][1]) : 0;
    if (got) await give(c, me.uid, got);
    return `1着は${win + 1}番！${got ? `的中 ${got}` : 'はずれ'}`;
  },
  async chinchiro(c, me, b) {
    const bet = await wager(c, me, b), you = chinchiro(), cpu = chinchiro();
    const got = you.score > cpu.score ? bet * 2 : you.score === cpu.score ? bet : 0;
    if (got) await give(c, me.uid, got);
    return `あなた ${you.text} / 親 ${cpu.text} ${got > bet ? '勝ち！' : got ? '引き分け' : '負け'}`;
  },
  async deal(c, me, b) {
    must(!me.bj, '勝負の途中です');
    const bet = await wager(c, me, b);
    await setBJ(c, me.uid, { bet, hand: [card(), card()], up: card() });
    return '配りました';
  },
  async hit(c, me) {
    must(me.bj, '先にカードを配ってください');
    const g = me.bj; g.hand.push(card());
    const bust = total(g.hand) > 21;
    await setBJ(c, me.uid, bust ? null : g);
    return bust ? `${show(g.hand)}（${total(g.hand)}）バースト！負け` : 'カードを引きました';
  },
  async stand(c, me) {
    must(me.bj, '先にカードを配ってください');
    const { bet, hand, up } = me.bj, dealer = [up];
    while (total(dealer) < 17) dealer.push(card());
    const p = total(hand), d = total(dealer), got = d > 21 || p > d ? bet * 2 : p === d ? bet : 0;
    if (got) await give(c, me.uid, got);
    await setBJ(c, me.uid, null);
    return `あなた${p} / 親 ${show(dealer)}（${d}） ${got > bet ? '勝ち！' : got ? '引き分け' : '負け'}`;
  },
  async study(c, me) {
    must(me.edu < 5, '最高レベルです');
    const cost = 500 * (me.edu + 1);
    await pay(c, me.uid, cost);
    await c.query('update gov set money=money+$1', [cost]);
    await c.query('update users set edu=edu+1 where uid=$1', [me.uid]);
    return '資格を取得しました。給料が30増えます';
  },
  async vote(c, me, b) {
    const r = await c.query('insert into ballots select $1,uid from users where uid=$2 and not banned on conflict(voter) do update set cand=excluded.cand', [me.uid, String(b.id)]);
    must(r.rowCount, '投票できません');
  },
  async settax(c, me, b) {
    must(await mayor(c) === me.uid, '市長だけができます');
    const rate = Number(b.rate);
    must(Number.isInteger(rate) && rate >= 0 && rate <= 20, '税率は0〜20%です');
    await c.query('update gov set rate=$1', [rate]);
    await post(c, `市長が税率を${rate}%に変更しました`);
  },
  async subsidy(c, me, b) {
    must(await mayor(c) === me.uid, '市長だけができます');
    const a = num(b.amount, 500);
    const u = (await c.query('select uid,nick from users where (lower(uid)=lower($1) or lower(nick)=lower($1)) and not banned', [str(b.to, 20, '相手')])).rows[0];
    must(u && u.uid !== me.uid, '自分以外の住民を指定してください');
    const r = await c.query(`update gov set money=money-$1, paid_on=(now() at time zone 'Asia/Tokyo')::date
      where money>=$1 and paid_on is distinct from (now() at time zone 'Asia/Tokyo')::date`, [a]);
    must(r.rowCount, '給付は1日1回で、国庫の残高までです');
    await give(c, u.uid, a);
    await post(c, `市長が${u.nick}さんに${a}を給付しました`);
  },
  async donate(c, me, b) {
    const a = num(b.amount);
    await pay(c, me.uid, a);
    await c.query('update gov set money=money+$1', [a]);
  },
  async poll(c, me, b) { await c.query('insert into polls(uid,title) values($1,$2)', [me.uid, str(b.title, 100, '議題')]); },
  async answer(c, me, b) {
    const r = await c.query('insert into pollvotes select id,$2,$3 from polls where id=$1 on conflict(poll,uid) do update set yes=excluded.yes', [num(b.id), me.uid, b.yes === true]);
    must(r.rowCount, '投票できません');
  },
  async gift(c, me, b) {
    const u = (await c.query('select uid from users where lower(uid)=lower($1) or lower(nick)=lower($1)', [str(b.to, 20, '相手')])).rows[0];
    must(u && u.uid !== me.uid, '相手が見つかりません');
    const r = await c.query('update items set buyer=$1 where id=$2 and buyer=$3', [u.uid, num(b.id), me.uid]);
    must(r.rowCount, '贈れません');
  },
  async report(c, me, b) { await c.query('insert into reports(uid,body) values($1,$2)', [me.uid, str(b.body, 500, '内容')]); },
  async answerinq(c, me, b) {
    must(me.admin, '管理者だけの操作です');
    const r = await c.query('update inquiries set reply=$1 where id=$2', [str(b.reply, 1000, '返信'), num(b.id)]);
    must(r.rowCount, 'お問い合わせがありません');
  },
  async fish(c, me) {
    const r = await c.query(`update users set fished_at=now() where uid=$1 and (fished_at is null or fished_at<now()-interval '5 minutes')`, [me.uid]);
    must(r.rowCount, '釣りは5分に1回です');
    const n = randomInt(100), [name, value] = FISH[n < 25 ? 0 : n < 65 ? 1 : n < 90 ? 2 : n < 99 ? 3 : 4];
    await c.query(`insert into items(seller,title,body,price,buyer,value) values($1,$2,'釣った獲物',$3,$1,$3)`, [me.uid, name, value]);
    return `${name}が釣れた！フリマの持ち物に入りました`;
  },
  async scrap(c, me, b) {
    const i = (await c.query('delete from items where id=$1 and buyer=$2 and value is not null returning value', [num(b.id), me.uid])).rows[0];
    must(i, '売れません');
    await give(c, me.uid, i.value);
  },
  async buyprop(c, me, b) {
    const p = PROPS[b.kind];
    must(p, '物件がありません');
    await pay(c, me.uid, p[0]);
    await c.query('insert into props(uid,kind) values($1,$2)', [me.uid, Number(b.kind)]);
  },
  async collect(c, me) {
    const rows = (await c.query(`select id,kind,least(24,floor(extract(epoch from now()-at)/3600))::int as h from props where uid=$1 and at<=now()-interval '1 hour'`, [me.uid])).rows;
    must(rows.length, 'まだ回収できる収入がありません(1時間ごと)');
    const sum = rows.reduce((t, p) => t + p.h * PROPS[p.kind][1], 0);
    await c.query('update props set at=now() where id=any($1)', [rows.map(p => p.id)]);
    await give(c, me.uid, sum);
    return `家賃収入${sum}を回収しました`;
  },
  async title(c, me, b) {
    const t = TITLES[b.i];
    must(t && me.title !== t[0], '購入できません');
    await pay(c, me.uid, t[1]);
    await c.query('update gov set money=money+$1', [t[1]]);
    await c.query('update users set title=$1 where uid=$2', [t[0], me.uid]);
  },
  async profile(c, me, b) {
    await c.query('update users set bio=$1 where uid=$2', [str(b.bio, 100, 'ひとこと'), me.uid]);
  },
  async auction(c, me, b) {
    await c.query(`insert into auctions(seller,title,price,ends) values($1,$2,$3,now()+$4*interval '1 hour')`,
      [me.uid, str(b.title, 50, '商品名'), num(b.price), num(b.hours, 72)]);
  },
  async bid(c, me, b) {
    const amount = num(b.amount);
    const a = (await c.query('select * from auctions where id=$1 and not done and ends>now()', [num(b.id)])).rows[0];
    must(a && a.seller !== me.uid, '入札できません');
    must(a.bidder ? amount > a.price : amount >= a.price, '金額が低すぎます');
    if (a.bidder) await give(c, a.bidder, a.price);
    await pay(c, me.uid, amount);
    await c.query('update auctions set price=$1, bidder=$2 where id=$3', [amount, me.uid, a.id]);
  },
  async ticket(c, me, b) {
    const q = num(b.qty, 10);
    await pay(c, me.uid, q * 100);
    await c.query(`insert into tickets(uid,day) select $1,(now() at time zone 'Asia/Tokyo')::date from generate_series(1,$2::int)`, [me.uid, q]);
  },
  async news(c, me, b) {
    must(me.admin, '管理者だけの操作です');
    await post(c, '【お知らせ】' + str(b.body, 300, '本文'));
  },
  async ban(c, me, b) {
    const uid = await target(c, me, b.name);
    await c.query('update users set banned=not banned where uid=$1', [uid]);
    await c.query('delete from sessions where uid=$1', [uid]);
    return '停止状態を切り替えました';
  },
  async reset(c, me, b) {
    const uid = await target(c, me, b.name);
    must(typeof b.password === 'string' && b.password.length >= 8 && b.password.length <= 100, 'パスワードは8〜100文字です');
    const s = randomBytes(16).toString('hex');
    await c.query('update users set pass=$1 where uid=$2', [s + ':' + (await kdf(b.password, s, 64)).toString('hex'), uid]);
    await c.query('delete from sessions where uid=$1', [uid]);
  },
  async work(c, me) {
    must(!me.worked_at || Date.now() - me.worked_at > 3600e3, '仕事は1時間に1回です');
    await c.query('update users set worked_at=now() where uid=$1', [me.uid]);
    if (me.company) await c.query('update companies set money=money+100 where id=$1', [me.company]);
    const wage = (me.company ? 150 : 100) + me.edu * 30;
    await give(c, me.uid, wage);
    return `給料${wage}を受け取りました`;
  },
  async transfer(c, me, b) {
    const to = str(b.to, 20, '送金先'), a = num(b.amount);
    const u = (await c.query('select uid from users where lower(uid)=lower($1) or lower(nick)=lower($1)', [to])).rows[0];
    must(u && u.uid !== me.uid, '送金先が見つかりません');
    await pay(c, me.uid, a); await give(c, u.uid, a);
  },
  async deposit(c, me, b) {
    const a = num(b.amount);
    await pay(c, me.uid, a);
    await c.query('update users set savings=savings+$1 where uid=$2', [a, me.uid]);
  },
  async withdraw(c, me, b) {
    const a = num(b.amount);
    must(me.savings >= a, '預金が足りません');
    await c.query('update users set savings=savings-$1, money=money+$1 where uid=$2', [a, me.uid]);
  },
  async borrow(c, me, b) {
    const a = num(b.amount, 5000), debt = me.debt + Math.ceil(a * 11 / 10);
    must(debt <= 5500, '借入の上限を超えます');
    await c.query('update users set debt=$1, money=money+$2 where uid=$3', [debt, a, me.uid]);
  },
  async repay(c, me, b) {
    const a = Math.min(num(b.amount), me.debt);
    must(a > 0, '借金はありません');
    await pay(c, me.uid, a);
    await c.query('update users set debt=debt-$1 where uid=$2', [a, me.uid]);
  },
  async sell(c, me, b) {
    await c.query('insert into items(seller,title,body,price) values($1,$2,$3,$4)',
      [me.uid, str(b.title, 50, '商品名'), str(b.body, 500, '説明'), num(b.price)]);
  },
  async buy(c, me, b) {
    const i = (await c.query('select * from items where id=$1 and buyer is null', [num(b.id)])).rows[0];
    must(i && i.seller !== me.uid, '購入できません');
    await pay(c, me.uid, i.price); await taxed(c, i.seller, i.price);
    await c.query('update items set buyer=$1 where id=$2', [me.uid, i.id]);
  },
  async found(c, me, b) {
    const name = str(b.name, 30, '会社名');
    must(!(await c.query('select 1 from companies where lower(name)=lower($1)', [name])).rowCount, 'その会社名は使われています');
    await pay(c, me.uid, 1000);
    const r = await c.query('insert into companies(name,owner,money) values($1,$2,1000) returning id', [name, me.uid]);
    await c.query('update users set company=$1 where uid=$2', [r.rows[0].id, me.uid]);
  },
  async join(c, me, b) {
    const id = num(b.id);
    must((await c.query('select 1 from companies where id=$1', [id])).rowCount, '会社がありません');
    await c.query('update users set company=$1 where uid=$2', [id, me.uid]);
  },
  async invest(c, me, b) {
    const a = num(b.amount);
    must(me.company, '先に会社に入ってください');
    await pay(c, me.uid, a);
    await c.query('update companies set money=money+$1 where id=$2', [a, me.company]);
  },
  async salary(c, me, b) {
    const a = num(b.amount), id = num(b.id);
    const co = (await c.query('select * from companies where id=$1 and owner=$2', [id, me.uid])).rows[0];
    must(co, '社長だけが支給できます');
    const members = (await c.query('select uid from users where company=$1', [id])).rows;
    must(members.length && co.money >= a * members.length, '会社の資金が足りないか、社員がいません');
    await c.query('update companies set money=money-$1 where id=$2', [a * members.length, id]);
    for (const m of members) await give(c, m.uid, a);
  },
  async chat(c, me, b) { await c.query('insert into chats(uid,body,room) values($1,$2,$3)', [me.uid, str(b.body, 300, 'メッセージ'), str(b.room, 20, '部屋名')]); },
  async code(c, me, b) {
    must(typeof b.body === 'string' && b.body.trim() && b.body.length <= 10000, 'コードは1〜10000文字です');
    await c.query('insert into codes(uid,title,body) values($1,$2,$3)', [me.uid, str(b.title, 50, 'タイトル'), b.body]);
  },
  async bonus(c, me) {
    const r = await c.query(`update users set bonus_on=(now() at time zone 'Asia/Tokyo')::date where uid=$1 and bonus_on is distinct from (now() at time zone 'Asia/Tokyo')::date`, [me.uid]);
    must(r.rowCount, '今日は受け取り済みです');
    const extra = Math.min(500, Math.floor((await c.query('select money from gov')).rows[0].money * 0.01));
    await c.query('update gov set money=money-$1', [extra]);
    await give(c, me.uid, 200 + extra);
    return `ログインボーナス${200 + extra}`;
  },
  async leave(c, me) { await c.query('update users set company=null where uid=$1', [me.uid]); },
  // 株価は会社資金÷発行数。買いは切り上げ、売りは切り捨て(お金が増えないように)
  async buyshare(c, me, b) {
    const id = num(b.id), q = num(b.qty, 10000), s = await stock(c, id);
    const cost = s.total ? Math.max(q, Math.ceil(s.money * q / s.total)) : s.money + 10 * q;
    await pay(c, me.uid, cost);
    await c.query('update companies set money=money+$1 where id=$2', [cost, id]);
    await c.query('insert into shares values($1,$2,$3) on conflict(uid,company) do update set qty=shares.qty+$3', [me.uid, id, q]);
    return `${q}株を${cost}で購入`;
  },
  async sellshare(c, me, b) {
    const id = num(b.id), q = num(b.qty, 10000), s = await stock(c, id);
    const r = await c.query('update shares set qty=qty-$3 where uid=$1 and company=$2 and qty>=$3', [me.uid, id, q]);
    must(r.rowCount, '株が足りません');
    const got = Math.floor(s.money * q / s.total);
    await c.query('update companies set money=money-$1 where id=$2', [got, id]);
    await give(c, me.uid, got);
    return `${q}株を${got}で売却`;
  },
  async relist(c, me, b) {
    const r = await c.query('update items set seller=$1, buyer=null, price=$2 where id=$3 and buyer=$1', [me.uid, num(b.price), num(b.id)]);
    must(r.rowCount, '出品できません');
  },
  async postjob(c, me, b) {
    const reward = num(b.reward);
    await pay(c, me.uid, reward);
    await c.query('insert into jobs(uid,title,reward) values($1,$2,$3)', [me.uid, str(b.title, 200, '依頼内容'), reward]);
  },
  async takejob(c, me, b) {
    const r = await c.query('update jobs set worker=$1 where id=$2 and worker is null and not done and uid<>$1', [me.uid, num(b.id)]);
    must(r.rowCount, '受けられません');
  },
  async quitjob(c, me, b) {
    await c.query('update jobs set worker=null where id=$1 and worker=$2 and not done', [num(b.id), me.uid]);
  },
  async approve(c, me, b) {
    const j = (await c.query('update jobs set done=true where id=$1 and uid=$2 and worker is not null and not done returning *', [num(b.id), me.uid])).rows[0];
    must(j, '承認できません');
    await give(c, j.worker, j.reward);
  },
  async canceljob(c, me, b) {
    const j = (await c.query('delete from jobs where id=$1 and uid=$2 and worker is null and not done returning *', [num(b.id), me.uid])).rows[0];
    must(j, '取り消せません');
    await give(c, me.uid, j.reward);
  },
  async dm(c, me, b) {
    const to = str(b.to, 20, '相手');
    const u = (await c.query('select uid from users where lower(uid)=lower($1) or lower(nick)=lower($1)', [to])).rows[0];
    must(u, '相手が見つかりません');
    await c.query('insert into chats(uid,dest,body) values($1,$2,$3)', [me.uid, u.uid, str(b.body, 300, 'メッセージ')]);
  },
  async remove(c, me, b) {
    const q = { chat: 'delete from chats where id=$1 and (uid=$2 or ($3 and dest is null))',
      item: 'delete from items where id=$1 and buyer is null and (seller=$2 or $3)',
      code: 'delete from codes where id=$1 and (uid=$2 or $3)' };
    must(Object.hasOwn(q, b.type), '削除できません');
    must((await c.query(q[b.type], [num(b.id), me.uid, me.admin])).rowCount, '削除できません');
  },
  async password(c, me, b) {
    must(typeof b.old === 'string' && b.old.length <= 100, '今のパスワードを入力してください');
    must(typeof b.password === 'string' && b.password.length >= 8 && b.password.length <= 100, 'パスワードは8〜100文字です');
    const [salt, hash] = (await c.query('select pass from users where uid=$1', [me.uid])).rows[0].pass.split(':');
    must(timingSafeEqual(await kdf(b.old, salt, 64), Buffer.from(hash, 'hex')), '今のパスワードが違います');
    const s = randomBytes(16).toString('hex');
    await c.query('update users set pass=$1 where uid=$2', [s + ':' + (await kdf(b.password, s, 64)).toString('hex'), me.uid]);
    await c.query('delete from sessions where uid=$1 and token<>$2', [me.uid, me.session]);
  },
  async slot(c, me, b) {
    const bet = stake(b.bet);
    must(me.money >= bet, '残高が足りません');
    const r = [0, 0, 0].map(() => ['🍒', '🔔', '⭐', '🍋', '💎'][randomInt(5)]), kinds = new Set(r).size;
    if (kinds === 1) await give(c, me.uid, bet * 10);
    if (kinds === 3) await pay(c, me.uid, bet);
    return `${r.join('')} ${['大当たり！', 'セーフ', 'はずれ'][kinds - 1]}`;
  },
  async dice(c, me, b) {
    const bet = stake(b.bet), pick = Number(b.pick);
    must([0, 1].includes(pick), '丁か半を選んでください');
    must(me.money >= bet, '残高が足りません');
    const a = randomInt(1, 7), d = randomInt(1, 7), win = (a + d) % 2 === pick;
    if (win) await give(c, me.uid, bet); else await pay(c, me.uid, bet);
    return `${a}と${d}、${win ? '勝ち！' : '負け'}`;
  },
  async janken(c, me, b) {
    const bet = stake(b.bet), hand = Number(b.hand);
    must([0, 1, 2].includes(hand), '手を選んでください');
    must(me.money >= bet, '残高が足りません');
    const cpu = randomInt(3), r = (hand - cpu + 3) % 3; // 2=勝ち 1=負け
    if (r === 2) await give(c, me.uid, bet);
    if (r === 1) await pay(c, me.uid, bet);
    return `相手は${['グー', 'チョキ', 'パー'][cpu]}。${['あいこ', '負け', '勝ち'][r]}！`;
  },
};

const views = {
  home: `select nick,title, money+savings-debt as total from users where not banned order by total desc limit 10`,
  history: `select diff,action,to_char(at at time zone 'Asia/Tokyo','MM/DD HH24:MI') as at from ledger where uid=$1 order by id desc limit 50`,
  market: `select i.id,i.title,i.body,i.price,u.nick,i.buyer,i.value,i.seller=$1 as mine,i.buyer=$1 as owned from items i join users u on u.uid=i.seller
    where i.buyer is null or i.buyer=$1 order by i.id desc limit 100`,
  company: `select c.id,c.name,c.money,u.nick,(select count(*) from users m where m.company=c.id) as members,
    (select coalesce(sum(qty),0) from shares s where s.company=c.id) as total,
    coalesce((select qty from shares s where s.company=c.id and s.uid=$1),0) as held
    from companies c join users u on u.uid=c.owner order by c.id desc limit 50`,
  jobs: `select j.*,u.nick,w.nick as wnick,j.uid=$1 as mine,j.worker=$1 as working from jobs j join users u on u.uid=j.uid
    left join users w on w.uid=j.worker where not j.done order by j.id desc limit 50`,
  chat: `select t.id,u.nick,t.body,t.uid=$1 as mine from chats t join users u using(uid) where t.dest is null and t.room=$2 order by t.id desc limit 50`,
  dm: `select t.id,u.nick,d.nick as dnick,t.body,t.uid=$1 as mine from chats t join users u on u.uid=t.uid join users d on d.uid=t.dest
    where t.uid=$1 or t.dest=$1 order by t.id desc limit 50`,
  code: `select t.id,u.nick,t.title,t.body,t.uid=$1 as mine from codes t join users u using(uid) order by t.id desc limit 30`,
  auction: `select a.id,a.title,a.price,u.nick,w.nick as wnick,to_char(a.ends at time zone 'Asia/Tokyo','MM/DD HH24:MI') as ends
    from auctions a join users u on u.uid=a.seller left join users w on w.uid=a.bidder where not a.done order by a.ends limit 50`,
  news: `select body,to_char(at at time zone 'Asia/Tokyo','MM/DD HH24:MI') as at from news order by id desc limit 50`,
  game: null,
  school: null,
  casino: null,
  contact: `select q.id,q.subject,q.body,q.reply,q.email,u.uid,to_char(q.at at time zone 'Asia/Tokyo','MM/DD HH24:MI') as at
    from inquiries q left join users u on u.uid=q.uid where $1::text is null or q.uid=$1 order by q.id desc limit 100`,
  board: `select g.*,a.nick as an,w.nick as wn from boards g join users a on a.uid=g.black join users w on w.uid=g.white
    where g.black=$1 or g.white=$1 order by g.id desc limit 10`,
  city: `select u.uid,u.nick,count(b.voter)::int as votes,(select rate from gov) as rate,(select money from gov) as treasury
    from users u left join ballots b on b.cand=u.uid where not u.banned group by u.uid order by votes desc,u.uid limit 100`,
  poll: `select p.id,p.title,u.nick,count(v.uid) filter(where v.yes)::int as yes,count(v.uid) filter(where not v.yes)::int as no,
    bool_or(v.yes) filter(where v.uid=$1) as my from polls p join users u on u.uid=p.uid left join pollvotes v on v.poll=p.id
    group by p.id,u.nick order by p.id desc limit 50`,
  police: `select r.body,u.nick,to_char(r.at at time zone 'Asia/Tokyo','MM/DD HH24:MI') as at from reports r join users u on u.uid=r.uid
    where $1::text is null or r.uid=$1 order by r.id desc limit 50`,
  props: `select kind,count(*)::int as n from props where uid=$1 group by kind order by kind`,
  people: `select uid,nick,title,bio,uid=$1 as mine from users where not banned order by nick limit 200`,
  settings: null,
};

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }), express.static('public'));
const token = req => (req.headers.cookie || '').match(/(?:^|; )s=([a-f0-9]{64})/)?.[1] || '';

async function login(res, uid) {
  const t = randomBytes(32).toString('hex');
  await db.query(`insert into sessions values($1,$2,now()+interval '30 days')`, [sha(t), uid]);
  res.cookie('s', t, { httpOnly: true, sameSite: 'strict', secure: !!process.env.RENDER, maxAge: 30 * 864e5 });
  res.json({});
}
const hits = new Map();
setInterval(() => hits.clear(), 60e3);
const limit = (req, res, next) => {
  const n = (hits.get(req.ip) || 0) + 1; hits.set(req.ip, n);
  n > 10 ? res.status(429).json({ error: '少し待ってから試してください' }) : next();
};

app.post('/api/register', limit, async (req, res) => {
  const b = req.body || {};
  const uid = str(b.uid, 20, 'ID'), nick = str(b.nick, 20, 'ニックネーム');
  must(/^\w{3,20}$/.test(uid), 'IDは半角英数字と_で3〜20文字です');
  must(!nick.includes('@'), 'ニックネームに@は使えません');
  const email = String(b.email || '').trim().toLowerCase() || null;
  must(!email || /^[^@\s]+@[^@\s]+$/.test(email), 'メールの形式が違います');
  must(typeof b.password === 'string' && b.password.length >= 8 && b.password.length <= 100, 'パスワードは8〜100文字です');
  const salt = randomBytes(16).toString('hex');
  const pass = salt + ':' + (await kdf(b.password, salt, 64)).toString('hex');
  await tx(async c => {
    const dup = await c.query(`select 1 from users where lower(uid) in (lower($1),lower($2))
      or lower(nick) in (lower($1),lower($2)) or email=$3`, [uid, nick, email]);
    must(!dup.rowCount, 'ID・ニックネーム・メールのどれかが使われています');
    await c.query('insert into users(uid,nick,email,pass) values($1,$2,$3,$4)', [uid, nick, email, pass]);
  });
  await login(res, uid);
});
app.post('/api/login', limit, async (req, res) => {
  const { name, password } = req.body || {};
  must(typeof name === 'string' && typeof password === 'string' && password.length <= 100, '入力してください');
  const u = (await db.query('select uid,pass,banned from users where lower(uid)=lower($1) or lower(nick)=lower($1) or email=lower($1)', [name.trim()])).rows[0];
  const [salt, hash] = u?.pass.split(':') ?? ['x', '00'.repeat(64)];
  const ok = timingSafeEqual(await kdf(password, salt, 64), Buffer.from(hash, 'hex'));
  must(u && ok, 'ログイン情報が違います');
  must(!u.banned, 'このアカウントは停止されています');
  await login(res, u.uid);
});

// ログインできない人も送れるように、認証より前に置く
app.post('/api/contact', limit, async (req, res) => {
  const b = req.body || {};
  const subject = str(b.subject, 50, '件名'), body = str(b.body, 1000, '内容');
  const email = String(b.email || '').trim().slice(0, 200) || null;
  const s = (await db.query('select uid from sessions where token=$1 and expires>now()', [sha(token(req))])).rows[0];
  await db.query('insert into inquiries(uid,email,subject,body) values($1,$2,$3,$4)', [s?.uid ?? null, email, subject, body]);
  res.json({ msg: 'お問い合わせを送信しました' });
});

app.use('/api', async (req, res, next) => {
  const s = (await db.query('select uid from sessions where token=$1 and expires>now()', [sha(token(req))])).rows[0];
  if (!s) return res.status(401).json({ error: 'ログインしてください' });
  req.uid = s.uid; next();
});
app.post('/api/logout', async (req, res) => {
  await db.query('delete from sessions where token=$1', [sha(token(req))]);
  res.clearCookie('s').json({});
});
// 利息は1日1%。経過した日数分をアクセス時にまとめて付ける
async function getMe(c, uid) {
  await c.query(`update users set
    savings=savings+floor(savings*0.01*floor(extract(epoch from now()-savings_at)/86400))::bigint,
    savings_at=savings_at+floor(extract(epoch from now()-savings_at)/86400)*interval '1 day'
    where uid=$1 and now()-savings_at>=interval '24 hours'`, [uid]);
  return (await c.query('select uid,nick,money,savings,debt,company,worked_at,title,edu,bj,pk,hl from users where uid=$1', [uid])).rows[0];
}
app.get('/api/view/:tab', async (req, res) => {
  must(Object.hasOwn(views, req.params.tab), 'ページがありません');
  const me = await tx(async c => { await settle(c); return getMe(c, req.uid); });
  const sql = views[req.params.tab];
  me.admin = me.uid === process.env.ADMIN_ID;
  res.json({ me, rows: sql ? (await db.query(sql, sql.includes('$2') ? [req.uid, String(req.query.room || '広場')] : sql.includes('$1') ? [me.admin && ['police', 'contact'].includes(req.params.tab) ? null : req.uid] : [])).rows : [] });
});
app.post('/api/do/:action', async (req, res) => {
  must(Object.hasOwn(actions, req.params.action), '操作がありません');
  const msg = await tx(async c => {
    await settle(c);
    await c.query(`select set_config('husky.action',$1,true)`, [req.params.action]);
    const me = await getMe(c, req.uid);
    me.admin = me.uid === process.env.ADMIN_ID;
    me.session = sha(token(req));
    return actions[req.params.action](c, me, req.body || {});
  });
  res.json({ msg: msg || '完了しました' });
});
app.use((e, req, res, next) => {
  if (!(e instanceof Bad)) console.error(e);
  res.status(e instanceof Bad ? 400 : 500).json({ error: e instanceof Bad ? e.message : 'エラーが起きました' });
});
app.listen(process.env.PORT || 3000);
