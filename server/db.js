'use strict';

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data', 'db.json');

function emptyDb() {
  return {
    users: {},
    servers: {},
    channels: {},
    messages: {},
  };
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 1,
  connectionTimeoutMillis: 10000,
});

let cache = null;
let saveQueue = Promise.resolve();

async function init() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL não configurada.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orbe_state (
      id INTEGER PRIMARY KEY,
      data JSONB NOT NULL
    )
  `);

  const result = await pool.query(
    'SELECT data FROM orbe_state WHERE id = 1'
  );

  if (result.rows.length > 0) {
    cache = result.rows[0].data;
  } else {
    try {
      cache = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    } catch {
      cache = emptyDb();
    }

    await save();
  }

  console.log('Banco PostgreSQL conectado e dados carregados.');
}

function load() {
  if (!cache) {
    throw new Error('Banco ainda não foi inicializado.');
  }
  return cache;
}

function save() {
  if (!cache) {
    return Promise.reject(new Error('Banco não inicializado.'));
  }

  const snapshot = JSON.stringify(cache);

  saveQueue = saveQueue.then(() =>
    pool.query(
      `INSERT INTO orbe_state (id, data)
       VALUES (1, $1::jsonb)
       ON CONFLICT (id)
       DO UPDATE SET data = EXCLUDED.data`,
      [snapshot]
    )
  );

  return saveQueue;
}

function id() {
  return Math.random().toString(36).slice(2, 10) +
    Date.now().toString(36);
}

module.exports = { init, load, save, id };
