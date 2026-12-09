// updateLongTermUniverse.js
// מעדכן את אוניברסת מערכת הניתוח ארוך-הטווח (S&P 1500 Composite = S&P 500 + S&P 400
// MidCap + S&P 600 SmallCap) בטבלת tickers המשותפת ב-DB - אותה טבלה שמשמשת גם את
// המומנטום היומי, רק עם תגיות אינדקס נוספות ('SP400','SP600'). רץ בנפרד (חודשי, ראו
// .github/workflows/longterm-universe.yml) כי הרכב המדדים משתנה לעיתים רחוקות.
//
// המקור: טבלאות ה-Wikipedia הציבוריות, באותה שיטה בדיוק כמו updateUniverse.js
// (S&P500+Nasdaq100) - בלי מפתח API, עם אותו סיכון שמבנה ה-HTML עשוי להשתנות בעתיד.

'use strict';

const cheerio = require('cheerio');
const { upsertTickers } = require('./db');
const { fetchSp500, normalizeForYahoo } = require('./updateUniverse');

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
};

// S&P 400 (MidCap) ו-S&P 600 (SmallCap) נבנים באותו תבנית טבלה בדיוק כמו S&P 500
// (table#constituents, עמודות Symbol/Security) - ראו דף ה-Wikipedia המקביל לכל אחד.
async function fetchIndexList(wikiPath, indexTag) {
  const resp = await fetch(`https://en.wikipedia.org/wiki/${wikiPath}`, { headers: HEADERS });
  if (!resp.ok) throw new Error(`Wikipedia ${indexTag} HTTP ${resp.status}`);
  const html = await resp.text();
  const $ = cheerio.load(html);
  const table = $('table#constituents');
  const out = [];
  table.find('tbody tr').each((_, tr) => {
    const cells = $(tr)
      .find('td')
      .map((__, td) => $(td).text().trim())
      .get();
    if (cells.length < 2) return;
    const [symbol, name] = cells;
    if (symbol) out.push({ symbol: normalizeForYahoo(symbol), name, index: indexTag });
  });
  if (!out.length) {
    throw new Error(`לא נמצאו שורות בטבלת ${indexTag} - ייתכן שמבנה ה-HTML של ויקיפדיה השתנה (צריך לעדכן את הסלקטור)`);
  }
  return out;
}

async function fetchSp400() {
  return fetchIndexList('List_of_S%26P_400_companies', 'SP400');
}

async function fetchSp600() {
  return fetchIndexList('List_of_S%26P_600_companies', 'SP600');
}

async function updateLongTermUniverse() {
  const [sp500, sp400, sp600] = await Promise.all([fetchSp500(), fetchSp400(), fetchSp600()]);
  const merged = new Map();
  for (const row of [...sp500, ...sp400, ...sp600]) {
    if (!merged.has(row.symbol)) {
      merged.set(row.symbol, { symbol: row.symbol, name: row.name, indices: [row.index] });
    } else if (!merged.get(row.symbol).indices.includes(row.index)) {
      merged.get(row.symbol).indices.push(row.index);
    }
  }
  const tickers = Array.from(merged.values());
  await upsertTickers(tickers);
  console.log(
    `עודכנו ${tickers.length} טיקרים באוניברסת הניתוח ארוך-הטווח ` +
      `(S&P500: ${sp500.length}, S&P400: ${sp400.length}, S&P600: ${sp600.length}).`
  );
  return tickers;
}

if (require.main === module) {
  updateLongTermUniverse()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error('שגיאה בעדכון אוניברסת הניתוח ארוך-הטווח:', e);
      process.exit(1);
    });
}

module.exports = { updateLongTermUniverse, fetchSp400, fetchSp600 };
