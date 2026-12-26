-- Allows a new value for the on-chain page: the fees of the transactions that wait for a block. SQLite can't change what a
-- column accepts, so this copies the table. The last three values are no longer imported, but the days saved so far stay.
CREATE TABLE transactions_daily_new (
  dataset TEXT NOT NULL CHECK (dataset IN ('real', 'synthetic')), -- never mixed in one answer
  date TEXT NOT NULL, -- a completed UTC day, YYYY-MM-DD
  metric TEXT NOT NULL CHECK (metric IN ('feesSats', 'blocks', 'pendingFeesSats', 'transactions', 'pending', 'transferredSats')), -- see src/transactions.ts
  value NUMERIC NOT NULL, -- a whole number, except for the averages of what is pending
  coverage REAL NOT NULL CHECK (coverage > 0 AND coverage <= 1), -- the share of the day that was measured, 1 for a complete value
  provider TEXT NOT NULL,
  retrieved_at TEXT NOT NULL, -- UTC, ISO 8601
  PRIMARY KEY (dataset, date, metric),
  CHECK (value >= 0 AND (typeof(value) = 'integer' OR (metric IN ('pendingFeesSats', 'pending') AND typeof(value) = 'real')))
) WITHOUT ROWID;
INSERT INTO transactions_daily_new SELECT * FROM transactions_daily;
DROP TABLE transactions_daily;
ALTER TABLE transactions_daily_new RENAME TO transactions_daily;

-- Dropping the table dropped its triggers too. See 0009_data_changes.sql, also for why each one stays on one line.
CREATE TRIGGER transactions_daily_inserted AFTER INSERT ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
CREATE TRIGGER transactions_daily_updated AFTER UPDATE ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
CREATE TRIGGER transactions_daily_deleted AFTER DELETE ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
