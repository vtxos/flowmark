-- One record per fund and trading session. Reported flows are stored apart from the
-- changes in closing balance, which are only an estimate of flow.
CREATE TABLE fund_holdings (
  session_date TEXT NOT NULL, -- U.S. trading date, YYYY-MM-DD
  fund_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reported', 'missing', 'closed')),
  closing_sats INTEGER CHECK (closing_sats >= 0), -- 1 BTC is 100,000,000 satoshis
  reported_flow_sats INTEGER,
  reported_flow_usd INTEGER,
  aum_usd INTEGER CHECK (aum_usd >= 0),
  source TEXT NOT NULL,
  PRIMARY KEY (session_date, fund_id),
  CHECK ((status = 'reported') = (closing_sats IS NOT NULL))
);
