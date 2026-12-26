-- Counts every change to the data. A stored answer is current as long as these counts stay the same, so checking it takes
-- a few rows instead of all the rows it is based on. Cloudflare limits how many rows an account can read per day.
CREATE TABLE data_changes (
  table_name TEXT PRIMARY KEY,
  count INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO data_changes VALUES ('etf_daily', 0), ('fund_holdings', 0), ('futures_daily', 0), ('transactions_daily', 0);

-- Each trigger stays on one line, and BEGIN and END in capitals, so that no tool splits it at the first semicolon.
CREATE TRIGGER etf_daily_inserted AFTER INSERT ON etf_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'etf_daily'; END;
CREATE TRIGGER etf_daily_updated AFTER UPDATE ON etf_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'etf_daily'; END;
CREATE TRIGGER etf_daily_deleted AFTER DELETE ON etf_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'etf_daily'; END;
CREATE TRIGGER fund_holdings_inserted AFTER INSERT ON fund_holdings BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'fund_holdings'; END;
CREATE TRIGGER fund_holdings_updated AFTER UPDATE ON fund_holdings BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'fund_holdings'; END;
CREATE TRIGGER fund_holdings_deleted AFTER DELETE ON fund_holdings BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'fund_holdings'; END;
CREATE TRIGGER futures_daily_inserted AFTER INSERT ON futures_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'futures_daily'; END;
CREATE TRIGGER futures_daily_updated AFTER UPDATE ON futures_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'futures_daily'; END;
CREATE TRIGGER futures_daily_deleted AFTER DELETE ON futures_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'futures_daily'; END;
CREATE TRIGGER transactions_daily_inserted AFTER INSERT ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
CREATE TRIGGER transactions_daily_updated AFTER UPDATE ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
CREATE TRIGGER transactions_daily_deleted AFTER DELETE ON transactions_daily BEGIN UPDATE data_changes SET count = count + 1 WHERE table_name = 'transactions_daily'; END;
