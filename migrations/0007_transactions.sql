-- Daily inputs for the on-chain page, one value per row. A failed source leaves the others' rows as they were.
CREATE TABLE transactions_daily (
  dataset TEXT NOT NULL CHECK (dataset IN ('real', 'synthetic')), -- never mixed in one answer
  date TEXT NOT NULL, -- a completed UTC day, YYYY-MM-DD
  metric TEXT NOT NULL CHECK (metric IN ('feesSats', 'blocks', 'transactions', 'pending', 'transferredSats')), -- see src/transactions.ts
  value NUMERIC NOT NULL, -- a whole number, except for the average of pending transactions
  coverage REAL NOT NULL CHECK (coverage > 0 AND coverage <= 1), -- the share of the day that was measured, 1 for a complete value
  provider TEXT NOT NULL,
  retrieved_at TEXT NOT NULL, -- UTC, ISO 8601
  PRIMARY KEY (dataset, date, metric),
  CHECK (value >= 0 AND (typeof(value) = 'integer' OR (metric = 'pending' AND typeof(value) = 'real')))
) WITHOUT ROWID;

-- Finished answers of the on-chain endpoint, kept like those in futures_answers.
CREATE TABLE transactions_answers (
  period INTEGER NOT NULL,
  chart_range TEXT NOT NULL,
  version TEXT NOT NULL,
  body TEXT NOT NULL, -- JSON
  PRIMARY KEY (period, chart_range)
);
