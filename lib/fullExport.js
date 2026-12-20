// ---- Full business export, for an AI (or a person) to read (20/12/2026). ----
//
// One workbook: fleet, due back, available bikes, customers, contracts,
// accounts, deposits, cash, bike ledger, service records. Built by READING
// the same Drive JSON files every page reads, never by writing to them.
//
// Two outputs, same content:
//   - a download from Settings (.xlsx, or the fleet tab alone as .csv)
//   - a private Google Sheet, replaced in place (same link every time), by
//     the Settings button or the nightly cron (api/admin/reset.js,
//     ?cron=fullExport)
//
// KEEP-LAST-GOOD: every source is read and checked, and the whole workbook
// built, BEFORE the Sheet is touched. Any read failure throws, so a bad
// night leaves the previous export standing with its own dates on it.
//
// WHY THE NIGHTLY RUN HAS ITS OWN STORED LOGIN: the calendar automation
// account only has drive.readonly, so it cannot save anything. Turning the
// nightly export on in Settings stores that staff session's Google refresh
// token, encrypted with SESSION_SECRET (same AES-256-GCM as the session
// cookie), in the app's Redis. Turning it off deletes it. It is refreshed
// from a live session about once a day (see refreshNightlyCredential).
//
// The Sheet lives in its OWN top-level folder, not "AA Scooters App Data":
// that folder is shared with the calendar account, and this must be private.
//
// Deliberately LEFT OUT: passport numbers, phone numbers, chat names/IDs and
// document links. The app never records "in service", so it isn't invented.
const { Readable } = require('stream');
const {
  ensureAppFolder, ensureNamedFolder, findNamedFolder, listAppFiles, driveClientFromSession
} = require('./googleDrive');
const { encryptSession, decryptSession } = require('./session');
const { getRedisConfig, redisCommand, acquireLock, releaseLock } = require('./lock');
const { MONTH_SHEET_NAMES } = require('./monthSheets');
const { buildXlsx } = require('./xlsx');

const EXPORT_FOLDER_NAME = 'AA Scooters Exports';
const EXPORT_SHEET_NAME = 'AA Scooters - Full Export';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const SETTINGS_KEY = 'aa:fullExport:settings';
const STATUS_KEY = 'aa:fullExport:status';

// ================== cell helpers ==================
const txt = (v) => (v === null || v === undefined ? '' : String(v).trim().replace(/[ \t]+/g, ' '));
const norm = (v) => txt(v).toLowerCase().replace(/\s+/g, ' ');
// Blank stays blank -- never 0. Text that isn't a plain number stays text.
function num(v) {
  if (typeof v === 'number') return isFinite(v) ? v : '';
  const s = txt(v);
  if (!s) return '';
  const n = Number(s.replace(/[,฿\s]/g, ''));
  return isNaN(n) ? s : n;
}
// Any stored date -> YYYY-MM-DD (unambiguous). Unrecognised text is kept.
function date(v) {
  const s = txt(v);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s;
}
const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
function time(v) {
  const m = /^(\d{1,2}:\d{2})(:\d{2})?/.exec(txt(v));
  return m ? m[1] : txt(v);
}
const dayDiff = (a, b) => (isIso(a) && isIso(b) ? Math.round((Date.parse(a) - Date.parse(b)) / 86400000) : '');
// Free-text fields sometimes have a phone number typed into them.
function scrub(v) {
  return txt(v).replace(/\+?\d[\d\s().-]{7,}\d/g, (hit) => {
    const digits = hit.replace(/\D/g, '').length;
    if (/\d{4}-\d{2}-\d{2}/.test(hit)) return hit;
    return digits >= 9 && digits <= 15 ? '[number removed]' : hit;
  });
}
// Vercel runs in UTC; the shop runs on Bangkok time (UTC+7, no DST).
function bangkok(d) {
  const iso = new Date(d.getTime() + 7 * 3600000).toISOString();
  return { date: iso.slice(0, 10), stamp: `${iso.slice(0, 10)} ${iso.slice(11, 16)} (Bangkok)` };
}

