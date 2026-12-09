-- סכמת DB למערכת איתור המומנטום היומי.
-- מתאים ל-Postgres מתארח (Supabase / Neon) - להריץ פעם אחת דרך ה-SQL editor שלהם.

create table if not exists tickers (
  symbol      text primary key,
  name        text,
  indices     text[] not null default '{}',   -- למשל {SP500,NDX100}
  active      boolean not null default true,
  updated_at  timestamptz not null default now()
);

-- מטמון נרות יומיים - נשמר כדי לא לשלוף מ-Yahoo מחדש בכל הרצה, ולאפשר בק-טסט מהיר.
create table if not exists daily_bars (
  symbol      text not null references tickers(symbol) on delete cascade,
  bar_date    date not null,
  high        numeric not null,
  low         numeric not null,
  close       numeric not null,
  volume      bigint not null,
  primary key (symbol, bar_date)
);
create index if not exists idx_daily_bars_symbol_date on daily_bars(symbol, bar_date desc);

-- תוצאות הסריקה היומית - תרחיש Wave A/B לכל טיקר, נכתב מחדש כל יום.
create table if not exists momentum_setups (
  symbol           text not null references tickers(symbol) on delete cascade,
  scan_date        date not null,
  valid            boolean not null,
  reason           text,
  current_close    numeric,
  wave_a_high      numeric,
  wave_a_high_days_ago integer,
  wave_b_low       numeric,
  entry            numeric,
  stop             numeric,
  stop_hist        numeric,
  target           numeric,
  add_level        numeric,
  anchored_vwap    numeric,
  created_at       timestamptz not null default now(),
  primary key (symbol, scan_date)
);
create index if not exists idx_momentum_setups_scan_date on momentum_setups(scan_date desc, valid desc);

-- ניקוד איכות התרחיש הטכני (0-100 בערך, ראו computeQualityScore ב-waveDetector.js) +
-- ניקוד פונדמנטלי "בסגנון הייפ" (score מ-buildAnalysis, ראו fundamentals.js) לכל תרחיש
-- תקף, כדי לדרג את "מועמדים היום" לפי איכות במקום סתם לפי סדר א"ב, ולסמן "⭐" למניה
-- שחזקה גם טכנית וגם פונדמנטלית (ראו run.js - הספים הראשוניים שם ניתנים לכיוונון).
alter table momentum_setups add column if not exists quality_score numeric;
alter table momentum_setups add column if not exists fundamentals_score numeric;
alter table momentum_setups add column if not exists fundamentals_data jsonb;
alter table momentum_setups add column if not exists combined_score numeric;
alter table momentum_setups add column if not exists high_quality boolean not null default false;

-- רשימת המעקב האישית של רון (מוזנת/מנוהלת דרך הפרונט-אנד).
create table if not exists watchlist (
  symbol      text primary key references tickers(symbol) on delete cascade,
  note        text,
  added_at    timestamptz not null default now()
);

-- תמונת מצב פונדמנטלית אחרונה לכל מניה ברשימת המעקב (מ-fundamentals.js, בסגנון הייפ).
create table if not exists fundamentals_snapshot (
  symbol        text primary key references tickers(symbol) on delete cascade,
  data          jsonb not null,   -- כל האובייקט שמחזיר fetchFundamentalsSnapshot
  fetched_at    timestamptz not null default now()
);

-- פוזיציות פתוחות שסומנו ידנית - שומר תמונת מצב קפואה (snapshot) של התרחיש בזמן הסימון,
-- כדי שהכניסה/סטופ/יעד יישארו מוצגים גם אם הסריקה היומית הבאה כבר לא מזהה תרחיש תקף לאותה
-- מניה (כי המחיר כבר זז אחרי שנכנסת). "סגירת" פוזיציה רק מסמנת closed_at, לא מוחקת - כדי
-- לשמור היסטוריה.
create table if not exists positions (
  id            bigserial primary key,
  symbol        text not null references tickers(symbol) on delete cascade,
  entry         numeric,
  stop          numeric,
  target        numeric,
  add_level     numeric,
  anchored_vwap numeric,
  wave_a_high   numeric,
  current_close numeric,
  note          text,
  opened_at     timestamptz not null default now(),
  closed_at     timestamptz
);
create index if not exists idx_positions_open on positions(symbol) where closed_at is null;

-- לוג הרצות הסריקה (לצורך דיבוג/ניטור מתי הרצה האחרונה הצליחה)
create table if not exists scan_runs (
  id            bigserial primary key,
  run_type      text not null,       -- 'daily_scan' | 'update_universe' | 'manual_refresh'
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  symbols_count integer,
  valid_count   integer,
  status        text,               -- 'ok' | 'error'
  error_message text
);

