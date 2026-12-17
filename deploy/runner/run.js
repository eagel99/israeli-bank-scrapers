#!/usr/bin/env node
/*
 * Scheduled runner for israeli-bank-scrapers.
 *
 * Reads a list of accounts from a JSON file (credentials may be written as
 * ${ENV_VAR} placeholders), scrapes each account in turn on a daily schedule,
 * and writes the results to DATA_DIR as JSON and CSV.
 *
 * Credentials are never logged and never written to DATA_DIR.
 *
 * Usage:
 *   node run.js            run on the schedule in SCHEDULE (default)
 *   node run.js --once     scrape every account once and exit
 *   node run.js --check    validate the config and launch the browser, without logging in anywhere
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LIB_PATH = process.env.IBS_LIB_PATH || path.resolve(__dirname, '../../lib');
// eslint-disable-next-line import/no-dynamic-require
const { createScraper, SCRAPERS, CompanyTypes } = require(LIB_PATH);

const env = process.env;
const CONFIG_FILE = env.CONFIG_FILE || '/config/accounts.json';
const DATA_DIR = env.DATA_DIR || '/data';
const SCHEDULE = (env.SCHEDULE ?? '06:00').trim();
const RUN_ON_START = parseBool(env.RUN_ON_START, true);
const DAYS_BACK = parseIntSafe(env.DAYS_BACK, 30);
const KEEP_RUNS = parseIntSafe(env.KEEP_RUNS, 60);
const TIMEOUT_MS = parseIntSafe(env.TIMEOUT_MS, 120000);
const FUTURE_MONTHS = env.FUTURE_MONTHS === undefined ? undefined : parseIntSafe(env.FUTURE_MONTHS, 1);
const SCREENSHOT_ON_FAILURE = parseBool(env.SCREENSHOT_ON_FAILURE, false);
const VERBOSE = parseBool(env.VERBOSE, false);
const EXECUTABLE_PATH = env.PUPPETEER_EXECUTABLE_PATH || undefined;
const CHROME_ARGS = (env.CHROME_ARGS || '--no-sandbox,--disable-dev-shm-usage')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

let stopping = false;
let sleepTimer = null;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function parseBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function parseIntSafe(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function slug(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/* ---------- config ---------- */

function resolvePlaceholders(value, where) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
      if (env[name] === undefined) {
        throw new Error(`${where}: environment variable ${name} is not set`);
      }
      return env[name];
    });
  }
  if (Array.isArray(value)) return value.map(v => resolvePlaceholders(v, where));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, where)]));
  }
  return value;
}