// ================== matching rules: same as bikes.html ==================
// normalizeBikeName / bikeNamesMatch / findCurrentRenter are ports of
// bikes.html's. If that page's rules change, change these too.
const SUFFIXES = new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
function normalizeBikeName(s) {
  return (s || '').toString().toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
function bikeNamesMatch(a, b) {
  const na = normalizeBikeName(a), nb = normalizeBikeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = na.split(' '), tb = nb.split(' ');
  const shorter = ta.length <= tb.length ? ta : tb, longer = ta.length <= tb.length ? tb : ta;
  if (shorter.every((tok, i) => tok === longer[i])) return !longer.slice(shorter.length).some((t) => SUFFIXES.has(t));
  return na.includes(nb) || nb.includes(na);
}
const isOpen = (situation) => norm(situation) !== 'returned';

// Best row for a bike in another sheet: exact name first, then fuzzy.
function findBikeRow(rows, nameCol, bike) {
  const target = normalizeBikeName(bike);
  return rows.find((r) => r && normalizeBikeName(r[nameCol]) === target) ||
    rows.find((r) => r && bikeNamesMatch(r[nameCol], bike)) || null;
}

// ================== accounts helpers: same as accounts.html ==================
const SUMMARY_LABELS = ['total', 'total expenses', 'total expense', 'total income', 'bussiness expenses',
  'business expenses', 'bussiness expense', 'business expense', 'personal expenses total', 'personal expenses',
  'wages and bike purchase', 'wages and bike purchases', 'expenses less purchases', 'income for month',
  'income for the month', 'income less invesment', 'income less investment', 'net profit', 'actual profit', 'final profit'];
const isSummaryLabel = (raw) => { const t = norm(raw); return t.startsWith('% of ') || SUMMARY_LABELS.includes(t); };
const EXPENSE_TYPES = { business: 'Business', personal: 'Personal', wages: 'Wages / bike purchase', transfer: 'Transfer (pending)', transfercomplete: 'Transfer (complete)' };
// [heading, label column, value column, label, percent?] -- 0-based columns
const SUMMARY_ITEMS = [
  ['Income', 6, 8, 'income for month'],
  ['Income less investment', 6, 8, 'income less invesment'],
  ['Total expenses', 1, 2, 'total expenses'],
  ['Business expenses', 1, 2, 'bussiness expenses'],
  ['Personal expenses', 1, 2, 'personal expenses total'],
  ['Wages and bike purchases', 1, 2, 'wages and bike purchase'],
  ['Net profit', 9, 10, 'net profit'],
  ['Actual profit', 9, 10, 'actual profit'],
  ['Business expenses as % of income', 6, 8, '% of bussiness expenses vs income', true],
  ['All expenses as % of income', 6, 8, '% of total busniness and personal vs income', true],
  ['Cash balance', 11, 12, 'cash'],
  ['Bank balance', 11, 12, 'bank'],
  ['Bank less deposits', 11, 12, 'bank less deposit'],
  ['Wise less deposits', 11, 12, 'wise(less deposit)'],
  ['Revolut less deposits', 11, 12, 'revolut(less deposit)'],
  ['Total cash + bank + wise', 11, 12, 'total (cash + bank+wise)'],
  ['Deposits held', 11, 12, 'deposits all']
];
const DEPOSIT_TABLES = [['Bank / QR scan', 14], ['Wise', 17], ['Revolut', 21]]; // first col: date, then amount, name

function splitsText(note, amount) {
  const s = txt(note);
  if (!s) return '';
  if (s[0] !== '[') return s;
  try {
    return JSON.parse(s).filter((x) => x && x.bike).map((x) => `${txt(x.bike)} (${x.amount === undefined ? amount : x.amount})`).join('; ');
  } catch (e) { return ''; }
}

function readMonth(label, rows, notes) {
  const note = new Map((notes || []).map(([r, c, t]) => [r + ',' + c, t]));
  const income = [], expenses = [];
  let prevBlank = false;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (isSummaryLabel(r[1]) || isSummaryLabel(r[6])) break;
    const blank = [r[0], r[1], r[2], r[5], r[6], r[8]].every((v) => txt(v) === '');
    if (blank) { if (prevBlank) break; prevBlank = true; continue; }
    prevBlank = false;
    if (txt(r[1]) || txt(r[2])) {
      const type = EXPENSE_TYPES[norm(note.get(i + 1 + ',5'))] || 'Business';
      expenses.push([label, date(r[0]), scrub(r[1]), num(r[2]), txt(r[3]), type, splitsText(note.get(i + 1 + ',2'), num(r[2]))]);
    }
    if (txt(r[6]) || txt(r[8])) {
      income.push([label, date(r[5]), scrub(r[6]), scrub(r[7]), num(r[8]), txt(r[9]), splitsText(note.get(i + 1 + ',7'), num(r[8]))]);
    }
  }
  const summary = SUMMARY_ITEMS.map(([, lc, vc, want, pct]) => {
    const row = rows.find((r) => r && norm(r[lc]) === want);
    const v = row ? num(row[vc]) : '';
    return pct && typeof v === 'number' ? Math.round(v * 10000) / 100 : v;
  });
  const deposits = [];
  DEPOSIT_TABLES.forEach(([where, c]) => {
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] || [];
      if (norm(r[c]).startsWith('total')) break;
      if (!txt(r[c + 1]) && !txt(r[c + 2])) continue;
      deposits.push([where, date(r[c]), num(r[c + 1]), scrub(r[c + 2])]);
    }
  });
  return { income, expenses, summary, deposits };
}

