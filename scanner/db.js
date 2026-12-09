// db.js
// עטיפה דקה סביב Postgres (מתאים גם ל-Supabase וגם ל-Neon - שניהם Postgres רגיל).
// כתובת החיבור מגיעה ממשתנה סביבה DATABASE_URL (מוגדר כ-secret ב-GitHub Actions
// ובספק האחסון של הפרונט-אנד).

'use strict';

const { Pool } = require('pg');

let pool = null;
function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('חסר משתנה סביבה DATABASE_URL - ראו README להגדרת ה-secret.');
    }
    pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false }, // נדרש ע"י רוב ספקי ה-Postgres המתארחים
    });
  }
  return pool;
}

async function upsertTickers(tickers) {
  if (!tickers.length) return;
  const p = getPool();
  const client = await p.connect();
  try {
    await client.query('begin');
    const chunkSize = 200; // כמה שורות בכל INSERT מרובה-שורות (נמנעים ממאות round-trips נפרדים)
    for (let i = 0; i < tickers.length; i += chunkSize) {
      const chunk = tickers.slice(i, i + chunkSize);
      const values = [];
      const params = [];
      chunk.forEach((t, idx) => {
        const base = idx * 3;
        values.push(`($${base + 1},$${base + 2},$${base + 3},true,now())`);
        params.push(t.symbol, t.name, t.indices);
      });
      await client.query(
        `insert into tickers (symbol, name, indices, active, updated_at)
         values ${values.join(',')}
         on conflict (symbol) do update set name=excluded.name, indices=excluded.indices, active=true, updated_at=now()`,
        params
      );
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

async function getActiveSymbols() {
  const p = getPool();
  const { rows } = await p.query('select symbol from tickers where active=true order by symbol');
  return rows.map((r) => r.symbol);
}

async function getWatchlist() {
  const p = getPool();
  const { rows } = await p.query('select symbol, note, added_at from watchlist order by added_at desc');
  return rows;
}

async function addToWatchlist(symbol, note = null) {
  const p = getPool();
  await p.query(
    `insert into tickers (symbol, name, indices, active) values ($1, $1, '{}', true)
     on conflict (symbol) do nothing`,
    [symbol]
  );
  await p.query(
    `insert into watchlist (symbol, note) values ($1, $2)
     on conflict (symbol) do update set note=$2`,
    [symbol, note]
  );
}

async function removeFromWatchlist(symbol) {
  const p = getPool();
  await p.query('delete from watchlist where symbol=$1', [symbol]);
}

async function saveDailyBars(symbol, bars) {
  if (!bars.length) return;
  const p = getPool();
  const client = await p.connect();
  try {
    await client.query('begin');
    // חשוב לביצועים: INSERT מרובה-שורות במקום שאילתה נפרדת לכל נר. עם ~250 נרות לכל
    // טיקר ו-500+ טיקרים בסריקה, שאילתה בודדת לכל נר (round-trip נפרד לרשת) הפכה את
    // הסריקה לאיטית מדי (חורגת בהרבה מהזמן המשוער ומזמן ה-timeout של ה-Action).
    const chunkSize = 200;
    for (let i = 0; i < bars.length; i += chunkSize) {
      const chunk = bars.slice(i, i + chunkSize);
      const values = [];
      const params = [];
      chunk.forEach((b, idx) => {
        const base = idx * 6;
        values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6})`);
        params.push(symbol, b.date, b.high, b.low, b.close, b.volume);
      });
      await client.query(
        `insert into daily_bars (symbol, bar_date, high, low, close, volume)
         values ${values.join(',')}
         on conflict (symbol, bar_date) do update set high=excluded.high, low=excluded.low, close=excluded.close, volume=excluded.volume`,
        params
      );
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

async function getDailyBars(symbol, limit = 400) {
  const p = getPool();
  const { rows } = await p.query(
    `select bar_date as date, high, low, close, volume from daily_bars
     where symbol=$1 order by bar_date asc
     offset greatest(0, (select count(*) from daily_bars where symbol=$1) - $2)`,
    [symbol, limit]
  );
  return rows.map((r) => ({
    date: r.date.toISOString ? r.date.toISOString().slice(0, 10) : r.date,
    high: Number(r.high),
    low: Number(r.low),
    close: Number(r.close),
    volume: Number(r.volume),
  }));
}

// scoring - אובייקט אופציונלי { qualityScore, fundamentalsScore, fundamentalsData, combinedScore,
// highQuality } שמחושב ב-run.js רק לתרחישים תקפים (ראו scanSymbol) - לצורך דירוג "מועמדים היום"
// לפי איכות במקום סתם לפי סדר א"ב, ולסימון "⭐" למניה שגם הטכני וגם הפונדמנטלי שלה חזקים.
async function saveMomentumSetup(symbol, scanDate, setup, scoring = {}) {
  const p = getPool();
  const {
    qualityScore = null,
    fundamentalsScore = null,
    fundamentalsData = null,
    combinedScore = null,
    highQuality = false,
  } = scoring;
  await p.query(
    `insert into momentum_setups
      (symbol, scan_date, valid, reason, current_close, wave_a_high, wave_a_high_days_ago,
       wave_b_low, entry, stop, stop_hist, target, add_level, anchored_vwap,
       quality_score, fundamentals_score, fundamentals_data, combined_score, high_quality)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     on conflict (symbol, scan_date) do update set
       valid=$3, reason=$4, current_close=$5, wave_a_high=$6, wave_a_high_days_ago=$7,
       wave_b_low=$8, entry=$9, stop=$10, stop_hist=$11, target=$12, add_level=$13, anchored_vwap=$14,
       quality_score=$15, fundamentals_score=$16, fundamentals_data=$17, combined_score=$18, high_quality=$19`,
    [
      symbol,
      scanDate,
      setup.valid,
      setup.reason,
      setup.currentClose,
      setup.waveAHigh,
      setup.waveAHighDaysAgo,
      setup.waveBLow,
      setup.entry,
      setup.stop,
      setup.stopHist,
      setup.target,
      setup.addLevel,
      setup.anchoredVwap,
      qualityScore,
      fundamentalsScore,
      fundamentalsData ? JSON.stringify(fundamentalsData) : null,
      combinedScore,
      highQuality,
    ]
  );
}

// רשימת המעקב של עמוד "הייפ" (/hype.html) - נפרדת מ-watchlist (רשימת המעקב של המומנטום
// היומי/מוני), כי אלה שתי רשימות עצמאיות שרון מנהל בנפרד (ראו hype_watchlist בסכמה).
async function getHypeWatchlist() {
  const p = getPool();
  const { rows } = await p.query('select symbol, added_at from hype_watchlist order by added_at desc');
  return rows;
}

async function addToHypeWatchlist(symbol) {
  const p = getPool();
  await p.query('insert into hype_watchlist (symbol) values ($1) on conflict (symbol) do nothing', [symbol]);
}

async function removeFromHypeWatchlist(symbol) {
  const p = getPool();
  await p.query('delete from hype_watchlist where symbol=$1', [symbol]);
}

// תוצאת buildAnalysis האחרונה שנשמרה לכל טיקר ברשימת המעקב של הייפ - מתעדכן פעם ביום
// ע"י scanner/hypeRefresh.js, וגם באופן מיידי כשמוסיפים טיקר חדש (ראו api/hype.js).
async function saveHypeSnapshot(symbol, data) {
  const p = getPool();
  await p.query(
    `insert into hype_snapshot (symbol, data, fetched_at) values ($1,$2, now())
     on conflict (symbol) do update set data=$2, fetched_at=now()`,
    [symbol, data]
  );
}

async function getHypeSnapshots() {
  const p = getPool();
  const { rows } = await p.query(
    `select w.symbol, w.added_at, s.data, s.fetched_at
     from hype_watchlist w
     left join hype_snapshot s on s.symbol = w.symbol
     order by w.added_at desc`
  );
  return rows;
}

async function saveFundamentalsSnapshot(symbol, data) {
  const p = getPool();
  await p.query(
    `insert into fundamentals_snapshot (symbol, data, fetched_at) values ($1,$2, now())
     on conflict (symbol) do update set data=$2, fetched_at=now()`,
    [symbol, data]
  );
}

// ---------- מערכת ניתוח ארוך-הטווח ----------

async function getLongTermWatchlist() {
  const p = getPool();
  const { rows } = await p.query('select symbol, added_at from lt_watchlist order by added_at desc');
  return rows;
}

async function addToLongTermWatchlist(symbol) {
  const p = getPool();
  await p.query(
    `insert into tickers (symbol, name, indices, active) values ($1, $1, '{}', true)
     on conflict (symbol) do nothing`,
    [symbol]
  );
  await p.query('insert into lt_watchlist (symbol) values ($1) on conflict (symbol) do nothing', [symbol]);
}

async function removeFromLongTermWatchlist(symbol) {
  const p = getPool();
  await p.query('delete from lt_watchlist where symbol=$1', [symbol]);
}

// האוניברסה המלאה לסריקה השטחית החודשית: S&P 1500 Composite (tickers.indices כוללת
// SP500/SP400/SP600) בתוספת מה שרון הוסיף ידנית ב-lt_watchlist, גם אם זו מניה שלא
// נמצאת כרגע באף אחד מהמדדים.
async function getLongTermUniverse() {
  const p = getPool();
  const { rows } = await p.query(
    `select distinct symbol from (
       select symbol from tickers where active=true and indices && array['SP500','SP400','SP600']
       union
       select symbol from lt_watchlist
     ) u order by symbol`
  );
  return rows.map((r) => r.symbol);
}

async function saveLongTermShallowScore(symbol, scanMonth, scores = {}) {
  const p = getPool();
  const {
    multipleScore = null,
    multipleData = null,
    financialsScore = null,
    financialsData = null,
    narrativeScore = null,
    narrativeData = null,
    insiderScore = null,
    insiderData = null,
    shallowTotal = null,
  } = scores;
  await p.query(
    `insert into lt_shallow_scores
      (symbol, scan_month, multiple_score, multiple_data, financials_score, financials_data,
       narrative_score, narrative_data, insider_score, insider_data, shallow_total)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     on conflict (symbol, scan_month) do update set
       multiple_score=$3, multiple_data=$4, financials_score=$5, financials_data=$6,
       narrative_score=$7, narrative_data=$8, insider_score=$9, insider_data=$10, shallow_total=$11`,
    [
      symbol,
      scanMonth,
      multipleScore,
      multipleData ? JSON.stringify(multipleData) : null,
      financialsScore,
      financialsData ? JSON.stringify(financialsData) : null,
      narrativeScore,
      narrativeData ? JSON.stringify(narrativeData) : null,
      insiderScore,
      insiderData ? JSON.stringify(insiderData) : null,
      shallowTotal,
    ]
  );
}

async function getLatestLongTermShallowScores() {
  const p = getPool();
  const { rows } = await p.query(
    `select s.*, t.name from lt_shallow_scores s
     join tickers t on t.symbol = s.symbol
     where s.scan_month = (select max(scan_month) from lt_shallow_scores)
     order by s.shallow_total desc nulls last, s.multiple_score desc nulls last`
  );
  return rows;
}

async function logScanRun(runType) {
  const p = getPool();
  const { rows } = await p.query(
    `insert into scan_runs (run_type, started_at, status) values ($1, now(), 'running') returning id`,
    [runType]
  );
  return rows[0].id;
}

async function finishScanRun(id, { symbolsCount, validCount, status, errorMessage }) {
  const p = getPool();
  await p.query(
    `update scan_runs set finished_at=now(), symbols_count=$2, valid_count=$3, status=$4, error_message=$5
     where id=$1`,
    [id, symbolsCount, validCount, status, errorMessage || null]
  );
}

module.exports = {
  getPool,
  upsertTickers,
  getActiveSymbols,
  getWatchlist,
  addToWatchlist,
  removeFromWatchlist,
  saveDailyBars,
  getDailyBars,
  saveMomentumSetup,
  saveFundamentalsSnapshot,
  getHypeWatchlist,
  addToHypeWatchlist,
  removeFromHypeWatchlist,
  saveHypeSnapshot,
  getHypeSnapshots,
  getLongTermWatchlist,
  addToLongTermWatchlist,
  removeFromLongTermWatchlist,
  getLongTermUniverse,
  saveLongTermShallowScore,
  getLatestLongTermShallowScores,
  logScanRun,
  finishScanRun,
};
