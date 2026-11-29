// ============================================================
// db.js - PostgreSQL qatlami (MongoDB/Mongoose o'rniga)
//  - pool, tx() yordamchisi va jadval sxemasi (initDb)
//  - server.js uchun kichik "model" qatlami (findOne/find/create/save/...)
// ============================================================
import pg from 'pg';
import crypto from 'crypto';

const { DATABASE_URL, PGSSL } = process.env;

function useSsl() {
  if (PGSSL === 'true') return { rejectUnauthorized: false };
  if (PGSSL === 'false') return false;
  if (!DATABASE_URL) return false;
  try {
    const host = new URL(DATABASE_URL).hostname;
    // Render ichki manzili (dpg-xxxx-a) SSL talab qilmaydi; tashqi manzil talab qiladi
    if (host === 'localhost' || host === '127.0.0.1' || !host.includes('.')) return false;
    return { rejectUnauthorized: false };
  } catch {
    return false;
  }
}

export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: useSsl(),
  max: Number(process.env.PG_POOL_MAX) || 10,
  connectionTimeoutMillis: 10000
});
pool.on('error', (err) => console.error('❌ Postgres pool xatosi:', err.message));

// Barcha jadvallar alohida sxemada (default: likeduel) - bazani boshqa loyiha bilan
// bo'lishganda ham jadval nomlari to'qnashmaydi.
export const DB_SCHEMA = process.env.DB_SCHEMA || 'likeduel';
if (!/^[a-z_][a-z0-9_]*$/.test(DB_SCHEMA)) throw new Error('DB_SCHEMA noto\'g\'ri nom: ' + DB_SCHEMA);
pool.on('connect', (client) => {
  client.query(`SET search_path TO ${DB_SCHEMA}, public`).catch((e) => console.error('❌ search_path:', e.message));
});

export const query = (text, params) => pool.query(text, params);

// Tranzaksiya: fn(client) muvaffaqiyatli tugasa COMMIT, xato bo'lsa ROLLBACK
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

export const isUniqueViolation = (err) => err?.code === '23505';
export const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
export const newId = () => crypto.randomUUID();

// ============================================================
// SXEMA
// ============================================================
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  tg_id text NOT NULL UNIQUE,
  username text NOT NULL DEFAULT '',
  first_name text NOT NULL,
  last_name text NOT NULL DEFAULT '',
  photo_url text NOT NULL DEFAULT '',
  language_code text NOT NULL DEFAULT 'uz',
  is_premium boolean NOT NULL DEFAULT false,
  coins integer NOT NULL DEFAULT 0,
  rating integer NOT NULL DEFAULT 100,
  level integer NOT NULL DEFAULT 1,
  xp integer NOT NULL DEFAULT 0,
  xp_to_next_level integer NOT NULL DEFAULT 100,
  total_games integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  losses integer NOT NULL DEFAULT 0,
  draws integer NOT NULL DEFAULT 0,
  win_streak integer NOT NULL DEFAULT 0,
  max_win_streak integer NOT NULL DEFAULT 0,
  bot_streak integer NOT NULL DEFAULT 0,
  bot_day text NOT NULL DEFAULT '',
  bot_earned integer NOT NULL DEFAULT 0,
  ref_parent text,
  ref_count integer NOT NULL DEFAULT 0,
  ref_bonus integer NOT NULL DEFAULT 0,
  is_ref_rewarded boolean NOT NULL DEFAULT false,
  is_online boolean NOT NULL DEFAULT false,
  last_login timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_ref_parent_idx ON users (ref_parent);
CREATE INDEX IF NOT EXISTS users_leaderboard_idx ON users (rating DESC, coins DESC);

CREATE TABLE IF NOT EXISTS identities (
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('google','apple')),
  subject text NOT NULL,
  email text NOT NULL DEFAULT '',
  tg_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_tg_id_idx ON identities (tg_id);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  tg_id text NOT NULL,
  package_id text NOT NULL,
  coins integer NOT NULL,
  amount integer NOT NULL,
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created','prepared','paid','cancelled')),
  click_trans_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE INDEX IF NOT EXISTS orders_tg_id_idx ON orders (tg_id);

