-- Finished answers of the endpoint, one per gauge period, so page views don't have to work them out.
-- An answer counts only while its version matches the deployed code and the data. See src/index.ts.
CREATE TABLE answers (
  period INTEGER PRIMARY KEY,
  version TEXT NOT NULL,
  body TEXT NOT NULL -- JSON
);