-- מצב האפליקציה "מוני" (עמוד /moni.html) - שורה אחת יחידה (id=1), מחליפה את הקובץ
-- המקומי moni_data.json שהיה בגרסה הישנה שרצה על המחשב האישי. כל האובייקט (פוזיציות,
-- ווטצ'ליסט, פוזיציות שזוהו מהצ'אט, תוכניות שמורות, היסטוריית שיחה, תוכנית יומית)
-- נשמר כ-JSON יחיד, בדיוק כמו שהפרונט-אנד היה שולח לקובץ המקומי.
create table if not exists moni_state (
  id          integer primary key default 1,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  constraint moni_state_singleton check (id = 1)
);

-- רשימת המעקב של עמוד "הייפ" (/hype.html) - עברה מ-localStorage בדפדפן למאגר משותף
-- כדי לאפשר רענון יומי אוטומטי בצד שרת (GitHub Actions), במקום רענון רק כשהדפדפן פתוח.
create table if not exists hype_watchlist (
  symbol      text primary key,
  added_at    timestamptz not null default now()
);

-- תוצאת הניתוח האחרונה (buildAnalysis) לכל טיקר ברשימת המעקב של הייפ - מתעדכן פעם ביום
-- ע"י scanner/hypeRefresh.js, כדי שהעמוד יציג נתונים שמורים במקום לחכות לרענון ידני.
create table if not exists hype_snapshot (
  symbol        text primary key references hype_watchlist(symbol) on delete cascade,
  data          jsonb not null,   -- האובייקט שמחזיר buildAnalysis
  fetched_at    timestamptz not null default now()
);

-- ============================================================================
-- מערכת ניתוח ארוך-הטווח (מחליפה את הייפ לגמרי - ראו README לפירוט מלא של השיטה:
-- 4 עמודות - מכפיל נורמלי 25%, ניתוח דוחות 30%, נרטיב מול מכפיל 25%, אנשי מפתח 20%
-- (10% Form4 אוטומטי + 10% שיקול דעת ידני של רון). שלב א' (ראו הצ'אט) בונה רק את
-- התשתית + עמודות 1+3; עמודות 2+4 (narrative_score/insider_score) מתווספות בשלב ב',
-- והסוכן העמוק (lt_deep_reports) בשלב ד' - העמודות כאן כבר קיימות כדי לא לדרוש
-- migration נוסף אז.
-- ============================================================================

-- רשימת המניות שרון הוסיף ידנית לאוניברסת הניתוח ארוך-הטווח (בנוסף ל-S&P 1500
-- Composite שמתעדכן אוטומטית ב-tickers.indices - ראו updateLongTermUniverse.js).
create table if not exists lt_watchlist (
  symbol      text primary key references tickers(symbol) on delete cascade,
  added_at    timestamptz not null default now()
);

-- תוצאת הסריקה השטחית (אוטומטית, חודשית) - שורה אחת לכל טיקר בכל חודש סריקה, כדי
-- לשמור היסטוריה (לא נדרס מחודש לחודש). shallow_total נשאר null כל עוד לא כל 4
-- העמודות זמינות (ראו הערה למעלה) - מוצג "חלקי" בפרונט-אנד עד אז.
create table if not exists lt_shallow_scores (
  symbol            text not null references tickers(symbol) on delete cascade,
  scan_month        date not null,          -- תמיד היום הראשון בחודש, למשל 2026-12-01
  multiple_score    numeric,
  multiple_data     jsonb,
  financials_score  numeric,
  financials_data   jsonb,
  narrative_score   numeric,                -- שלב ב'
  narrative_data    jsonb,
  insider_score     numeric,                -- שלב ב' (Form 4, 10% האוטומטי מתוך 20%)
  insider_data      jsonb,
  shallow_total     numeric,                -- משוקלל, רק כש-4 העמודות קיימות (ראו הערה)
  created_at        timestamptz not null default now(),
  primary key (symbol, scan_month)
);
create index if not exists idx_lt_shallow_scores_month on lt_shallow_scores(scan_month desc, shallow_total desc nulls last);

-- דוח הסוכן העמוק (שלב ד') - שורה אחת לכל טיקר, נדרסת בכל הרצה מחדש (ללא היסטוריה,
-- כמו hype_snapshot) כי זה "המצב הנוכחי שהוחלט עליו", לא מעקב לאורך זמן.
create table if not exists lt_deep_reports (
  symbol                  text primary key references tickers(symbol) on delete cascade,
  report_text             text,             -- הכתבה בעברית מהסוכן
  multiple_score_final    numeric,
  financials_score_final  numeric,
  narrative_score_final   numeric,
  insider_score_final     numeric,
  manual_people_score     numeric,          -- 10% שרון ממלא בעצמו אחרי קריאת הדוח - null עד אז
  final_total             numeric,          -- משוקלל מלא (כולל ה-10% הידני) ברגע שמולא
  generated_at            timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
