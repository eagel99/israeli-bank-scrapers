# Running the scrapers on TrueNAS SCALE

This folder turns the library into a small service: a Docker image with Node and Chromium that scrapes your accounts on a daily schedule and writes the results to a folder on your pool.

- `Dockerfile`: builds the library from this branch, downloads the Chrome version its Puppeteer release expects, and adds the system libraries Chrome needs, so it runs headless in the container.
- `runner/run.js`: reads `accounts.json`, scrapes each account in turn, writes JSON and CSV, and logs a one-line summary per account. It never logs credentials and never writes them to the data folder.
- `docker-compose.yml`: the app definition for TrueNAS (Apps > Install via YAML).
- `accounts.example.json`: a template for your accounts file.

Written for TrueNAS SCALE 24.10 (Electric Eel) and later, where apps run on Docker.

## Install on TrueNAS

1. **Create two datasets or folders**, for example `/mnt/tank/apps/bank-scrapers/config` and `/mnt/tank/apps/bank-scrapers/data` (replace `tank` with your pool). Give the `apps` user (uid 568) read access to `config` and write access to `data`. Keep `config` closed to everyone else, since it will hold your bank passwords.

2. **Write the accounts file.** Copy `accounts.example.json` to `config/accounts.json` and fill it in. Each entry needs `companyId` and the login fields for that company, listed below. `name` names the output folder, `daysBack` overrides the global `DAYS_BACK`, and `"enabled": false` skips an entry. A value can be written as `${SOME_VAR}`, which is read from the app's environment, so you can keep the passwords in the app settings instead of the file.

3. **Build the image** on the TrueNAS host. Open System Settings > Shell (or SSH in) and run:

   ```sh
   sudo docker build -f deploy/Dockerfile -t israeli-bank-scrapers-runner:latest \
     https://github.com/eagel99/israeli-bank-scrapers.git#deploy/truenas-runner
   ```

   Docker fetches the branch from GitHub and builds it there. It takes a few minutes the first time. Run the same command again later to pick up changes, then restart the app.

4. **Install the app.** In the TrueNAS web UI go to Apps > Discover Apps, open the three-dot menu and choose **Install via YAML**. Name it `bank-scrapers`, paste `docker-compose.yml`, change the two `/mnt/tank/...` paths to yours, and save.

5. **Check it.** Open the app's logs. You should see one line per account, such as `[leumi] ok in 41s: 2 account(s), 37 transaction(s), 5 new`. To check the setup without logging in to any bank, run this in the shell:

   ```sh
   sudo docker exec bank-scrapers node /app/deploy/runner/run.js --check
   ```

   It validates `accounts.json`, starts Chromium, and confirms that `/data` is writable.

## Output

For each account, under the data folder:

| File | What it holds |
| --- | --- |
| `<name>/transactions.csv` | every transaction seen so far, one row each, ready for Excel or Google Sheets |
| `<name>/transactions.json` | the same rows as JSON |
| `<name>/latest.json` | the full result of the last successful scrape, balances included |
| `<name>/runs/<time>.json` | the raw result of each run, failed ones included; the newest `KEEP_RUNS` are kept |
| `status.json` | when each account last ran, whether it worked, and its error type if not |

Transactions are merged across runs. A pending transaction that later completes replaces its pending row, as long as the bank keeps the same date, amount, description and reference number for it.

## Settings

All are environment variables in the compose file.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCHEDULE` | `06:00` | daily run times in `TZ`, comma separated; `once` runs one time and exits |
| `RUN_ON_START` | `true` | also run when the container starts |
| `TZ` | `Asia/Jerusalem` | time zone for the schedule and the logs |
| `DAYS_BACK` | `30` | how many days back each run fetches |
| `FUTURE_MONTHS` | library default | months ahead to fetch on card scrapers |
| `KEEP_RUNS` | `60` | raw run files kept per account; `0` keeps all |
| `TIMEOUT_MS` | `120000` | page and navigation timeout |
| `SCREENSHOT_ON_FAILURE` | `false` | save a picture of the page when a scrape fails; it may show account data |
| `VERBOSE` | `false` | log each scraper step |
| `CONFIG_FILE` | `/config/accounts.json` | where the accounts file is read from |
| `ACCOUNTS_JSON` | unset | the whole accounts file as one variable, instead of `CONFIG_FILE` |

The accounts file is read again before every scheduled run, so edits apply without restarting the app.

To run on TrueNAS's own scheduler instead, set `SCHEDULE: once` and `restart: "no"`, and add a cron job (System Settings > Advanced > Cron Jobs) that runs `docker start bank-scrapers`.

## Login fields

| `companyId` | Fields |
| --- | --- |
| `hapoalim` | `userCode`, `password` |
| `leumi` | `username`, `password` |
| `mizrahi` | `username`, `password` |
| `discount`, `mercantile` | `id`, `password`, `num` |
| `otsarHahayal`, `beinleumi`, `massad`, `union`, `pagi` | `username`, `password` |
| `max`, `visaCal` | `username`, `password` |
| `isracard`, `amex` | `id`, `card6Digits`, `password` |
| `yahav` | `username`, `nationalID`, `password` |
| `beyahadBishvilha`, `behatsdaa` | `id`, `password` |
| `oneZero` | `email`, `password`, `otpLongTermToken` (get the token once with the library's two-factor flow; there is no way to type a code here) |

Any other `ScraperOptions` field can be set per account under `"options"`.

## Building elsewhere

From a clone of this branch on any machine with Docker:

```sh
docker build -f deploy/Dockerfile -t israeli-bank-scrapers-runner:latest .
docker run --rm --shm-size=1g --user "$(id -u):$(id -g)" -v "$PWD/deploy/data:/data" \
  -v "$PWD/deploy/accounts.json:/config/accounts.json:ro" \
  -e SCHEDULE=once israeli-bank-scrapers-runner:latest
```

`deploy/accounts.json` and `deploy/data/` are git-ignored so credentials and results stay out of the repository.

## Notes

- This branch is `master` plus the fix branches `fix/redact-sensitive-data`, `feat/puppeteer-25`, `fix/cal-login-errors-and-isracard-date`, `fix/leumi-transactions-page` and `fix/isracard-billing-year`.
- The image uses Chrome for Testing at the version Puppeteer pins (downloaded at build time, x86-64 only). Debian's `chromium` is installed too; set `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium` to use it instead.
- Chromium runs with `--no-sandbox` because Docker's default seccomp profile blocks its sandbox. The container drops all capabilities instead. Set `CHROME_ARGS` to change the flags.
- Bank sites change. When a scraper breaks, its fix lands in the library first; rebuild the image to pick it up.
