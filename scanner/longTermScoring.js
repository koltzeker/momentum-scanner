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
 * @param {number[]|null} p.quarterlyRevenue - מהחדש לישן (כך מחזיר fetchStockAnalysisFinancials
 *   בפועל - עמודה שמאלית=הרבעון האחרון, בדיוק כמו טבלת stockanalysis.com עצמה. תוקן ב-2026-12-10:
 *   קודם הניחו בטעות "מהישן לחדש" וה-slice היה הפוך, מה שגרם לציון דוחות שגוי בכיוון ההפוך
 *   בכל ההרצה הראשונה (2026-12-01) - ראו השיחה. דרושה הרצה מחדש כדי לתקן את הנתונים שכבר ב-DB.
 * @param {number[]|null} p.quarterlyOpEx - מהחדש לישן, אותה הערה.
 * @param {number|null} p.debtEq - Debt/Equity מ-Finviz.
 */
function computeFinancialsScore({ quarterlyRevenue, quarterlyOpEx, debtEq }) {
  const data = { revenueGrowthYoYPct: null, marginTrendPct: null, debtEq };

  // צמיחת הכנסות שנה-מול-שנה: TTM הנוכחי (4 הרבעונים הראשונים/העדכניים ביותר במערך) מול
  // TTM לפני שנה (4 הרבעונים שאחריהם במערך) - עדיף על "רבעון מול רבעון" כי זה מנטרל עונתיות.
  let revenueScore = null;
  if (Array.isArray(quarterlyRevenue) && quarterlyRevenue.length >= 8) {
    const rev = quarterlyRevenue.filter((v) => v !== null && v !== undefined);
    if (rev.length >= 8) {
      const last4 = rev.slice(0, 4).reduce((a, b) => a + b, 0);
      const prev4 = rev.slice(4, 8).reduce((a, b) => a + b, 0);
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
      const last4 = margins.slice(0, 4).filter((v) => v !== null);
      const prev4 = margins.slice(4, 8).filter((v) => v !== null);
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

/**
 * עמודה 2 - נרטיב מול מכפיל (שלב ב'). משווה תשואת מחיר טריילינג (בד"כ ~12 חודש) מול צמיחה
 * פונדמנטלית אמיתית (צמיחת הכנסות TTM, אותו מספר שכבר מחושב בעמודה 3 - לא דורש קריאת רשת
 * נוספת) על פני אותו חלון זמן. דיברגנץ חיובי גדול = המחיר עלה הרבה יותר מהשיפור בדוחות =
 * "נרטיב" מוביל את המחיר (יקר/מסוכן, ציון נמוך) - בדיוק המקרה של אינטל 2025-2026 שדנו בו.
 * דיברגנץ שלילי = המחיר מפגר אחרי השיפור בדוחות (פוטנציאל שטרם תומחר, ציון גבוה). סקאלה גסה
 * (לא מדעית, בדיוק כמו PEG/חוב-הון למעלה) - ניתנת לכיוונון בעתיד לפי תוצאות בפועל.
 * @param {object} p
 * @param {number|null} p.priceReturnPct - תשואת מחיר טריילינג ~12 חודש (אחוזים, מ-Yahoo).
 * @param {number|null} p.revenueGrowthYoYPct - מ-computeFinancialsScore.data (אותו חלון TTM).
 */
function computeNarrativeScore({ priceReturnPct, revenueGrowthYoYPct }) {
  const data = { priceReturnPct, revenueGrowthYoYPct, divergencePts: null };
  if (
    priceReturnPct === null ||
    priceReturnPct === undefined ||
    revenueGrowthYoYPct === null ||
    revenueGrowthYoYPct === undefined
  ) {
    return { score: null, data };
  }
  const divergence = priceReturnPct - revenueGrowthYoYPct;
  data.divergencePts = +divergence.toFixed(1);
  const score = linScore(divergence, -20, 80, 100, 0);
  return { score, data };
}

/**
 * עמודה 4-שטחית - Form4 אוטומטי (10% מתוך ה-20% של "אנשי מפתח" - ה-10% הנוספים הם שיקול
 * הדעת הידני של רון אחרי קריאת דוח הסוכן העמוק, לא כאן). יחס קנייה/מכירה של מקורבים (insiders)
 * לפי שווי עסקאות P (קנייה) מול S (מכירה) בדיווחי Form4 האחרונים (ראו fetchForm4InsiderSummary
 * ב-fundamentals.js). יחס נטו חיובי (יותר קניות) = ציון גבוה.
 * @param {object} p
 * @param {number|null} p.buyValue - סה"כ שווי עסקאות קנייה (USD) בחלון הזמן שנבדק.
 * @param {number|null} p.sellValue - סה"כ שווי עסקאות מכירה (USD) באותו חלון.
 */
function computeInsiderScore({ buyValue, sellValue }) {
  const data = { buyValue, sellValue, netRatio: null };
  if (buyValue === null || buyValue === undefined || sellValue === null || sellValue === undefined) {
    return { score: null, data }; // כשל בפועל בשליפה מ-SEC - אין מידע בכלל
  }
  const total = buyValue + sellValue;
  // total=0 (לא נמצאה אף עסקת P/S בחלון הנבדק) נחשב נייטרלי, בדיוק כמו "קנייה=מכירה",
  // ולא כ"חוסר מידע" (null) - תוקן ב-2026-12-10: רוב דיווחי Form4 בפועל הם הענקות/מימוש
  // אופציות/ניכוי מס (קודים A/F/M), לא P/S, כך שבמדגם המוגבל שנסרק (maxFilings) total=0
  // קורה כמעט תמיד גם לחברות ענק עם עשרות דיווחים - בלי התיקון הזה shallow_total יצא
  // null עבור כמעט כל המניות (ראו ריצה מ-2026-12-10).
  const netRatio = total > 0 ? (buyValue - sellValue) / total : 0; // בין 1- (הכל מכירות) ל-1 (הכל קניות)
  data.netRatio = +netRatio.toFixed(3);
  const score = linScore(netRatio, -1, 1, 0, 100);
  return { score, data };
}

/**
 * הציון המשוקלל הכולל של הסריקה השטחית - null בכוונה אם אחת מ-4 העמודות חסרה (ראו הערה
 * ב-schema.sql: לא מציגים "ציון כולל" מטעה שמבוסס על חלק מהמשקל בלבד). המשקלים (multiple+
 * financials+narrative+insiderForm4) מסתכמים ל-0.9 (לא 1) כי ה-10% האחרונים ("אנשי מפתח" -
 * שיקול דעת ידני) מתווספים רק בשלב העמוק אחרי שרון קורא את הדוח - לכן מנרמלים בחזרה ל-100
 * לפי המשקל שכבר קיים, כדי שהציון יישאר בסקאלת 0-100 עקבית.
 */
function computeShallowTotal({ multipleScore, financialsScore, narrativeScore, insiderScore }) {
  if ([multipleScore, financialsScore, narrativeScore, insiderScore].some((s) => s === null || s === undefined)) {
    return null;
  }
  const totalWeight = WEIGHTS.multiple + WEIGHTS.financials + WEIGHTS.narrative + WEIGHTS.insiderForm4; // 0.9
  const weightedSum =
    multipleScore * WEIGHTS.multiple +
    financialsScore * WEIGHTS.financials +
    narrativeScore * WEIGHTS.narrative +
    insiderScore * WEIGHTS.insiderForm4;
  return +((weightedSum / totalWeight)).toFixed(1);
}

module.exports = {
  WEIGHTS,
  clamp,
  linScore,
  computeMultipleScore,
  computeFinancialsScore,
  computeNarrativeScore,
  computeInsiderScore,
  computeShallowTotal,
};
