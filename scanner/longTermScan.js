// longTermScan.js
// נקודת הכניסה של הסריקה השטחית החודשית למערכת הניתוח ארוך-הטווח (מחליפה את הייפ).
// מיועד לרוץ מתוך GitHub Actions (ראו .github/workflows/longterm-scan.yml), פעם
// בחודש - כי זו מערכת לטווח ארוך, לא צריך לרענן יומי כמו המומנטום.
//
// שלב א' (הצ'אט עם רון): מחשב רק עמודה 1 (מכפיל נורמלי) ועמודה 3 (ניתוח דוחות).
// עמודות 2 (נרטיב מול מכפיל) ו-4-השטחי (Form 4) מתווספות בשלב ב' - shallow_total
// נשאר null בינתיים בכוונה (ראו schema.sql) כדי לא להציג ציון כולל מטעה שמבוסס רק
// על 55% מהמשקל הסופי.
//
// הערת היקף: האוניברסה (S&P 1500 Composite, כ-1500 טיקרים) נסרקת ברצף עם השהיה בין
// בקשות כדי לא להיחסם ע"י Finviz/stockanalysis.com (בדיוק כמו בסריקה היומית) - ריצה
// מלאה אחת צפויה לקחת כשעה-שעתיים. מכיוון שזו הרצה חודשית בודדת (לא יומית) זה סביר,
// אבל אם יתברר בפועל שיש הרבה כשלונות/חסימות, הפתרון הוא לפצל לכמה ריצות (למשל לפי
// אות ראשונה של הטיקר) על פני כמה ימים בתחילת החודש - לא מומש כרגע כי אין לנו עדיין
// נתונים אמפיריים על קצב החסימה בהיקף הזה.

'use strict';

const db = require('./db');
const { fetchFinvizQuote, buildAnalysis, fetchHistoricalPE, fetchStockAnalysisFinancials, sleep } = require('./fundamentals');
const { computeMultipleScore, computeFinancialsScore } = require('./longTermScoring');

const REQUEST_DELAY_MS = Number(process.env.LT_SCAN_DELAY_MS || 1000);

function currentScanMonth() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

async function scanSymbolShallow(symbol) {
  // Finviz: P/E, Forward P/E, EPS 5Y צפוי, Debt/Eq - הכל כבר מגיע מ-buildAnalysis הקיים.
  const finvizParsed = await fetchFinvizQuote(symbol);
  const analysis = buildAnalysis(symbol, finvizParsed);
  await sleep(REQUEST_DELAY_MS);

  // P/E היסטורי (סדרה מלאה, לא רק ממוצע) מ-stockanalysis.com/.../ratios
  let historicalPEValues = null;
  try {
    const hist = await fetchHistoricalPE(symbol);
    historicalPEValues = hist.values;
  } catch (e) {
    historicalPEValues = null; // לא קריטי - computeMultipleScore עדיין יכול לעבוד רק על PEG
  }
  await sleep(REQUEST_DELAY_MS);

  // הכנסות/הוצאות תפעול רבעוניות מ-stockanalysis.com/.../financials
  let quarterlyRevenue = null;
  let quarterlyOpEx = null;
  try {
    const fin = await fetchStockAnalysisFinancials(symbol);
    quarterlyRevenue = fin.revenue;
    quarterlyOpEx = fin.operatingExpenses;
  } catch (e) {
    quarterlyRevenue = null;
    quarterlyOpEx = null;
  }

  const currentPE = analysis.forwardPE && analysis.forwardPE > 0 ? analysis.forwardPE : analysis.peTTM;
  const multiple = computeMultipleScore({
    currentPE,
    historicalPEValues,
    eps5Y: analysis.eps5Y,
  });
  const financials = computeFinancialsScore({
    quarterlyRevenue,
    quarterlyOpEx,
    debtEq: analysis.debtEq,
  });

  return {
    symbol,
    multipleScore: multiple.score,
    multipleData: multiple.data,
    financialsScore: financials.score,
    financialsData: financials.data,
  };
}

async function runLongTermScan() {
  const scanMonth = currentScanMonth();
  const runId = await db.logScanRun('lt_shallow_scan');

  try {
    const universe = await db.getLongTermUniverse();
    console.log(`סריקה שטחית ארוכת-טווח (${scanMonth}): ${universe.length} טיקרים באוניברסה.`);

    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < universe.length; i++) {
      const symbol = universe[i];
      try {
        const r = await scanSymbolShallow(symbol);
        await db.saveLongTermShallowScore(symbol, scanMonth, {
          multipleScore: r.multipleScore,
          multipleData: r.multipleData,
          financialsScore: r.financialsScore,
          financialsData: r.financialsData,
        });
        okCount++;
      } catch (e) {
        failCount++;
        console.error(`  ❌ ${symbol}: ${e.message}`);
      }
      if ((i + 1) % 50 === 0) console.log(`  התקדמות: ${i + 1}/${universe.length}`);
    }

    console.log(`\nסריקה שטחית הסתיימה: ${okCount} הצליחו, ${failCount} כשלונות מתוך ${universe.length}.`);
    await db.finishScanRun(runId, { symbolsCount: universe.length, validCount: okCount, status: 'ok' });
  } catch (e) {
    await db.finishScanRun(runId, { symbolsCount: null, validCount: null, status: 'error', errorMessage: e.message });
    throw e;
  }
}

if (require.main === module) {
  runLongTermScan()
    .then(() => {
      console.log('הסתיים בהצלחה.');
      process.exit(0);
    })
    .catch((e) => {
      console.error('הסריקה נכשלה:', e);
      process.exit(1);
    });
}

module.exports = { runLongTermScan, scanSymbolShallow, currentScanMonth };