CREATE TABLE IF NOT EXISTS transactions (
  id uuid PRIMARY KEY,
  tg_id text NOT NULL,
  type text NOT NULL,
  amount integer NOT NULL,
  balance_after integer NOT NULL,
  description text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transactions_tg_id_created_idx ON transactions (tg_id, created_at DESC);
CREATE INDEX IF NOT EXISTS transactions_created_idx ON transactions (created_at DESC);

CREATE TABLE IF NOT EXISTS rooms (
  id uuid PRIMARY KEY,
  room_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','refunded')),
  stake integer NOT NULL,
  players jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS rooms_status_idx ON rooms (status);

CREATE TABLE IF NOT EXISTS imposter_rooms (
  id uuid PRIMARY KEY,
  room_code text NOT NULL UNIQUE,
  host_id text NOT NULL,
  matching_size integer,
  match_key text UNIQUE,
  status text NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','active','finished')),
  phase text NOT NULL DEFAULT 'lobby',
  category text NOT NULL DEFAULT '',
  word text NOT NULL DEFAULT '',
  players jsonb NOT NULL DEFAULT '[]'::jsonb,
  votes jsonb NOT NULL DEFAULT '[]'::jsonb,
  winner text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS imposter_rooms_status_idx ON imposter_rooms (status);
CREATE INDEX IF NOT EXISTS imposter_rooms_host_idx ON imposter_rooms (host_id);

CREATE TABLE IF NOT EXISTS jumanji_rooms (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  host_id text,
  status text NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','active','finished')),
  players jsonb NOT NULL DEFAULT '[]'::jsonb,
  turn_index integer NOT NULL DEFAULT 0,
  last_roll integer NOT NULL DEFAULT 0,
  current_event jsonb,
  winner_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  max_players integer NOT NULL DEFAULT 8 CHECK (max_players BETWEEN 2 AND 8)
);
ALTER TABLE jumanji_rooms ADD COLUMN IF NOT EXISTS max_players integer NOT NULL DEFAULT 8 CHECK (max_players BETWEEN 2 AND 8);

CREATE TABLE IF NOT EXISTS jumanji_history (
  id uuid PRIMARY KEY,
  room_code text NOT NULL UNIQUE,
  winner_id text NOT NULL DEFAULT '',
  players jsonb NOT NULL DEFAULT '[]'::jsonb,
  finished_at timestamptz NOT NULL DEFAULT now()
);
`;

let initPromise = null;
export function initDb() {
  if (!initPromise) {
    initPromise = (async () => {
      if (!DATABASE_URL) throw new Error('DATABASE_URL o\'rnatilmagan');
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${DB_SCHEMA}`);
      await pool.query(SCHEMA);
    })();
    initPromise.catch(() => { initPromise = null; });
  }
  return initPromise;
}

export async function dbHealthy() {
  try { await pool.query('SELECT 1'); return true; } catch { return false; }
}

// ============================================================
// KICHIK MODEL QATLAMI (server.js uchun)
//  - hujjat maydonlari camelCase, ustunlar snake_case
//  - save() faqat o'zgargan maydonlarni yozadi (Mongoose'dagi kabi),
//    shuning uchun parallel o'zgargan boshqa maydonlar (masalan coins)
//    eski nusxa bilan ustidan yozilib ketmaydi.
// ============================================================
const snake = (s) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());

