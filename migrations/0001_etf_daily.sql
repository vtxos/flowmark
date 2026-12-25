CREATE TABLE etf_daily (
  session_date TEXT PRIMARY KEY, -- U.S. trading date, YYYY-MM-DD
  net_flow_usd INTEGER NOT NULL, -- whole U.S. dollars, signed
  source TEXT NOT NULL
);
