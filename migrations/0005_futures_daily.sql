-- Daily inputs for the futures page, one value per row. A failed feed leaves the others' rows as they were.
CREATE TABLE futures_daily (
  dataset TEXT NOT NULL CHECK (dataset IN ('real', 'synthetic')), -- never mixed in one answer
  date TEXT NOT NULL, -- a completed UTC day, YYYY-MM-DD
  metric TEXT NOT NULL CHECK (metric IN ('open_interest', 'funding_rates', 'taker_buy_volume', 'taker_sell_volume', 'close')),
  value REAL NOT NULL, -- as the provider sent it, in U.S. dollars or, for funding, in percent
  provider TEXT NOT NULL,
  market_scope TEXT NOT NULL, -- the exchanges and contracts it covers
  retrieved_at TEXT NOT NULL, -- UTC, ISO 8601
  PRIMARY KEY (dataset, date, metric)
) WITHOUT ROWID;
