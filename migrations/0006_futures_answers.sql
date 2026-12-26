-- Finished answers of the futures endpoint, so page views don't have to work them out.
-- An answer counts only while its version matches the deployed code, the day and the data. See src/index.ts.
CREATE TABLE futures_answers (
  period INTEGER NOT NULL,
  chart_range TEXT NOT NULL,
  version TEXT NOT NULL,
  body TEXT NOT NULL, -- JSON
  PRIMARY KEY (period, chart_range)
);