function sameValue(a, b) {
  if (a instanceof Date || b instanceof Date) {
    return (a instanceof Date ? a.getTime() : a) === (b instanceof Date ? b.getTime() : b);
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function cloneValue(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (v && typeof v === 'object') return JSON.parse(JSON.stringify(v));
  return v;
}

function defineModel(table, fields) {
  // fields: { camelName: { default?: value | () => value, json?: true } }
  const names = Object.keys(fields);
  const col = (n) => snake(n);

  const defaultOf = (n) => {
    const d = fields[n].default;
    return typeof d === 'function' ? d() : (d === undefined ? null : cloneValue(d));
  };

  class Doc {
    constructor(data = {}, fromDb = false) {
      Object.defineProperty(this, '_orig', { value: null, writable: true, enumerable: false });
      Object.defineProperty(this, '_isNew', { value: !fromDb, writable: true, enumerable: false });
      this._id = data._id || newId();
      for (const n of names) {
        this[n] = data[n] !== undefined ? data[n] : defaultOf(n);
      }
      if (fromDb) this._snapshot();
    }

    _snapshot() {
      this._orig = {};
      for (const n of names) this._orig[n] = cloneValue(this[n]);
    }

    async save() {
      if (this._isNew) {
        const cols = ['id', ...names.map(col)];
        const vals = [this._id, ...names.map((n) => (fields[n].json && this[n] !== null ? JSON.stringify(this[n]) : this[n]))];
        const ph = cols.map((_, i) => `$${i + 1}`);
        const { rows } = await pool.query(
          `INSERT INTO ${table} (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING *`, vals
        );
        this._isNew = false;
        this._snapshot();
        return this;
      }
      const changed = names.filter((n) => !sameValue(this[n], this._orig[n]));
      if (!changed.length) return this;
      const sets = changed.map((n, i) => `${col(n)} = $${i + 1}`);
      const vals = changed.map((n) => (fields[n].json && this[n] !== null ? JSON.stringify(this[n]) : this[n]));
      vals.push(this._id);
      await pool.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
      this._snapshot();
      return this;
    }
  }

  const fromRow = (row, only) => {
    const data = { _id: row.id };
    for (const n of names) {
      if (only && !only.includes(n)) continue;
      data[n] = row[col(n)];
    }
    if (only) {
      // qisman (select) hujjat: faqat so'ralgan maydonlar
      const partial = { _id: row.id };
      for (const n of only) partial[n] = row[col(n)];
      return partial;
    }
    return new Doc(data, true);
  };

  function where(filter = {}, startIdx = 1) {
    const parts = [];
    const vals = [];
    for (const [k, v] of Object.entries(filter)) {
      const column = k === '_id' ? 'id' : col(k);
      if (k !== '_id' && !fields[k]) throw new Error(`Noma'lum maydon: ${table}.${k}`);
      if (v === null) { parts.push(`${column} IS NULL`); continue; }
      vals.push(v);
      parts.push(`${column} = $${startIdx + vals.length - 1}`);
    }
    return { sql: parts.length ? 'WHERE ' + parts.join(' AND ') : '', vals };
  }

  class Query {
    constructor(filter) {
      this.filter = filter; this._sort = null; this._skip = 0; this._limit = null; this._select = null;
    }
    sort(s) { this._sort = s; return this; }
    skip(n) { this._skip = n; return this; }
    limit(n) { this._limit = n; return this; }
    select(str) {
      const list = String(str).split(/\s+/).filter((x) => x && !x.startsWith('-'));
      this._select = list.length ? list.filter((x) => fields[x]) : null;
      return this;
    }
    lean() { return this; }
    async exec() {
      const { sql, vals } = where(this.filter);
      const cols = this._select ? ['id', ...this._select.map(col)].join(', ') : '*';
      let q = `SELECT ${cols} FROM ${table} ${sql}`;
      if (this._sort) {
        const order = Object.entries(this._sort).map(([k, dir]) => `${k === '_id' ? 'id' : col(k)} ${dir < 0 ? 'DESC' : 'ASC'}`);
        if (order.length) q += ' ORDER BY ' + order.join(', ');
      }
      if (this._limit != null) q += ` LIMIT ${Math.max(0, Math.floor(this._limit))}`;
      if (this._skip) q += ` OFFSET ${Math.max(0, Math.floor(this._skip))}`;
      const { rows } = await pool.query(q, vals);
      return rows.map((r) => fromRow(r, this._select));
    }
    then(res, rej) { return this.exec().then(res, rej); }
  }

  const statics = {
    fromRow,
    where,
    find: (filter = {}) => new Query(filter),
    async findOne(filter = {}) {
      const rows = await new Query(filter).limit(1).exec();
      return rows[0] || null;
    },
    async findById(id) {
      if (!isUuid(id)) return null;
      return this.findOne({ _id: id });
    },
    async create(data) {
      const doc = new Doc(data);
      await doc.save();
      return doc;
    },
    async countDocuments(filter = {}) {
      const { sql, vals } = where(filter);
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table} ${sql}`, vals);
      return rows[0].n;
    },
    // updateOne(filter, { field: value }) - oddiy $set
    async updateOne(filter, set) {
      const keys = Object.keys(set);
      if (!keys.length) return { modifiedCount: 0 };
      const sets = keys.map((k, i) => `${col(k)} = $${i + 1}`);
      const setVals = keys.map((k) => (fields[k].json && set[k] !== null ? JSON.stringify(set[k]) : set[k]));
      const w = where(filter, setVals.length + 1);
      const res = await pool.query(
        `UPDATE ${table} SET ${sets.join(', ')} WHERE id IN (SELECT id FROM ${table} ${w.sql} LIMIT 1)`,
        [...setVals, ...w.vals]
      );
      return { modifiedCount: res.rowCount };
    },
    // findOneAndUpdate(filter, set) - ATOMIK; yangilanishdan OLDINGI hujjatni qaytaradi (null = mos kelmadi)
    async findOneAndUpdate(filter, set) {
      const keys = Object.keys(set);
      const sets = keys.map((k, i) => `${col(k)} = $${i + 1}`);
      const setVals = keys.map((k) => (fields[k].json && set[k] !== null ? JSON.stringify(set[k]) : set[k]));
      const w = where(filter, setVals.length + 1);
      const { rows } = await pool.query(
        `WITH old AS (SELECT * FROM ${table} ${w.sql} LIMIT 1 FOR UPDATE),
              upd AS (UPDATE ${table} t SET ${sets.join(', ')} FROM old WHERE t.id = old.id RETURNING t.id)
         SELECT old.* FROM old JOIN upd ON upd.id = old.id`,
        [...setVals, ...w.vals]
      );
      return rows[0] ? fromRow(rows[0]) : null;
    },
    async deleteOne(filter) {
      const w = where(filter);
      const res = await pool.query(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ${w.sql} LIMIT 1)`, w.vals);
      return { deletedCount: res.rowCount };
    },
    async deleteMany(filter) {
      const w = where(filter);
      const res = await pool.query(`DELETE FROM ${table} ${w.sql}`, w.vals);
      return { deletedCount: res.rowCount };
    }
  };
  // Model ham konstruktor (new User({...})), ham statik metodlar (User.findOne(...)) bo'lsin
  return Object.assign(Doc, statics);
}