// ================== building the tabs (pure: no Drive, no clock) ==================
// src: { sheets: {name: rows}, months: [{year, name, rows, notes}] }
// info: { now: Date, refreshed: Date|null, sources: [{name, modifiedTime}] }
function buildTabs(src, info) {
  const S = (name) => src.sheets[name] || [];
  const today = bangkok(info.now).date;
  const generated = bangkok(info.now).stamp;
  const refreshed = info.refreshed ? bangkok(info.refreshed).stamp : '';
  const checks = [];

  // ---- fleet source rows (Parts & Oil change), sold bikes removed ----
  const parts = S('Parts_and_Oil_change');
  const heads = (parts[0] || []).map(norm);
  const col = (...names) => { for (const n of names) { const i = heads.indexOf(n); if (i !== -1) return i; } return -1; };
  const P = {
    oil: col('oil change'), next: col('next oil change'), date: col('date'),
    km: col('last kilometers check', 'last km check', 'last oil check'),
    notes: col('notes'), contacted: col('oil change contacted on')
  };
  for (const [k, label] of [['next', 'next oil change'], ['km', 'last kilometers check'], ['date', 'date']]) {
    if (P[k] === -1) throw new Error(`The Parts and Oil Change data has no "${label}" column any more, so the export was stopped.`);
  }
  const cell = (r, i) => (i === -1 ? '' : r[i]);
  const sold = S('bikes_notes').filter((n) => { try { const p = JSON.parse(n[1]); return !!(p && (p.soldAmount || p.reason)); } catch (e) { return false; } }).map((n) => n[0]);
  const isSold = (name) => sold.some((n) => bikeNamesMatch(n, name));
  const fleetRows = parts.slice(1).filter((r) => r && txt(r[0]) && !isSold(r[0]));
  if (!fleetRows.length) throw new Error('No bikes were found, so the export was stopped.');

  // ---- customer rentals ----
  const ledger = new Map(S('customer_notes').filter((n) => n[1] === 2).map((n) => [n[0], n[2]]));
  const rentals = S('customer').slice(1).map((r, i) => ({
    sheetRow: i + 2, contact: r[1], name: txt(r[2]), nationality: txt(r[3]), bike: txt(r[5]), from: date(r[7]),
    due: date(r[8]), time: time(r[9]), deliver: r[10], total: num(r[11]), paidBy: txt(r[12]), situation: txt(r[13])
  })).filter((r) => r.name);
  const tax = S('Bike_Tax').slice(1);
  const contracts = S('Contract').slice(1).filter((r) => r && txt(r[3]));
  const pending = contracts.filter((r) => norm(r[16]) === 'pending');

  const winners = new Map(); // sheetRow -> [bikes]
  const fleet = fleetRows.map((r) => {
    const name = txt(r[0]);
    const open = rentals.filter((x) => isOpen(x.situation) && bikeNamesMatch(x.bike, name));
    const renter = open.length ? open[open.length - 1] : null;
    if (renter) winners.set(renter.sheetRow, (winners.get(renter.sheetRow) || []).concat(name));
    const last = renter ? null : rentals.filter((x) => !isOpen(x.situation) && isIso(x.due) && bikeNamesMatch(x.bike, name))
      .sort((a, b) => (a.due < b.due ? 1 : -1))[0];
    const days = renter ? dayDiff(renter.due, today) : '';
    const t = findBikeRow(tax, 1, name) || [];
    const km = num(cell(r, P.km)), next = num(cell(r, P.next)), checked = date(cell(r, P.date));
    const contacted = date(cell(r, P.contacted));
    return {
      name, renter, days, km, next, checked, last,
      dueStatus: days === '' ? '' : days < 0 ? `Overdue by ${-days} day${days === -1 ? '' : 's'}` : days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : `Due in ${days} days`,
      oilDate: date(cell(r, P.oil)),
      left: typeof km === 'number' && typeof next === 'number' ? next - km : '',
      service: contacted ? `Customer contacted about oil change on ${contacted}, not marked completed` : '',
      hold: pending.filter((c) => bikeNamesMatch(c[6], name)).map((c) => `Pending booking: ${txt(c[3])}, ${date(c[7])} to ${date(c[8])}`).join('; '),
      notes: scrub(cell(r, P.notes)), category: txt(t[10])
    };
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));

  // ---- checks worth a human's eye ----
  const seen = new Map();
  fleet.forEach((b) => { const k = normalizeBikeName(b.name); if (seen.has(k)) checks.push(`"${b.name}" is listed more than once in Parts & Oil.`); seen.set(k, 1); });
  rentals.filter((r) => isOpen(r.situation)).forEach((r) => {
    const bikes = winners.get(r.sheetRow) || [];
    if (!bikes.length) checks.push(`Open rental not shown on any bike: ${r.name}, ${r.bike || 'no bike written'}, due ${r.due || 'no date'}. Either a newer rental of that bike is also open, or the bike name doesn't match the fleet list.`);
    if (bikes.length > 1) checks.push(`One rental (${r.name}, ${r.bike}) matches ${bikes.length} bikes: ${bikes.join(', ')}.`);
  });

  const rented = fleet.filter((b) => b.renter), free = fleet.filter((b) => !b.renter);
  const byDue = rented.slice().sort((a, b) => (a.renter.due || '9999').localeCompare(b.renter.due || '9999'));

  // ---- accounts ----
  const accounts = [], income = [], expenses = [];
  let latest = null;
  src.months.forEach((m) => {
    const idx = MONTH_SHEET_NAMES.indexOf(m.name);
    const label = `${m.year}-${String(idx + 1).padStart(2, '0')}`;
    const x = readMonth(label, m.rows, m.notes);
    accounts.push([label, ...x.summary]); income.push(...x.income); expenses.push(...x.expenses);
    if (label <= today.slice(0, 7)) latest = { label, deposits: x.deposits };
  });

  // ---- cash ledger ----
  const cashRows = S('cash');
  const summaryAt = cashRows.findIndex((r, i) => i > 0 && r && norm(r[1]) === 'income');
  const cash = [];
  cashRows.slice(1, summaryAt === -1 ? undefined : summaryAt).forEach((r) => {
    if (txt(r[1]) || txt(r[2])) cash.push(['In', date(r[0]), scrub(r[1]), num(r[2])]);
    if (txt(r[5]) || txt(r[6])) cash.push(['Out', date(r[4]), scrub(r[5]), num(r[6])]);
  });

  // ---- bike income / expense ledger ----
  const bikeLedger = S('bikes'), bl = [];
  let section = 'Income';
  bikeLedger.slice(1).forEach((r) => {
    const name = txt((r || [])[0]);
    if (norm(name) === 'expenses') { section = 'Expenses'; return; }
    if (name) bl.push([section, name, ...Array.from({ length: 18 }, (_, i) => num(r[i + 1]))]);
  });
  const blHead = ['Type', 'Bike', ...Array.from({ length: 18 }, (_, i) => txt((bikeLedger[0] || [])[i + 1]).replace(/\.0$/, ''))];

  const fleetTab = [['Bike', 'Status', 'Current renter', 'Rental start', 'Due back date', 'Due back time', 'Due status', 'Days until due',
    'Last odometer km', 'Odometer checked on', 'Days since odometer check', 'Last oil change', 'Next oil change at km', 'Km until oil change (from last reading)',
    'Open service item', 'Upcoming booking', 'Last returned', 'Category', 'Mechanic notes (history)', 'Export generated', 'Data last changed'],
  ...fleet.map((b) => [b.name, b.renter ? 'Rented' : 'Available', b.renter ? b.renter.name : '', b.renter ? b.renter.from : '',
    b.renter ? b.renter.due : '', b.renter ? b.renter.time : '', b.dueStatus, b.days, b.km, b.checked, dayDiff(today, b.checked), b.oilDate,
    b.next, b.left, b.service, b.hold, b.last ? b.last.due : '', b.category, b.notes, generated, refreshed])];

  // Service columns that the old spreadsheet calculated are frozen at their
  // import-day values, so they are dropped rather than shown as current.
  const skip = new Set(['status', 'days since last oil change', '']);
  const serviceCols = heads.map((h, i) => [h, i]).filter(([h]) => !skip.has(h));

  const tabs = [
    { name: 'Fleet', rows: fleetTab },
    { name: 'Due back', rows: [['Due back date', 'Due back time', 'Due status', 'Bike', 'Renter', 'Rental start', 'Total price', 'Paid by'],
      ...byDue.map((b) => [b.renter.due, b.renter.time, b.dueStatus, b.name, b.renter.name, b.renter.from, b.renter.total, b.renter.paidBy])] },
    { name: 'Available now', rows: [['Bike', 'Category', 'Last returned', 'Upcoming booking', 'Km until oil change (from last reading)', 'Open service item'],
      ...free.map((b) => [b.name, b.category, b.last ? b.last.due : '', b.hold, b.left, b.service])] },
    { name: 'Customers', rows: [['Name', 'Nationality', 'Bike', 'Rental start', 'Return date', 'Return time', 'State', 'Total price', 'Paid by', 'How they contacted us', 'Delivery', 'Rental history (extensions)'],
      ...rentals.slice().reverse().map((r) => [r.name, r.nationality, r.bike, r.from, r.due, r.time, isOpen(r.situation) ? 'Open' : 'Returned', r.total, r.paidBy, scrub(r.contact), scrub(r.deliver), scrub(ledger.get(r.sheetRow))])] },
    { name: 'Contracts', rows: [['Date', 'Name', 'Nationality', 'Bike', 'Rental start', 'Return date', 'Return time', 'Status', 'Total price', 'Paid by', 'Deposit method', 'Deposit amount', 'Deposit currency', 'Delivery fee', 'Delivery', 'Delivery time', 'How they contacted us'],
      ...contracts.slice().reverse().map((r) => [date(r[0]), txt(r[3]), txt(r[4]), txt(r[6]), date(r[7]), date(r[8]), time(r[9]), txt(r[16]), num(r[11]), txt(r[12]), txt(r[13]), num(r[14]), txt(r[26]), num(r[15]), scrub(r[10]), time(r[21]), scrub(r[1])])] },
    { name: 'Accounts by month', rows: [['Month', ...SUMMARY_ITEMS.map((s) => s[0])], ...accounts] },
    { name: 'Income', rows: [['Month', 'Date', 'Income', 'Customer', 'Amount', 'Paid by', 'Split across bikes'], ...income] },
    { name: 'Expenses', rows: [['Month', 'Date', 'Expense', 'Amount', 'Paid with', 'Type', 'Split across bikes'], ...expenses] },
    { name: 'Deposits held', rows: [['Held in', 'Date', 'Amount', 'Customer', 'Accounts month'], ...(latest ? latest.deposits.map((d) => [...d, latest.label]) : [])] },
    { name: 'Cash ledger', rows: [['In or out', 'Date', 'Description', 'Amount'], ...cash] },
    { name: 'Bike income and costs', rows: [blHead, ...bl] },
    { name: 'Service records', rows: [serviceCols.map(([, i]) => (i === P.km ? 'Last odometer km' : i === P.date ? 'Odometer checked on' : txt(parts[0][i]))), ...fleetRows.map((r) => serviceCols.map(([, i]) => {
      const v = r[i]; return typeof v === 'number' ? v : isIso(date(v)) ? date(v) : scrub(v); }))] },
    { name: 'Bike details', rows: [['Bike', 'Sold', 'Model year', 'Plate', 'Por Ror Bor (as recorded)', 'Insurance', 'Category', 'Make', 'Model', 'CC', 'Key', 'ABS', 'Traction control', 'Deposit', 'Box'],
      ...tax.filter((r) => r && txt(r[1])).map((r) => [txt(r[1]), isSold(r[1]) ? 'Yes' : '', num(r[2]), txt(r[3]), date(r[4]), scrub(r[9]), ...[10, 11, 12, 13, 14, 15, 16].map((c) => txt(r[c])), num(r[17]), txt(r[18])])] },
    { name: 'Prices', rows: S('rates_per_day').filter((r) => r && r.some((v) => txt(v))).map((r) => r.map(num)) },
    { name: 'Waiting list', rows: S('waiting_list').filter((r) => r && r.some((v) => txt(v))).map((r) => r.map((v) => (typeof v === 'number' ? v : scrub(v)))) }
  ].map((t) => ({ name: t.name, rows: t.rows.length ? t.rows : [['(nothing recorded)']] }));

  const counts = { bikes: fleet.length, rented: rented.length, available: free.length, overdue: rented.filter((b) => b.days !== '' && b.days < 0).length, rentals: rentals.length, contracts: contracts.length };
  const readMe = [['AA Scooters full export', ''],
    ['Export generated', generated],
    ['Data last changed in the app', refreshed],
    ['Bikes in fleet (sold bikes excluded)', counts.bikes], ['Rented', counts.rented], ['Available', counts.available], ['Overdue', counts.overdue],
    ['Latest accounts month', latest ? latest.label : ''],
    ['', ''],
    ['HOW TO READ THIS', ''],
    ['Dates', 'YYYY-MM-DD, Bangkok time. Money is Thai baht unless a currency is shown.'],
    ['Blank cells', 'Nothing is recorded. A blank is never a zero.'],
    ['Status', 'Rented or Available, using the same rule as the Bikes Status page. The app has no "in service" setting, so a bike in the workshop shows as Available unless it is rented.'],
    ['Open service item', 'Only filled when a customer was contacted about an oil change and it is not marked completed.'],
    ['Km until oil change', 'Next oil change minus the LAST RECORDED odometer reading, not the live odometer. Check how old the reading is.'],
    ['Accounts by month', 'Copied as shown on the Accounts page. Includes personal expenses and wages.'],
    ['Deposits held', 'Bank, Wise and Revolut deposits only. Cash deposits are on the Contracts tab.'],
    ['Left out on purpose', 'Passport numbers, phone numbers, chat names and IDs, document links.'],
    ['', ''],
    ['THINGS TO CHECK', checks.length ? '' : 'None found.'],
    ...checks.map((c) => ['Check', c]),
    ['', ''],
    ['TABS', ''], ...tabs.map((t) => [t.name, `${Math.max(0, t.rows.length - 1)} rows`]),
    ['', ''],
    ['SOURCE FILES', 'Last changed'],
    ...(info.sources || []).map((s) => [s.name, s.modifiedTime ? bangkok(new Date(s.modifiedTime)).stamp : ''])];
  return { tabs: [{ name: 'Read me', rows: readMe }, ...tabs], counts, checks, generated, refreshed };
}

