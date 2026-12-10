// api/longterm.js
// Vercel Serverless Function: /api/longterm?action=login|logout|list
// עמוד "ניתוח ארוך-טווח" (web/longterm.html) - שלב ג' במתודולוגיה, מחליף את תפקיד
// hype.html. מוגן באותה סיסמה משותפת (MONI_PASSWORD) ואותו מנגנון עוגייה בדיוק כמו
// מוני/הייפ (ראו scanner/moniAuth.js) - בלי לייצר סיסמה/טבלת הרשאות נפרדת.
//
// action=login (POST {password}): מאמת מול MONI_PASSWORD, קובע עוגיית HttpOnly.
// action=logout (POST): מוחק את העוגייה.
// action=list (GET, ברירת מחדל): כל הציונים (4 העמודות + shallow_total) מהסריקה
//   השטחית החודשית האחרונה, ממוין מראש לפי shallow_total (ראו
//   scanner/db.js::getLatestLongTermShallowScores) - הטבלה הראשית בעמוד מציגה
//   את זה כברירת מחדל כרשימה מלאה, לא shortlist מצומצם (ראו שיחה מ-2026-12-10).

const { requireAuth, login, setAuthCookie, COOKIE_NAME } = require('../scanner/moniAuth');
const db = require('../scanner/db');

module.exports = async (req, res) => {
  const action = (req.query && req.query.action) || 'list';

  if (action === 'login') {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'method not allowed' });
      return;
    }
    const { password } = req.body || {};
    const r = login(password);
    if (!r.ok) {
      if (r.reason === 'not_configured') {
        res.status(500).json({
          error: 'MONI_PASSWORD לא מוגדר ב-Vercel. יש להגדיר Environment Variable בשם MONI_PASSWORD ולפרוס מחדש.',
        });
      } else {
        res.status(401).json({ error: 'סיסמה שגויה' });
      }
      return;
    }
    setAuthCookie(res, r.token);
    res.status(200).json({ ok: true });
    return;
  }

  if (action === 'logout') {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.status(200).json({ ok: true });
    return;
  }

  if (action !== 'list') {
    res.status(400).json({ error: 'unknown action' });
    return;
  }

  if (!requireAuth(req, res)) return;

  try {
    const rows = await db.getLatestLongTermShallowScores();
    res.status(200).json({ rows, scanMonth: rows[0] ? rows[0].scan_month : null, count: rows.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
