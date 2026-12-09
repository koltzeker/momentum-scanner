// longTermScoring.js
// פונקציות ניקוד טהורות (בלי קריאות רשת) למערכת הניתוח ארוך-הטווח (מחליפה את הייפ -
// ראו README). כל פונקציה מחזירה ציון 0-100 (או null אם אין מספיק נתונים) + אובייקט
// data עם הפירוט לשקיפות/דיבוג. שלב א' כולל רק עמודה 1 (מכפיל נורמלי) ועמודה 3 (ניתוח
// דוחות) - עמודות 2 (נרטיב מול מכפיל) ו-4 (אנשי מפתח/Form 4) מתווספות בשלב ב'.
//
// המשקלים הסופיים שרון קבע (ראו שיחה): מכפיל נורמלי 25%, ניתוח דוחות 30%, נרטיב מול
// מכפיל 25%, אנשי מפתח 20% (10% Form4 אוטומטי + 10% שיקול דעת ידני של רון לאחר קריאת
// הסוכן העמוק). כל עוד עמודות 2/4 חסרות, shallow_total לא מחושב (נשאר null בכוונה) כדי
// לא להציג "ציון כולל" מטעה שמבוסס רק על 55% מהמשקל - ראו longTermScan.js.
const WEIGHTS = {
  multiple: 0.25,
  financials: 0.3,
  narrative: 0.25,
  insiderForm4: 0.1,
  manualPeople: 0.1,
};

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

// ליניארי בין (xLo -> scoreAtLo) ל-(xHi -> scoreAtHi), עם clamp בקצוות. עובד גם כש-xLo > xHi
// (למשל "ככל שהמספר גבוה יותר, הציון נמוך יותר").
function linScore(x, xLo, xHi, scoreAtLo, scoreAtHi) {
  if (x === null || x === undefined || isNaN(x)) return null;
  const t = clamp((x - xLo) / (xHi - xLo), 0, 1);
  return scoreAtLo + t * (scoreAtHi - scoreAtLo);
}

/**
 * עמודה 1 - מכפיל נורמלי.
 * @param {object} p
 * @param {number|null} p.currentPE - עדיף Forward P/E אם קיים וחיובי, אחרת P/E רגיל (ttm).
 * @param {number[]|null} p.historicalPEValues - סדרת P/E רבעונית היסטורית (מ-fetchHistoricalPE).
 * @param {number|null} p.eps5Y - קצב צמיחת EPS צפוי ל-5 שנים (אחוזים), ל-PEG.
 */
function computeMultipleScore({ currentPE, historicalPEValues, eps5Y }) {
  const data = { currentPE, historicalAvgPE: null, historicalPercentile: null, peg: null };
  if (currentPE === null || currentPE === undefined || currentPE <= 0) {
    // חברה לא רווחית (P/E שלילי/לא קיים) - שלב א' לא יודע לתמחר אותה (צריך P/S/EV-Revenue,
    // מתוכנן לשלב עתידי). מחזירים null ולא 0, כדי שלא "ייענש" סתם בציון המצטבר.
    return { score: null, data };
  }

  // פרצנטיל: אחוז הנקודות ההיסטוריות שגבוהות מהמכפיל הנוכחי = "כמה המכפיל הנוכחי זול
  // יחסית לעצמו" (פרצנטיל גבוה = זול יחסית להיסטוריה העצמית).
  let percentileScore = null;
  if (Array.isArray(historicalPEValues) && historicalPEValues.length >= 4) {
    const above = historicalPEValues.filter((v) => v > currentPE).length;
    data.historicalPercentile = +((above / historicalPEValues.length) * 100).toFixed(1);
    data.historicalAvgPE = +(historicalPEValues.reduce((a, b) => a + b, 0) / historicalPEValues.length).toFixed(2);
    percentileScore = data.historicalPercentile;
  }

  // PEG: P/E חלקי קצב צמיחה צפוי. PEG<=1 נחשב זול, PEG>=3 יקר (סקאלה גסה, לא מדעית).
  let pegScore = null;
  if (eps5Y !== null && eps5Y !== undefined && eps5Y > 0) {
    const peg = currentPE / eps5Y;
    data.peg = +peg.toFixed(2);
    pegScore = linScore(peg, 1, 3, 100, 0);
  }

  const parts = [percentileScore, pegScore].filter((v) => v !== null);
  if (!parts.length) return { score: null, data };
  const score = +(parts.reduce((a, b) => a + b, 0) / parts.length).toFixed(1);
  return { score, data };
}