function fleetCsv(tabs) {
  const q = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; // opened in Excel, text must not run as a formula
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '\uFEFF' + tabs.find((t) => t.name === 'Fleet').rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
}

// ================== reading from Drive ==================
const REQUIRED = ['Parts_and_Oil_change', 'customer', 'Contract', 'Bike_Tax', 'cash', 'bikes'];
const OPTIONAL = ['bikes_notes', 'customer_notes', 'rates_per_day', 'waiting_list'];

async function readSources(drive, folderId, now) {
  const sources = [];
  async function readOne(file) {
    const res = await drive.files.get({ fileId: file.id, alt: 'media' });
    const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    if (!Array.isArray(data)) throw new Error(`"${file.name}" could not be read properly, so the export was stopped.`);
    sources.push({ name: file.name, modifiedTime: file.modifiedTime });
    return data;
  }
  const rootFiles = await listAppFiles(drive, folderId);
  const sheets = {};
  const jobs = [...REQUIRED, ...OPTIONAL].map(async (name) => {
    const file = rootFiles.find((f) => f.name === name + '.json');
    if (!file) { if (REQUIRED.includes(name)) throw new Error(`"${name}" was not found in Google Drive, so the export was stopped.`); return; }
    sheets[name] = await readOne(file);
    if (REQUIRED.includes(name) && sheets[name].length < 2) throw new Error(`"${name}" came back empty, so the export was stopped.`);
  });
  // This year's months, plus last year's (January still needs December).
  const year = Number(bangkok(now).date.slice(0, 4));
  const months = [];
  jobs.push(...[year - 1, year].map(async (y) => {
    const folder = await findNamedFolder(drive, folderId, String(y));
    if (!folder) return;
    const files = await listAppFiles(drive, folder.id);
    await Promise.all(MONTH_SHEET_NAMES.map(async (name) => {
      const file = files.find((f) => f.name === `${name}_${y}.json`);
      if (!file) return;
      const notesFile = files.find((f) => f.name === `${name}_notes_${y}.json`);
      const [rows, notes] = await Promise.all([readOne(file), notesFile ? readOne(notesFile) : []]);
      if (rows.length) months.push({ year: y, name, rows, notes });
    }));
  }));
  await Promise.all(jobs);
  if (!months.length) throw new Error('No monthly accounts were found, so the export was stopped.');
  const order = (m) => m.year * 12 + MONTH_SHEET_NAMES.indexOf(m.name);
  months.sort((a, b) => order(a) - order(b));
  sources.sort((a, b) => a.name.localeCompare(b.name));
  const times = sources.map((s) => Date.parse(s.modifiedTime)).filter((t) => !isNaN(t));
  return { src: { sheets, months }, sources, refreshed: times.length ? new Date(Math.max(...times)) : null };
}

