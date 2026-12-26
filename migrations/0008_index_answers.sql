-- Finished answers of the Bitcoin Demand Index, one for each combination of its three periods. Kept like those in
-- futures_answers, except that the version names the Friday of the week instead of the day.
CREATE TABLE index_answers (
  etf_period INTEGER NOT NULL,
  futures_period INTEGER NOT NULL,
  onchain_period INTEGER NOT NULL,
  version TEXT NOT NULL,
  body TEXT NOT NULL, -- JSON
  PRIMARY KEY (etf_period, futures_period, onchain_period)
);
