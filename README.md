# History Exporter (Dhan TOTP + Angel One)

NIFTY / SENSEX candles -> CSV. 5m (up to 5 years, Dhan) + daily (10y+).

## Deploy (Render)
1. Upload this folder to a GitHub repo.
2. Render -> New Web Service -> that repo. Build `npm install`, Start `npm start`.
3. (Optional) Environment: ACCESS_CODE (page lock), DHAN_CLIENT_ID, DHAN_PIN, DHAN_TOTP_SECRET,
   ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_PIN, ANGEL_TOTP_SECRET. If set, form fields can stay blank.
4. Open the URL on your phone, pick Dhan or Angel, fill credentials, Export, download CSVs.

## Notes
- Dhan: needs Data API plan + TOTP enabled. Token is generated automatically from Client ID + PIN + TOTP secret
  (or paste an access token). Intraday is fetched in 84-day windows (Dhan max 90).
- Angel: needs API key + client code + PIN + TOTP secret. Windows start at 90 days and drop to 6 days if Angel caps
  responses at 500 candles. Angel may not hold 5 years of intraday; the log shows how far back it went.
- Credentials are kept in memory for the job only. Job files are deleted after 2 hours / on restart.
- Free Render sleeps when idle: keep the page open until the export finishes.
- CSV columns: datetime_ist,date,time,open,high,low,close,volume,epoch