async function createFullExport(drive, folderId) {
  const now = new Date();
  const { src, sources, refreshed } = await readSources(drive, folderId || await ensureAppFolder(drive), now);
  return buildTabs(src, { now, refreshed, sources });
}

// ================== settings + status (Redis) ==================
async function redisGet(key) {
  const config = getRedisConfig();
  if (!config) return null;
  const raw = await redisCommand(config, ['GET', key]);
  return raw ? JSON.parse(raw) : null;
}
async function redisSet(key, value) {
  const config = getRedisConfig();
  if (!config) throw new Error('The app\'s Redis storage is not connected in Vercel, so the nightly setting cannot be saved.');
  await redisCommand(config, ['SET', key, JSON.stringify(value)]);
}
async function patchStatus(patch) {
  try { await redisSet(STATUS_KEY, Object.assign((await redisGet(STATUS_KEY)) || {}, patch)); }
  catch (err) { console.warn('[fullExport] status not saved (non-blocking):', err.message); }
}

async function getExportStatus() {
  const [settings, status] = await Promise.all([redisGet(SETTINGS_KEY), redisGet(STATUS_KEY)]);
  return { enabled: !!(settings && settings.enabled), available: !!getRedisConfig(), ...(status || {}) };
}
async function enableNightly(session, folderId) {
  if (!session || !session.refresh_token) throw new Error('Please sign out and in again, then turn this on.');
  const credential = encryptSession({ refresh_token: session.refresh_token });
  await redisSet(SETTINGS_KEY, { enabled: true, credential, folderId, enabledAt: new Date().toISOString() });
}
async function disableNightly() {
  const config = getRedisConfig();
  if (config) await redisCommand(config, ['DEL', SETTINGS_KEY]);
}
// Called when the day's automatic backup is made from a live login, so the
// stored login stays current. Never turns the export on by itself. XX means
// "only if it still exists", so this can't undo someone turning it off.
async function refreshNightlyCredential(session, folderId) {
  const settings = await redisGet(SETTINGS_KEY);
  if (!settings || !settings.enabled || settings.folderId !== folderId || !session.refresh_token) return;
  const next = Object.assign({}, settings, { credential: encryptSession({ refresh_token: session.refresh_token }) });
  await redisCommand(getRedisConfig(), ['SET', SETTINGS_KEY, JSON.stringify(next), 'XX']);
}