function loadConfig() {
  let raw;
  if (env.ACCOUNTS_JSON) {
    raw = env.ACCOUNTS_JSON;
  } else {
    if (!fs.existsSync(CONFIG_FILE)) {
      throw new Error(`Config file ${CONFIG_FILE} not found (or set ACCOUNTS_JSON)`);
    }
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Config is not valid JSON: ${e.message}`);
  }
  const list = Array.isArray(parsed) ? parsed : parsed.accounts;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('Config must contain a non-empty "accounts" array');
  }

  const names = new Set();
  return list
    .map((acc, i) => {
      const where = `accounts[${i}]`;
      if (!acc || typeof acc !== 'object') throw new Error(`${where}: must be an object`);
      if (acc.enabled === false) return null;
      const companyId = acc.companyId;
      if (!Object.values(CompanyTypes).includes(companyId)) {
        throw new Error(`${where}: unknown companyId "${companyId}". Valid: ${Object.values(CompanyTypes).join(', ')}`);
      }
      const name = slug(acc.name || companyId);
      if (!name) throw new Error(`${where}: name is empty`);
      if (names.has(name)) throw new Error(`${where}: duplicate name "${name}"`);
      names.add(name);

      const credentials = resolvePlaceholders(acc.credentials || {}, `${where} (${name})`);
      if (companyId === CompanyTypes.oneZero) {
        if (!credentials.otpLongTermToken) {
          throw new Error(`${where} (${name}): One Zero needs otpLongTermToken; interactive OTP is not supported here`);
        }
      } else {
        const required = SCRAPERS[companyId].loginFields;
        const missing = required.filter(f => !credentials[f]);
        if (missing.length) {
          throw new Error(`${where} (${name}): missing credential field(s): ${missing.join(', ')}`);
        }
      }
      return {
        name,
        companyId,
        credentials,
        daysBack: parseIntSafe(acc.daysBack, DAYS_BACK),
        options: acc.options && typeof acc.options === 'object' ? acc.options : {},
      };
    })
    .filter(Boolean);
}

/* ---------- output ---------- */

const CSV_COLUMNS = [
  'account',
  'accountNumber',
  'date',
  'processedDate',
  'description',
  'memo',
  'originalAmount',
  'originalCurrency',
  'chargedAmount',
  'chargedCurrency',
  'type',
  'status',
  'installmentNumber',
  'installmentTotal',
  'identifier',
  'category',
];

function csvCell(v) {
  if (v === undefined || v === null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function txnKey(t) {
  // processedDate and status are left out: a pending transaction that later
  // completes keeps the same key and replaces the pending row.
  return [
    t.accountNumber,
    t.date ? t.date.slice(0, 10) : '',
    t.identifier ?? '',
    t.originalAmount,
    t.description,
    t.installmentNumber ?? '',
  ].join('|');
}

function flatten(accountName, result) {
  const rows = [];
  for (const acc of result.accounts || []) {
    for (const t of acc.txns || []) {
      rows.push({
        account: accountName,
        accountNumber: acc.accountNumber,
        date: t.date,
        processedDate: t.processedDate,
        description: t.description,
        memo: t.memo,
        originalAmount: t.originalAmount,
        originalCurrency: t.originalCurrency,
        chargedAmount: t.chargedAmount,
        chargedCurrency: t.chargedCurrency,
        type: t.type,
        status: t.status,
        installmentNumber: t.installments ? t.installments.number : undefined,
        installmentTotal: t.installments ? t.installments.total : undefined,
        identifier: t.identifier,
        category: t.category,
      });
    }
  }
  return rows;
}

function mergeHistory(dir, accountName, result) {
  const historyFile = path.join(dir, 'transactions.json');
  let history = [];
  if (fs.existsSync(historyFile)) {
    try {
      history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    } catch (e) {
      log(`[${accountName}] could not read transactions.json, starting a new one: ${e.message}`);
    }
  }
  const byKey = new Map(history.map(t => [txnKey(t), t]));
  let added = 0;
  for (const row of flatten(accountName, result)) {
    const key = txnKey(row);
    if (!byKey.has(key)) added += 1;
    byKey.set(key, row);
  }
  const merged = [...byKey.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  writeFileAtomic(historyFile, JSON.stringify(merged, null, 2));
  const csv = [CSV_COLUMNS.join(','), ...merged.map(r => CSV_COLUMNS.map(c => csvCell(r[c])).join(','))].join('\n');
  // BOM so Excel opens Hebrew text correctly.
  writeFileAtomic(path.join(dir, 'transactions.csv'), `\ufeff${csv}\n`);
  return { added, total: merged.length };
}

function pruneRuns(runsDir) {
  if (KEEP_RUNS <= 0 || !fs.existsSync(runsDir)) return;
  const files = fs
    .readdirSync(runsDir)
    .filter(f => f.endsWith('.json'))
    .sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_RUNS))) {
    fs.unlinkSync(path.join(runsDir, f));
  }
}

/* ---------- scraping ---------- */

async function scrapeAccount(account) {
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - account.daysBack);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(DATA_DIR, account.name);
  fs.mkdirSync(dir, { recursive: true });

  const options = {
    companyId: account.companyId,
    startDate,
    combineInstallments: false,
    showBrowser: false,
    verbose: VERBOSE,
    timeout: TIMEOUT_MS,
    defaultTimeout: TIMEOUT_MS,
    executablePath: EXECUTABLE_PATH,
    args: CHROME_ARGS,
    ...(FUTURE_MONTHS !== undefined ? { futureMonthsToScrape: FUTURE_MONTHS } : {}),
    ...(SCREENSHOT_ON_FAILURE ? { storeFailureScreenShotPath: path.join(dir, `failure-${stamp}.png`) } : {}),
    ...account.options,
  };

  log(`[${account.name}] scraping ${account.companyId} from ${startDate.toISOString().slice(0, 10)}`);
  const started = Date.now();
  let result;
  try {
    const scraper = createScraper(options);
    scraper.onProgress((companyId, payload) => {
      if (VERBOSE) log(`[${account.name}] ${payload.type}`);
    });
    result = await scraper.scrape(account.credentials);
  } catch (e) {
    result = { success: false, errorType: 'GENERIC', errorMessage: e && e.message ? e.message : String(e) };
  }
  const seconds = Math.round((Date.now() - started) / 1000);

  const snapshot = {
    account: account.name,
    companyId: account.companyId,
    scrapedAt: new Date().toISOString(),
    startDate: startDate.toISOString(),
    ...result,
  };
  writeFileAtomic(path.join(dir, 'runs', `${stamp}.json`), JSON.stringify(snapshot, null, 2));
  pruneRuns(path.join(dir, 'runs'));

  const summary = {
    success: !!result.success,
    at: snapshot.scrapedAt,
    seconds,
    errorType: result.success ? undefined : result.errorType,
  };

  if (result.success) {
    writeFileAtomic(path.join(dir, 'latest.json'), JSON.stringify(snapshot, null, 2));
    const { added, total } = mergeHistory(dir, account.name, result);
    const txnCount = (result.accounts || []).reduce((n, a) => n + (a.txns ? a.txns.length : 0), 0);
    Object.assign(summary, {
      accounts: (result.accounts || []).length,
      transactions: txnCount,
      newTransactions: added,
    });
    log(
      `[${account.name}] ok in ${seconds}s: ${summary.accounts} account(s), ${txnCount} transaction(s), ${added} new, ${total} kept`,
    );
  } else {
    log(`[${account.name}] FAILED in ${seconds}s: ${result.errorType || 'unknown error'}`);
  }
  return summary;
}

async function runAll(accounts) {
  const statusFile = path.join(DATA_DIR, 'status.json');
  let status = {};
  if (fs.existsSync(statusFile)) {
    try {
      status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    } catch {
      status = {};
    }
  }
  status.accounts = status.accounts || {};
  status.lastRunStarted = new Date().toISOString();

  let failures = 0;
  for (const account of accounts) {
    if (stopping) break;
    const summary = await scrapeAccount(account);
    if (!summary.success) failures += 1;
    status.accounts[account.name] = {
      companyId: account.companyId,
      last: summary,
      lastSuccess: summary.success ? summary.at : status.accounts[account.name]?.lastSuccess,
    };
    status.lastRunFinished = new Date().toISOString();
    writeFileAtomic(statusFile, JSON.stringify(status, null, 2));
  }
  log(`run finished: ${accounts.length - failures} ok, ${failures} failed`);
  return failures;
}

/* ---------- schedule ---------- */

function parseSchedule(spec) {
  if (!spec || spec.toLowerCase() === 'once') return [];
  return spec.split(',').map(part => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(part.trim());
    if (!m || +m[1] > 23 || +m[2] > 59) {
      throw new Error(`SCHEDULE entry "${part}" is not HH:MM`);
    }
    return { h: +m[1], m: +m[2] };
  });
}

function nextRun(times, from = new Date()) {
  // Times are in the container's local time zone (set TZ, e.g. Asia/Jerusalem).
  let best = null;
  for (const { h, m } of times) {
    const d = new Date(from);
    d.setHours(h, m, 0, 0);
    if (d <= from) d.setDate(d.getDate() + 1);
    if (!best || d < best) best = d;
  }
  return best;
}

function sleepUntil(date) {
  return new Promise(resolve => {
    const tick = () => {
      if (stopping) return resolve();
      const ms = date - Date.now();
      if (ms <= 0) return resolve();
      // Wake at least once an hour so clock changes (DST) are picked up.
      sleepTimer = setTimeout(tick, Math.min(ms, 3600000));
      return undefined;
    };
    tick();
  });
}

async function check(accounts) {
  log(`config ok: ${accounts.length} account(s): ${accounts.map(a => `${a.name} (${a.companyId})`).join(', ')}`);
  const puppeteer = require(require.resolve('puppeteer', { paths: [LIB_PATH] }));
  const browser = await puppeteer.launch({ headless: true, executablePath: EXECUTABLE_PATH, args: CHROME_ARGS });
  const version = await browser.version();
  const page = await browser.newPage();
  await page.setContent('<html><body>ok</body></html>');
  await browser.close();
  log(`browser ok: ${version}`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const probe = path.join(DATA_DIR, `.write-test-${process.pid}`);
  fs.writeFileSync(probe, 'ok');
  fs.unlinkSync(probe);
  log(`data dir ok: ${DATA_DIR} is writable`);
}

async function main() {
  const argv = process.argv.slice(2);
  const accounts = loadConfig();

  if (argv.includes('--check')) {
    await check(accounts);
    return 0;
  }

  if (argv.includes('--once')) {
    return (await runAll(accounts)) > 0 ? 1 : 0;
  }

  const times = parseSchedule(SCHEDULE);
  log(
    `starting: ${accounts.length} account(s), schedule ${times.length ? SCHEDULE : 'once'}, TZ ${env.TZ || 'UTC'}, ${DAYS_BACK} days back`,
  );

  if (times.length === 0) {
    return (await runAll(accounts)) > 0 ? 1 : 0;
  }

  if (RUN_ON_START) await runAll(accounts);
  while (!stopping) {
    const at = nextRun(times);
    log(`next run at ${at.toString()}`);
    await sleepUntil(at);
    if (stopping) break;
    // Reload the config each time so edits apply without a restart.
    let current = accounts;
    try {
      current = loadConfig();
    } catch (e) {
      log(`config error, using the previous config: ${e.message}`);
    }
    await runAll(current);
  }
  return 0;
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`${sig} received, stopping`);
    stopping = true;
    if (sleepTimer) clearTimeout(sleepTimer);
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

if (require.main === module) {
  main()
    .then(code => process.exit(code))
    .catch(e => {
      log(`fatal: ${e.message}`);
      process.exit(2);
    });
}

module.exports = { loadConfig, parseSchedule, nextRun, txnKey, flatten, csvCell };