/**
 * עמודה 3 - ניתוח דוחות.
 * @param {object} p
 * @param {number[]|null} p.quarterlyRevenue - מהישן לחדש (מ-fetchStockAnalysisFinancials).
 * @param {number[]|null} p.quarterlyOpEx - מהישן לחדש.
 * @param {number|null} p.debtEq - Debt/Equity מ-Finviz.
 */
function computeFinancialsScore({ quarterlyRevenue, quarterlyOpEx, debtEq }) {
  const data = { revenueGrowthYoYPct: null, marginTrendPct: null, debtEq };

  // צמיחת הכנסות שנה-מול-שנה: TTM הנוכחי (4 רבעונים אחרונים) מול TTM לפני שנה (4 הרבעונים
  // שלפני זה) - עדיף על "רבעון מול רבעון" כי זה מנטרל עונתיות.
  let revenueScore = null;
  if (Array.isArray(quarterlyRevenue) && quarterlyRevenue.length >= 8) {
    const rev = quarterlyRevenue.filter((v) => v !== null && v !== undefined);
    if (rev.length >= 8) {
      const last4 = rev.slice(-4).reduce((a, b) => a + b, 0);
      const prev4 = rev.slice(-8, -4).reduce((a, b) => a + b, 0);
      if (prev4 > 0) {
        const growthPct = ((last4 - prev4) / prev4) * 100;
        data.revenueGrowthYoYPct = +growthPct.toFixed(1);
        revenueScore = linScore(growthPct, -15, 20, 0, 100);
      }
    }
  }

  // מגמת שוליים תפעוליים: האם שולי התפעול (הכנסות-הוצאות)/הכנסות ברבעונים האחרונים
  // משתפרים או מתכווצים, בהשוואת ממוצע 4 הרבעונים האחרונים מול 4 שלפניהם.
  let marginScore = null;
  if (
    Array.isArray(quarterlyRevenue) &&
    Array.isArray(quarterlyOpEx) &&
    quarterlyRevenue.length >= 8 &&
    quarterlyOpEx.length >= 8
  ) {
    const margins = quarterlyRevenue.map((rev, i) => {
      const opex = quarterlyOpEx[i];
      if (rev === null || opex === null || !rev) return null;
      return ((rev - opex) / rev) * 100;
    });
    const valid = margins.filter((v) => v !== null);
    if (valid.length >= 8) {
      const last4 = margins.slice(-4).filter((v) => v !== null);
      const prev4 = margins.slice(-8, -4).filter((v) => v !== null);
      if (last4.length && prev4.length) {
        const avgLast = last4.reduce((a, b) => a + b, 0) / last4.length;
        const avgPrev = prev4.reduce((a, b) => a + b, 0) / prev4.length;
        const deltaPts = avgLast - avgPrev; // נקודות אחוז, לא אחוזים יחסיים
        data.marginTrendPct = +deltaPts.toFixed(1);
        marginScore = linScore(deltaPts, -5, 5, 0, 100);
      }
    }
  }

  // חוב/הון - נמוך יותר עדיף. סקאלה גסה: 0.3- ומטה מצוין, 2+ בעייתי.
  let debtScore = null;
  if (debtEq !== null && debtEq !== undefined && debtEq >= 0) {
    debtScore = linScore(debtEq, 0.3, 2, 100, 0);
  }

  // משקלים פנימיים לתת-המדדים בתוך עמודת "ניתוח דוחות" (לא להתבלבל עם המשקל של העמודה
  // כולה מול 3 העמודות האחרות - זה WEIGHTS.financials למעלה).
  const weighted = [
    [revenueScore, 0.4],
    [marginScore, 0.3],
    [debtScore, 0.3],
  ].filter(([s]) => s !== null);
  if (!weighted.length) return { score: null, data };
  const totalWeight = weighted.reduce((a, [, w]) => a + w, 0);
  const score = +(weighted.reduce((a, [s, w]) => a + s * w, 0) / totalWeight).toFixed(1);
  return { score, data };
}

module.exports = { WEIGHTS, clamp, linScore, computeMultipleScore, computeFinancialsScore };