// ================== saving the Google Sheet ==================
async function saveSheet(drive, buffer, knownId) {
  const media = () => ({ mimeType: XLSX_MIME, body: Readable.from([buffer]) });
  let id = null;
  if (knownId) {
    try {
      const { data } = await drive.files.get({ fileId: knownId, fields: 'id, trashed' });
      if (!data.trashed) id = data.id;
    } catch (err) {
      const code = Number(err.code || (err.response && err.response.status));
      if (code !== 404) throw err; // a hiccup must not create a second Sheet
    }
  }
  const exportFolderId = await ensureNamedFolder(drive, 'root', EXPORT_FOLDER_NAME);
  if (!id) {
    const found = (await listAppFiles(drive, exportFolderId)).find((f) => f.name === EXPORT_SHEET_NAME);
    if (found) id = found.id;
  }
  const res = id
    ? await drive.files.update({ fileId: id, media: media(), fields: 'id, webViewLink' })
    : await drive.files.create({ requestBody: { name: EXPORT_SHEET_NAME, mimeType: SHEET_MIME, parents: [exportFolderId] }, media: media(), fields: 'id, webViewLink' });
  return { fileId: res.data.id, link: res.data.webViewLink || `https://docs.google.com/spreadsheets/d/${res.data.id}/edit` };
}

