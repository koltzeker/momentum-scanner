// longTermScan.js
// נקודת הכניסה של הסריקה השטחית החודשית למערכת הניתוח ארוך-הטווח (מחליפה את הייפ).
// מיועד לרוץ מתוך GitHub Actions (ראו .github/workflows/longterm-scan.yml), פעם
// בחודש - כי זו מערכת לטווח ארוך, לא צריך לרענן יומי כמו המומנטום.
//
// שלב ב' (ראו הצ'אט): כל 4 העמודות מחושבות כעת - עמודה 1 (מכפיל נורמלי), עמודה 3
// (ניתוח דוחות), עמודה 2 (נרטיב מול מכפיל - תשואת מחיר מ-Yahoo מול צמיחת הכנסות שכבר
// מחושבת בעמודה 3), ועמודה 4-שטחית (Form4 אוטומטי מ-SEC EDGAR, 10% מתוך 20%). shallow_total
// מחושב רק אם כל 4 קיימות (ראו computeShallowTotal) - ה-10% הידני של "אנשי מפתח" מתווסף
// רק בשלב העמוק (ד'), לכן shallow_total הוא על בסיס 90% מהמשקל הסופי, מנורמל בחזרה ל-0-100.
//
// הערת היקף: האוניברסה (S&P 1500 Composite, כ-1500 טיקרים) נסרקת ברצף עם השהיה בין
// בקשות כדי לא להיחסם ע"י Finviz/stockanalysis.com/Yahoo/SEC - בשלב א' (רק 2 עמודות)
// ריצה מלאה לקחה כשעה. בשלב ב' נוספו עוד קריאות רשת לכל טיקר (Yahoo לנרות + SEC
// submissions + עד כמה XML של Form4), אז ריצה מלאה צפויה לקחת משמעותית יותר (אולי 2-4
// שעות) - ה-timeout ב-workflow כבר מוגדר ל-240 דקות מסיבה זו. אם יתברר בפועל שזה לא
// מספיק/שיש הרבה חסימות, הפתרון הוא לפצל לכמה ריצות על פני כמה ימים - לא מומש כרגע.

'use strict';

const db = require('./db');
const {
  fetchFinvizQuote,
  buildAnalysis,
  fetchHistoricalPE,
  fetchStockAnalysisFinancials,
  fetchForm4InsiderSummary,
  sleep,
} = require('./fundamentals');
const { fetchDailyBars } = require('./dataFetch');
const {
  computeMultipleScore,
  computeFinancialsScore,
  computeNarrativeScore,
  computeInsiderScore,
  computeShallowTotal,
} = require('./longTermScoring');

const REQUEST_DELAY_MS = Number(process.env.LT_SCAN_DELAY_MS || 1000);
const SEC_USER_AGENT = process.env.SEC_USER_AGENT;

function currentScanMonth() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

// מוצא בתוך מערך נרות יומיים (מ-fetchDailyBars) את הנר הקרוב ביותר ל-~monthsBack חודשים
// אחורה מהנר האחרון, ומחזיר את תשואת המחיר מאז (אחוזים). מסחר לא קורה בכל יום קלנדרי,
// אז לוקחים את הנר הקרוב ביותר לתאריך היעד ולא מניחים אינדקס קבוע. אם הנר הקרוב ביותר
// רחוק מדי מהיעד (>20 יום, למשל מניה שנסחרת פחות מ-12 חודש) - לא מחשבים (null).
function priceReturnFromBars(bars, monthsBack = 12) {
  if (!Array.isArray(bars) || bars.length < 30) return null;
  const last = bars[bars.length - 1];
  if (!last || !last.close) return null;
  const targetDate = new Date(last.date);
  targetDate.setMonth(targetDate.getMonth() - monthsBack);
  let closestIdx = 0;
  let closestDiffMs = Infinity;
  for (let i = 0; i < bars.length; i++) {
    const diff = Math.abs(new Date(bars[i].date) - targetDate);
    if (diff < closestDiffMs) {
      closestDiffMs = diff;
      closestIdx = i;
    }
  }
  const past = bars[closestIdx];
  if (!past || !past.close) return null;
  const daysDiff = closestDiffMs / (1000 * 60 * 60 * 24);
  if (daysDiff > 20) return null;
  return +(((last.close / past.close) - 1) * 100).toFixed(1);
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
  await sleep(REQUEST_DELAY_MS);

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

  // עמודה 2 - נרטיב מול מכפיל: תשואת מחיר טריילינג ~12 חודש מ-Yahoo, מול צמיחת ההכנסות
  // שכבר חושבה למעלה (לא דורש קריאת רשת נוספת לנתוני הדוחות עצמם).
  let priceReturnPct = null;
  try {
    const barsResult = await fetchDailyBars(symbol, '2y');
    priceReturnPct = priceReturnFromBars(barsResult && barsResult.bars);
  } catch (e) {
    priceReturnPct = null;
  }
  const narrative = computeNarrativeScore({
    priceReturnPct,
    revenueGrowthYoYPct: financials.data.revenueGrowthYoYPct,
  });
  await sleep(REQUEST_DELAY_MS);

  // עמודה 4-שטחית - Form4 אוטומטי (10% מתוך ה-20% של אנשי מפתח, ראו fetchForm4InsiderSummary)
  let form4 = null;
  try {
    form4 = await fetchForm4InsiderSummary(symbol, SEC_USER_AGENT);
  } catch (e) {
    form4 = null;
  }
  const insider = computeInsiderScore({
    buyValue: form4 ? form4.buyValue : null,
    sellValue: form4 ? form4.sellValue : null,
  });

  const shallowTotal = computeShallowTotal({
    multipleScore: multiple.score,
    financialsScore: financials.score,
    narrativeScore: narrative.score,
    insiderScore: insider.score,
  });

  return {
    symbol,
    multipleScore: multiple.score,
    multipleData: multiple.data,
    financialsScore: financials.score,
    financialsData: financials.data,
    narrativeScore: narrative.score,
    narrativeData: narrative.data,
    insiderScore: insider.score,
    insiderData: { ...insider.data, form4FilingsFound: form4 ? form4.filingsFound : null },
    shallowTotal,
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
          narrativeScore: r.narrativeScore,
          narrativeData: r.narrativeData,
          insiderScore: r.insiderScore,
          insiderData: r.insiderData,
          shallowTotal: r.shallowTotal,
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
