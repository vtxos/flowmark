-- What the Bitcoin Demand Index needs of each input at each period: its readings for the last weeks. Kept like the answers in
-- futures_answers, except that the version names the Friday of the newest week instead of the day, and only counts the data of
-- its own input. It takes the place of index_answers. A later migration can drop that one, but not before the code that uses it.
CREATE TABLE index_inputs (
  input TEXT NOT NULL,
  period INTEGER NOT NULL,
  version TEXT NOT NULL,
  body TEXT NOT NULL, -- JSON
  PRIMARY KEY (input, period)
);