async function runExportToSheet(drive, folderId, trigger) {
  const token = await acquireLock('aa:fullExport:lock', 300);
  if (!token) throw new Error('An export is already running. Try again in a minute.');
  try {
    const result = await createFullExport(drive, folderId);
    const previous = (await redisGet(STATUS_KEY).catch(() => null)) || {};
    const saved = await saveSheet(drive, buildXlsx(result.tabs), previous.fileId);
    const at = new Date().toISOString();
    const status = { ...saved, lastSuccessAt: at, lastAttemptAt: at, lastTrigger: trigger, lastError: null, counts: result.counts, checks: result.checks.length };
    await patchStatus(status);
    return status;
  } catch (err) {
    await patchStatus({ lastAttemptAt: new Date().toISOString(), lastTrigger: trigger, lastError: err.message });
    throw err;
  } finally {
    await releaseLock('aa:fullExport:lock', token);
  }
}

async function runNightlyExport() {
  const settings = await redisGet(SETTINGS_KEY);
  if (!settings || !settings.enabled) return { skipped: true, reason: 'Nightly export is turned off in Settings.' };
  const credential = decryptSession(settings.credential);
  if (!credential || !credential.refresh_token) {
    const msg = 'The saved Google login can no longer be used. Turn the nightly export off and on again in Settings.';
    await patchStatus({ lastAttemptAt: new Date().toISOString(), lastTrigger: 'nightly', lastError: msg });
    throw new Error(msg);
  }
  return runExportToSheet(driveClientFromSession(credential), settings.folderId, 'nightly');
}

module.exports = {
  XLSX_MIME, buildTabs, fleetCsv, createFullExport, runExportToSheet, runNightlyExport,
  getExportStatus, enableNightly, disableNightly, refreshNightlyCredential, bikeNamesMatch, readSources, saveSheet
};