const now = () => new Date();

export const User = defineModel('users', {
  tgId: {}, username: { default: '' }, firstName: {}, lastName: { default: '' },
  photoUrl: { default: '' }, languageCode: { default: 'uz' }, isPremium: { default: false },
  coins: { default: 0 }, rating: { default: 100 }, level: { default: 1 }, xp: { default: 0 }, xpToNextLevel: { default: 100 },
  totalGames: { default: 0 }, wins: { default: 0 }, losses: { default: 0 }, draws: { default: 0 },
  winStreak: { default: 0 }, maxWinStreak: { default: 0 },
  botStreak: { default: 0 }, botDay: { default: '' }, botEarned: { default: 0 },
  refParent: { default: null }, refCount: { default: 0 }, refBonus: { default: 0 }, isRefRewarded: { default: false },
  isOnline: { default: false }, lastLogin: { default: now }, createdAt: { default: now }
});

export const Identity = defineModel('identities', {
  provider: {}, subject: {}, email: { default: '' }, tgId: {}, createdAt: { default: now }
});

export const Order = defineModel('orders', {
  tgId: {}, packageId: {}, coins: {}, amount: {}, status: { default: 'created' },
  clickTransId: { default: '' }, createdAt: { default: now }, paidAt: { default: null }
});

export const Transaction = defineModel('transactions', {
  tgId: {}, type: {}, amount: {}, balanceAfter: {}, description: { default: '' },
  metadata: { default: () => ({}), json: true }, createdAt: { default: now }
});

export const Room = defineModel('rooms', {
  roomId: {}, status: { default: 'active' }, stake: {}, players: { default: () => [], json: true },
  createdAt: { default: now }, completedAt: { default: null }
});
