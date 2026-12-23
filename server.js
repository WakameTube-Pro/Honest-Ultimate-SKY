import express from 'express';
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
`);

class Bad extends Error {}
const must = (ok, msg) => { if (!ok) throw new Bad(msg); };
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
  const tax = Math.floor(amount * 0.05);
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

const actions = {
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
    await give(c, me.uid, me.company ? 150 : 100);
    return me.company ? '給料150、会社の売上100' : '給料100を受け取りました';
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
    const bet = num(b.bet, 100);
    must(me.money >= bet, '残高が足りません');
    const r = [0, 0, 0].map(() => ['🍒', '🔔', '⭐', '🍋', '💎'][randomInt(5)]), kinds = new Set(r).size;
    if (kinds === 1) await give(c, me.uid, bet * 10);
    if (kinds === 3) await pay(c, me.uid, bet);
    return `${r.join('')} ${['大当たり！', 'セーフ', 'はずれ'][kinds - 1]}`;
  },
  async dice(c, me, b) {
    const bet = num(b.bet, 100), pick = Number(b.pick);
    must([0, 1].includes(pick), '丁か半を選んでください');
    must(me.money >= bet, '残高が足りません');
    const a = randomInt(1, 7), d = randomInt(1, 7), win = (a + d) % 2 === pick;
    if (win) await give(c, me.uid, bet); else await pay(c, me.uid, bet);
    return `${a}と${d}、${win ? '勝ち！' : '負け'}`;
  },
  async janken(c, me, b) {
    const bet = num(b.bet, 100), hand = Number(b.hand);
    must([0, 1, 2].includes(hand), '手を選んでください');
    must(me.money >= bet, '残高が足りません');
    const cpu = randomInt(3), r = (hand - cpu + 3) % 3; // 2=勝ち 1=負け
    if (r === 2) await give(c, me.uid, bet);
    if (r === 1) await pay(c, me.uid, bet);
    return `相手は${['グー', 'チョキ', 'パー'][cpu]}。${['あいこ', '負け', '勝ち'][r]}！`;
  },
};

const views = {
  home: `select nick, money+savings-debt as total from users order by total desc limit 10`,
  history: `select diff,action,to_char(at at time zone 'Asia/Tokyo','MM/DD HH24:MI') as at from ledger where uid=$1 order by id desc limit 50`,
  market: `select i.id,i.title,i.body,i.price,u.nick,i.buyer,i.seller=$1 as mine,i.buyer=$1 as owned from items i join users u on u.uid=i.seller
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
  return (await c.query('select uid,nick,money,savings,debt,company,worked_at from users where uid=$1', [uid])).rows[0];
}
app.get('/api/view/:tab', async (req, res) => {
  must(Object.hasOwn(views, req.params.tab), 'ページがありません');
  const me = await tx(async c => { await settle(c); return getMe(c, req.uid); });
  const sql = views[req.params.tab];
  me.admin = me.uid === process.env.ADMIN_ID;
  res.json({ me, rows: sql ? (await db.query(sql, sql.includes('$2') ? [req.uid, String(req.query.room || '広場')] : sql.includes('$1') ? [req.uid] : [])).rows : [] });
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
