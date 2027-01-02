import { test as base, expect, chromium } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { test as standardTest } from './fixture';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import environments from '../config/environments.json';

// RMS Trade Correction regression. Place beside dashboard.spec.ts in tests/.
// Reuses the dedicated application-role Edge profile created by auth.cjs.
const env = (process.env.TEST_ENV || 'qa').trim().toLowerCase();
const role = (process.env.TEST_ROLE || 'application').trim().toLowerCase();
const cfg = environments[env as keyof typeof environments];
if (!cfg?.appUrl) throw new Error(`Unknown TEST_ENV: ${env}`);
if (role !== 'application') throw new Error('Run RMS tests with TEST_ROLE=application.');
const origin = new URL(cfg.appUrl).origin;
// The final URL is an assertion target, not a navigation destination.
const screenUrl = new URL(process.env.RMS_PAGE_PATH || '/rmsTradesCorrection', origin);
// Start from the configured Angular entry URL so CIDP and Angular's
// role/menu initialization run normally. Do not deep-link to RMS or dashboard.
// An explicit RMS_ENTRY_PATH override remains available if approved.
const entryUrl = new URL(process.env.RMS_ENTRY_PATH || cfg.appUrl, origin);
if (entryUrl.origin !== origin || entryUrl.username || entryUrl.password) {
  throw new Error('RMS_ENTRY_PATH must be on the configured application origin.');
}
if (screenUrl.origin !== origin || screenUrl.username || screenUrl.password) {
  throw new Error('RMS_PAGE_PATH must identify a page on the configured application origin.');
}
const authDir = path.resolve('.auth');
const timeout = 60_000;
const apiPath = process.env.RMS_SEARCH_API_PATH?.trim();
if (apiPath && (!apiPath.startsWith('/') || apiPath.includes('?') || apiPath.includes('#'))) {
  throw new Error('RMS_SEARCH_API_PATH must be the backend pathname only, without query parameters.');
}
const requireRecords = process.env.RMS_REQUIRE_RECORDS !== '0';
const requireFilterColumns = process.env.RMS_REQUIRE_FILTER_COLUMNS === '1';
const viewPauseMs = Number(process.env.RMS_PAUSE_MS ?? process.env.DASHBOARD_PAUSE_MS ?? '10000');
if (!Number.isInteger(viewPauseMs) || viewPauseMs < 0 || viewPauseMs > 120_000) {
  throw new Error('RMS_PAUSE_MS must be a whole number between 0 and 120000.');
}
const captureScreenshots = (process.env.RMS_CAPTURE_SCREENSHOT ?? process.env.DASHBOARD_CAPTURE_SCREENSHOT) !== '0';
const fullPageScreenshot = (process.env.RMS_SCREENSHOT_FULL_PAGE ?? process.env.DASHBOARD_SCREENSHOT_FULL_PAGE) !== '0';
const processedCentre = (process.env.RMS_PROCESSED_CENTRE || 'SG').trim();
if (!['SG', 'HK', 'All items'].includes(processedCentre)) {
  throw new Error('RMS_PROCESSED_CENTRE must be SG, HK or All items (if available).');
}
const allItems = process.env.RMS_ALL_ITEMS_LABEL || 'All items';

interface DateValue { ui: string; iso: string; api: string; }
function dateValue(value: string): DateValue {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m && !iso) throw new Error('Expected date format MM/DD/YYYY or YYYY-MM-DD.');
  const year = Number(m ? m[3] : iso![1]);
  const month = Number(m ? m[1] : iso![2]);
  const day = Number(m ? m[2] : iso![3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new Error('Invalid calendar date.');
  }
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return { ui: `${mm}/${dd}/${year}`, iso: `${year}-${mm}-${dd}`, api: `${year}/${mm}/${dd}` };
}
const from = dateValue(process.env.RMS_FROM_DATE || '01/01/2017');
const to = dateValue(process.env.RMS_TO_DATE || '01/31/2018');
if (from.iso > to.iso) throw new Error('The positive search test needs From Date <= To Date.');

// Worker-scoped context reuses the approved sign-in profile for all tests.
// Each test opens and closes its own tab. The project already uses one worker.
const persistentTest = base.extend<{}, { edgeProfile: BrowserContext }>({
  edgeProfile: [async ({}, use) => {
    if (!process.env.LOCALAPPDATA) throw new Error('Run from Windows PowerShell.');
    const profile = path.join(process.env.LOCALAPPDATA, 'AngularRegressionEdge', env, 'application');
    if (!fs.existsSync(profile) || !fs.existsSync(path.join(authDir, `${env}.json`))) {
      throw new Error('Run npm run auth successfully for the application role first.');
    }
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'msedge', headless: false, chromiumSandbox: true,
      ignoreHTTPSErrors: false, timeout: 120_000
    });
    try {
      if (process.env.USE_SESSION_STORAGE === '1') {
        const sessionPath = path.join(authDir, `${env}.session.json`);
        if (!fs.existsSync(sessionPath)) {
          throw new Error('Session state missing. Set USE_SESSION_STORAGE=1 and rerun npm run auth.');
        }
        const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as Record<string, string>;
        await context.addInitScript(({ data, origin }) => {
          if (location.origin !== origin) return;
          for (const [k, v] of Object.entries(data)) {
            // Populate a fresh tab, without overwriting an updated token on a later reload.
            if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, String(v));
          }
        }, { data, origin });
      }
      await use(context);
    } finally {
      await context.close().catch(() => {});
    }
  }, { scope: 'worker', timeout: 180_000 }],
  page: async ({ edgeProfile }, use) => {
    const page = await edgeProfile.newPage();
    try { await use(page); } finally { await page.close().catch(() => {}); }
  }
});

// Optional: use the demo's original storage-state fixture on machines where
// corporate Edge policy permits ordinary isolated browser contexts.
const test = (process.env.RMS_PERSISTENT_EDGE ?? process.env.DASHBOARD_PERSISTENT_EDGE) === '0' ? standardTest : persistentTest;
test.describe.configure({ mode: 'default' });
test.setTimeout(180_000);

async function dateInputs(page: Page): Promise<{start: Locator; end: Locator}> {
  // Angular Material range inputs typically expose these classes/attributes.
  // The screenshot does not reveal DOM attributes; overrides allow adjustment.
  const startOverride = process.env.RMS_START_SELECTOR;
  const endOverride = process.env.RMS_END_SELECTOR;
  if (startOverride || endOverride) {
    if (!startOverride || !endOverride) throw new Error('Set both RMS date input selectors.');
    return { start: page.locator(startOverride), end: page.locator(endOverride) };
  }
  const start = page.locator('input[matstartdate]:visible, input.mat-start-date:visible, input[placeholder="Start date" i]:visible');
  const end = page.locator('input[matenddate]:visible, input.mat-end-date:visible, input[placeholder="End date" i]:visible');
  if (await start.count() === 1 && await end.count() === 1) return { start, end };
  const range = page.locator('mat-date-range-input:visible input:visible:not([type="hidden"])');
  if (await range.count() === 2) return { start: range.nth(0), end: range.nth(1) };
  throw new Error('Date inputs not uniquely identified. Inspect both inputs in Edge and set RMS_START_SELECTOR and RMS_END_SELECTOR.');
}

async function enterDate(input: Locator, value: DateValue) {
  await expect(input, 'Date input should be editable').toBeEditable();
  const type = await input.getAttribute('type');
  await input.fill(type === 'date' ? value.iso : value.ui);
  await input.press('Tab'); // commit Angular form value
}
async function expectDate(input: Locator, value: DateValue) {
  await expect.poll(async () => {
    try { return dateValue(await input.inputValue()).iso; }
    catch { return 'invalid or empty'; }
  }, { message: `Date input should retain ${value.ui}` }).toBe(value.iso);
}

const title = (page: Page) => page.getByText('RMS Trade Correction', { exact: true });
const tradesTitle = (page: Page) => page.getByText(/^DTCC Trades\s*:?$/i).filter({ visible: true });
const pendingTradesTitle = (page: Page) => page.getByText(/^DTCC Approval Pending Trades\s*:?$/i).filter({ visible: true });
const search = (page: Page) => page.getByRole('button', { name: 'Search', exact: true });
const reset = (page: Page) => page.getByRole('button', { name: 'Reset', exact: true });
const exact = (value: string) => new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

function isRmsPage(page: Page): boolean {
  if (page.isClosed()) return false;
  try {
    const actual = new URL(page.url());
    return actual.origin === origin &&
      actual.pathname.replace(/\/$/, '') === screenUrl.pathname.replace(/\/$/, '') &&
      (!screenUrl.hash || actual.hash.split('?')[0] === screenUrl.hash.split('?')[0]);
  } catch { return false; }
}

async function dropdown(page: Page, label: string, override?: string): Promise<Locator> {
  if (override) return page.locator(override);
  // First try the accessible name, then Angular Material form-field markup.
  const accessible = page.getByRole('combobox', { name: exact(label) });
  if (await accessible.count() === 1) return accessible;
  const byLabel = page.getByLabel(label, { exact: true });
  if (await byLabel.count() === 1) return byLabel;
  const field = page.locator('mat-form-field:visible').filter({
    has: page.getByText(label, { exact: true })
  }).locator('mat-select:visible, select:visible, [role="combobox"]:visible');
  if (await field.count() === 1) return field;
  throw new Error(`Could not uniquely locate the ${label} dropdown. Inspect the element and set its RMS selector override.`);
}

async function selectedText(control: Locator): Promise<string> {
  return control.evaluate(el => el instanceof HTMLSelectElement
    ? Array.from(el.selectedOptions).map(o => o.text.trim()).join(', ')
    : (el as HTMLElement).innerText.trim());
}
async function assertSelected(control: Locator, label: string, value: string) {
  await expect.poll(() => selectedText(control), { message: `${label} should be ${value}`, timeout: 10_000 }).toMatch(exact(value));
}
async function selectDropdown(control: Locator, page: Page, label: string, value: string) {
  await expect(control, `${label} dropdown`).toBeVisible();
  if (!(exact(value).test(await selectedText(control)))) {
    const tag = await control.evaluate(el => el.tagName.toLowerCase());
    if (tag === 'select') {
      await control.selectOption({ label: value });
    } else {
      await control.click();
      await page.getByRole('option', { name: exact(value) }).click();
      // A multi-select overlay may remain open after selection.
      if (await control.getAttribute('aria-expanded') === 'true') await page.keyboard.press('Escape');
    }
  }
  await assertSelected(control, label, value);
}

// Result rows and paginator counts are located independently of specific
// table headings. Supports native tables, Angular Material, common grid
// components and ARIA grids. Only data inside the requested section counts.
type SectionName = 'primary' | 'pending';
const rowSelector = process.env.RMS_ROW_SELECTOR ||
  'tr, mat-row, [mat-row], .mat-row, .mat-mdc-row, [role="row"], datatable-body-row, .datatable-body-row, .ag-row, .k-grid-table tbody tr';
const cellSelector = 'td, mat-cell, [mat-cell], .mat-cell, .mat-mdc-cell, [role="cell"], [role="gridcell"], datatable-body-cell, .datatable-body-cell, .ag-cell';
const countSelector = 'mat-paginator, .mat-paginator-range-label, .mat-mdc-paginator-range-label, .p-paginator-current, .ui-paginator-current, .ag-paging-row-summary-panel, .page-count, .k-pager-info, .dataTables_info, .dt-info, .pagination-info, .total-records, .record-count';
const gridSelector = 'table, mat-table, [role="table"], [role="grid"], [role="treegrid"], ngx-datatable, .ngx-datatable, ag-grid-angular, .ag-root, kendo-grid, .k-grid, p-table, .p-datatable, .ui-table';
interface GridState {
  rows: string[][]; headers: string[]; rowCandidates: number; gridMatches: number;
  empty: boolean; total: number | null; countLabel: string; countCandidates: number[];
  signature: string;
}

async function gridState(page: Page, section: SectionName = 'primary'): Promise<GridState> {
  const first = tradesTitle(page);
  const second = pendingTradesTitle(page);
  const missing: GridState = { rows: [], headers: [], rowCandidates: 0, gridMatches: 0,
    empty: false, total: null, countLabel: '', countCandidates: [], signature: '' };
  if (await first.count() !== 1 || await second.count() !== 1) return missing;
  const start = await first.elementHandle({ timeout: 2_000 });
  try {
    const end = await second.elementHandle({ timeout: 2_000 });
    try {
      return await page.evaluate(({ start, end, section, rowSelector, cellSelector, countSelector, gridSelector, gridOverride, emptyOverride, countOverride }) => {
        const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
        const visible = (el: Element) => {
          const style = getComputedStyle(el);
          return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.visibility !== 'collapse';
        };
        const text = (el: Element) => norm((el as HTMLElement).innerText || el.textContent || '');
        // Explicit selectors are CSS selectors, with optional Playwright :visible.
        const query = (selector: string, root: ParentNode = document): Element[] =>
          Array.from(root.querySelectorAll(selector.replace(/:visible\b/g, ''))).filter(visible);
        const follows = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        const overrideRoots = gridOverride && section === 'primary' ? query(gridOverride) : [];
        if (overrideRoots.length > 1) throw new Error('RMS_GRID_SELECTOR must identify one primary result grid.');
        const inSection = (el: Element) => {
          if (el === start || el === end || el.contains(start) || el.contains(end)) return false;
          const afterFirst = follows(start, el);
          const afterSecond = follows(end, el);
          if (section === 'pending') return afterSecond;
          // An explicitly inspected primary grid may have unusual DOM placement.
          if (overrideRoots.some(root => root === el || root.contains(el))) return true;
          if (afterFirst && !afterSecond) return true;
          // Support grids rendered outside their heading's DOM subtree but
          // visually between the two titles. Never use this for pending rows.
          const a = start.getBoundingClientRect(), b = end.getBoundingClientRect(), c = el.getBoundingClientRect();
          return b.top > a.top && c.top >= a.bottom - 2 && c.top < b.top - 2 && c.bottom <= b.top + 2;
        };
        const rowsFound = query(rowSelector).filter(inSection);
        const dataRows = rowsFound.filter(row => {
          if (row.closest('thead, tfoot, .mat-header-row, .mat-mdc-header-row, mat-header-row, .ag-header, .datatable-header, .p-datatable-thead, .ui-table-thead')) return false;
          if (row.querySelector('th, mat-header-cell, [role="columnheader"]')) return false;
          const cellNodes = query(cellSelector, row);
          const cells = cellNodes.filter(el => !cellNodes.some(other => other !== el && el.contains(other)));
          // Remove empty, filter-only, header and no-data placeholder rows.
          if (cells.length < 2) return false;
          const values = cells.map(text);
          if (values.some(value => /^sequence id$/i.test(value)) && values.some(value => /^trade id$/i.test(value))) return false;
          return values.some(value => value && !/^search$/i.test(value)) &&
            !values.every(value => /^(?:sequence id|system id|structure id|trade id|rms version|booking cent(?:re|er)|process status|search)?$/i.test(value));
        }).filter(row => !rowsFound.some(other => other !== row && row.contains(other) && query(cellSelector, other).length >= 2));
        const rows = dataRows.map(row => {
          const cells = query(cellSelector, row);
          return cells.filter(el => !cells.some(other => other !== el && el.contains(other))).map(text);
        });
        // New DOM row objects provide fresh-render evidence even when the
        // same trade values are returned. No business data is stored globally.
        const footprint = window as Window & { __pwRmsRowIdentity?: { map: WeakMap<Element, number>; next: number } };
        const identity = footprint.__pwRmsRowIdentity ??= { map: new WeakMap(), next: 1 };
        const rowIds = dataRows.map(row => {
          if (!identity.map.has(row)) identity.map.set(row, identity.next++);
          return identity.map.get(row);
        });
        const rowGrid = dataRows[0]?.closest(gridSelector);
        // Prefer the header of the detected row grid; some split-header grids
        // put their headers outside the scrollable table, so retain a scoped fallback.
        const headerSelector = 'thead tr:first-child th, mat-header-cell, [mat-header-cell], [role="columnheader"], .datatable-header-cell';
        let headerEls = rowGrid ? query(headerSelector, rowGrid) : [];
        if (!headerEls.length) headerEls = query(headerSelector).filter(inSection);
        const headers = headerEls.filter(el => !headerEls.some(other => other !== el && el.contains(other))).map(text);
        const gridMatches = query(gridSelector).filter(inSection).length;
        const emptyRe = /^(?:No (?:records|data|trades|results)(?: found| available| to display)?[.!]?|0 records)$/i;
        const empty = (emptyOverride && section === 'primary' ? query(emptyOverride) :
          query('td, div, span, p, mat-cell, [role="status"]').filter(el => emptyRe.test(text(el)))).some(inSection);

        // Only explicit UI count formats are interpreted as total records.
        // A rendered row count is NOT a total when the grid is paginated.
        const parseTotal = (value: string): number | null => {
          const n = '([0-9][0-9,]*)';
          const patterns = [
            new RegExp('^(?:showing\\s+)?' + n + '\\s*(?:[-–—]|to)\\s*' + n + '\\s+of\\s+' + n + '(?:\\s+(?:entries|records|trades|items|results))?$', 'i'),
            new RegExp('^(?:total\\s*(?:number\\s+of\\s+)?(?:records|trades|items|results|entries|count)?|(?:record|trade|result)\\s+count)\\s*[:=]?\\s*' + n + '$', 'i'),
            new RegExp('^' + n + '\\s+(?:total(?:\\s+(?:records|trades|items|results))?|records|trades|items|results|entries)$', 'i'),
            new RegExp('^' + n + '\\s+of\\s+' + n + '$', 'i'),
          ];
          for (const p of patterns) {
            const match = p.exec(value);
            if (!match) continue;
            const total = Number(match[match.length - 1].replace(/,/g, ''));
            if (Number.isSafeInteger(total) && total >= 0) return total;
          }
          return null;
        };
        const explicit = countOverride && section === 'primary' ? query(countOverride) : [];
        const known = query(countSelector).filter(inSection);
        const candidates = explicit.length ? explicit.filter(inSection) :
          [...new Set([...known, ...query('span, div, p, label, small, td').filter(inSection)])];
        const parsed = candidates.flatMap(el => {
          // Do not mistake ordinary trade cells for a record-count label.
          if (!explicit.includes(el) && !known.includes(el) && el.closest('tbody, mat-row, [role="row"], .datatable-body-row, .ag-row')) return [];
          const label = text(el);
          if (!label || label.length > 120) return [];
          // Allow an inspected count element containing just the number.
          const total = explicit.includes(el) && /^[0-9][0-9,]*$/.test(label)
            ? Number(label.replace(/,/g, '')) : parseTotal(label);
          return total !== null && Number.isSafeInteger(total) ? [{ total, label, known: known.includes(el) || explicit.includes(el) }] : [];
        });
        const trusted = parsed.filter(item => item.known);
        const usable = trusted.length ? trusted : parsed;
        const countCandidates = [...new Set(usable.map(item => item.total))];
        const total = countCandidates.length === 1 ? countCandidates[0] : null;
        const countLabel = total === null ? '' : usable.find(item => item.total === total)!.label;
        return { rows, headers, rowCandidates: rowsFound.length, gridMatches, empty, total, countLabel, countCandidates,
          signature: JSON.stringify([rows, empty, total, rowIds]) };
      }, { start, end, section, rowSelector, cellSelector, countSelector, gridSelector,
        gridOverride: process.env.RMS_GRID_SELECTOR || '', emptyOverride: process.env.RMS_EMPTY_SELECTOR || '',
        countOverride: process.env.RMS_COUNT_SELECTOR || '' });
    } finally { await end.dispose(); }
  } finally { await start.dispose(); }
}

function publicCounts(state: GridState) {
  return { renderedRows: state.rows.length, totalRecords: state.total, countLabel: state.countLabel || null,
    emptyMessage: state.empty, gridCandidates: state.gridMatches, rowCandidates: state.rowCandidates,
    countCandidates: state.countCandidates };
}

function resultStatus(state: GridState, before: GridState, apiConfirmed: boolean): string {
  // Never pass on an unchanged initial UI unless the configured API succeeded.
  if (!apiConfirmed && state.signature === before.signature) return 'Waiting for new result';
  if (state.empty && (state.rows.length > 0 || (state.total ?? 0) > 0)) return 'Waiting for consistent UI';
  if (state.total === 0 && state.rows.length > 0) return 'Waiting for consistent UI';
  if (state.rows.length > 0) return 'Records';
  // Some grids virtualize or use custom row markup. A positive, explicitly
  // displayed total is also legitimate evidence, but log reduced row coverage.
  if (state.total !== null && state.total > 0 && !state.empty) return 'Count only';
  if (state.empty || state.total === 0) return 'No records';
  return 'Waiting for result rows or count';
}

async function assertGridResult(page: Page, before: GridState, apiConfirmed: boolean, testInfo: import('@playwright/test').TestInfo): Promise<GridState> {
  let latest = before;
  let stableKey = '';
  let stableSince = 0;
  try {
    await expect.poll(async () => {
      latest = await gridState(page);
      const status = resultStatus(latest, before, apiConfirmed);
      // Wait for a consistent result rather than accepting a transient render.
      const key = status + latest.signature;
      if (key !== stableKey) { stableKey = key; stableSince = Date.now(); }
      if (Date.now() - stableSince < 500) return 'Waiting for stable result';
      return status;
    }, {
      timeout,
      intervals: [200, 350, 500, 800, 1000],
      message: requireRecords
        ? 'Search must produce matching DTCC Trades rows or a positive displayed count.'
        : 'Search must produce a fresh result or a confirmed no-record message.'
    }).toMatch(requireRecords ? /^(Records|Count only)$/ : /^(Records|Count only|No records)$/);
  } finally {
    // Report diagnostics even when assertion fails (never print trade cells).
    console.log('DTCC Trades result diagnostics: ' + JSON.stringify(publicCounts(latest)));
    await testInfo.attach('DTCC Trades result diagnostics', { body: JSON.stringify({ before: publicCounts(before), after: publicCounts(latest), uiChanged: latest.signature !== before.signature, configuredApiConfirmed: apiConfirmed, observedStatus: resultStatus(latest, before, apiConfirmed) }, null, 2), contentType: 'application/json' });
  }
  if (!latest.rows.length && (latest.total ?? 0) > 0) {
    const message = 'Positive result count verified, but rendered trade rows were not recognized. Inspect row markup or configure RMS_ROW_SELECTOR for row-level checks.';
    testInfo.annotations.push({ type: 'coverage', description: message });
    console.warn(message);
    if (requireFilterColumns) throw new Error(message);
  }
  return latest;
}

async function verifyRowFilters(state: GridState, centre: string, status: string, testInfo: import('@playwright/test').TestInfo) {
  if (!state.rows.length) return;
  const headers = state.headers;
  const expected: Array<{ label: string; value: string; match: RegExp }> = [];
  if (centre !== allItems && centre !== 'All items') expected.push({ label: 'Booking Centre', value: centre, match: /booking cent(?:re|er)/i });
  if (status !== allItems) expected.push({ label: 'Process Status', value: status, match: /process status/i });
  for (const filter of expected) {
    const index = headers.findIndex(h => filter.match.test(h));
    if (index < 0 || !state.rows.every(row => row.length === headers.length)) {
      const message = filter.label + ' column not recognized or header/cell alignment differs: selected filter verified, but returned row values could not be checked.';
      if (requireFilterColumns) throw new Error(message);
      testInfo.annotations.push({ type: 'coverage', description: message });
      console.warn(message);
      continue;
    }
    for (let i = 0; i < state.rows.length; i++) {
      expect(exact(filter.value).test(state.rows[i][index] || ''), filter.label + ' should match ' + filter.value + ' in rendered result row ' + (i + 1)).toBe(true);
    }
  }
}

// Navigate the actual application menu. No direct goto() to the RMS URL;
// the Angular router must execute the same menu action as a real user.
const menuTimeout = 30_000;
function menuLabelPattern(label: string): RegExp {
  // Tolerate nonbreaking/zero-width spaces, casing, and dropdown icon text.
  // Do not change the strict exact matching used for SG/HK/PROCESSED filters.
  const words = label.split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(words.join('[\\s\\u200B\\u200C\\u200D\\uFEFF]*'), 'i');
}
function menuItems(page: Page, label: string, override?: string): Locator {
  if (override) return page.locator(override).filter({ visible: true });
  const pattern = menuLabelPattern(label);
  return page.getByText(pattern)
    .or(page.getByRole('menuitem', { name: pattern }))
    .or(page.getByRole('button', { name: pattern }))
    .or(page.getByRole('link', { name: pattern }))
    .or(page.getByRole('tab', { name: pattern }))
    .or(page.getByTitle(pattern))
    .filter({ visible: true });
}

async function visibleMenuItem(candidates: Locator, label: string): Promise<Locator> {
  await expect.poll(() => candidates.count(), {
    timeout: menuTimeout, message: `Menu item '${label}' should be visible after role initialization. Check its locator or permissions.`
  }).toBeGreaterThan(0);
  // DTCC GTR also appears as a content tab. The dropdown in the screenshot
  // is the uppermost visible match, so do not accidentally open the content tab.
  const count = await candidates.count();
  let best: { index: number; y: number; x: number } | undefined;
  for (let i = 0; i < count; i++) {
    const box = await candidates.nth(i).boundingBox();
    if (!box) continue;
    if (!best || box.y < best.y || (box.y === best.y && box.x < best.x)) {
      best = { index: i, y: box.y, x: box.x };
    }
  }
  if (!best) throw new Error(`No visible '${label}' menu control. Inspect the navigation markup.`);
  return candidates.nth(best.index);
}

async function revealSubmenu(parent: Locator, child: Locator, childLabel: string) {
  // Support hover-driven cascades and click-driven dropdowns. Do not click
  // if the hover already revealed the submenu (a click could close it).
  await parent.hover({ timeout: menuTimeout });
  try {
    await child.first().waitFor({ state: 'visible', timeout: 2_000 });
  } catch {
    await parent.click({ timeout: menuTimeout });
  }
  await expect.poll(() => child.count(), {
    timeout: menuTimeout, message: `'${childLabel}' should open from its parent menu.`
  }).toBeGreaterThan(0);
}

async function openRmsFromDashboard(page: Page) {
  await test.step('Open authenticated dashboard', async () => {
    await page.goto(entryUrl.href, { waitUntil: 'domcontentloaded', timeout }).catch(error => {
      // A real CIDP client-side redirect may interrupt the initial navigation.
      // Never ignore certificate errors or closed browsers.
      if (page.isClosed() || !String(error.message).includes('net::ERR_ABORTED')) throw error;
    });
    await page.waitForURL(url => url.origin === origin && url.pathname.replace(/\/$/, '') === '/dashboard', { timeout });
    await expect(page.getByText('Dashboard Report-CFTC', { exact: true })).toBeVisible({ timeout });
    console.log('Dashboard loaded.');
  });

  const dtccItems = menuItems(page, 'DTCC GTR', process.env.RMS_DTCC_MENU_SELECTOR);
  const cftcItems = menuItems(page, 'CFTC Reporting', process.env.RMS_CFTC_MENU_SELECTOR);
  const rmsItems = menuItems(page, 'RMS Trade Correction', process.env.RMS_MENU_SELECTOR);

  await test.step('Open DTCC GTR menu', async () => {
    let dtcc: Locator;
    try {
      dtcc = await visibleMenuItem(dtccItems, 'DTCC GTR');
    } catch (error) {
      // Counts only: no business data, tokens, URLs, or raw DOM are logged.
      const textCount = await page.getByText(menuLabelPattern('DTCC GTR')).count().catch(() => 0);
      const visibleCount = await dtccItems.count().catch(() => 0);
      console.warn(`DTCC GTR text matches (including hidden): ${textCount}; visible menu candidates: ${visibleCount}.`);
      console.warn('If the menu is not rendered, verify normal sign-in and the account role; if visible, inspect the menu and set RMS_DTCC_MENU_SELECTOR.');
      throw error;
    }
    await revealSubmenu(dtcc, cftcItems, 'CFTC Reporting');
    console.log('DTCC GTR menu opened.');
  });
  await test.step('Open CFTC Reporting submenu', async () => {
    const cftc = await visibleMenuItem(cftcItems, 'CFTC Reporting');
    await revealSubmenu(cftc, rmsItems, 'RMS Trade Correction');
    console.log('CFTC Reporting submenu opened.');
  });
  await test.step('Click RMS Trade Correction and validate destination', async () => {
    const rms = await visibleMenuItem(rmsItems, 'RMS Trade Correction');
    await rms.click({ timeout: menuTimeout });
    await expect.poll(() => isRmsPage(page), {
      timeout, message: 'Menu click should navigate to /rmsTradesCorrection. Verify RMS_PAGE_PATH or refresh authentication.'
    }).toBe(true);
    // Move away from the cascading menu so it does not obscure the form
    // or duplicate the breadcrumb text when validating the destination.
    await expect(search(page)).toBeVisible({ timeout });
    await search(page).hover({ timeout: menuTimeout });
    await expect(title(page).filter({ visible: true })).toBeVisible({ timeout });
    await expect(tradesTitle(page)).toBeVisible({ timeout });
    await expect(pendingTradesTitle(page)).toBeVisible({ timeout });
    await expect(reset(page)).toBeVisible({ timeout });
    console.log('RMS Trade Correction opened via application menu.');
  });
}

test.beforeEach(async ({ page }) => {
  await openRmsFromDashboard(page);
});

// Capture the RMS result, or the authenticated dashboard if menu navigation
// fails. Never capture an unexpected login or CIDP screen.
function evidencePageKind(page: Page): 'rms' | 'dashboard' | null {
  if (isRmsPage(page)) return 'rms';
  if (page.isClosed()) return null;
  try {
    const url = new URL(page.url());
    if (url.origin === origin && url.pathname.replace(/\/$/, '') === '/dashboard') return 'dashboard';
  } catch { /* unexpected page */ }
  return null;
}
// Evidence is independent from assertion success. Full-page captures cover the
// document; additional viewport shots cover the nested scrollable result areas.
const maxScrollShots = Number(process.env.RMS_MAX_SCROLL_SCREENSHOTS || '12');
if (!Number.isInteger(maxScrollShots) || maxScrollShots < 0 || maxScrollShots > 36) {
  throw new Error('RMS_MAX_SCROLL_SCREENSHOTS must be an integer from 0 to 36.');
}

async function saveRmsShot(page: Page, testInfo: import('@playwright/test').TestInfo,
  label: string, suffix: string, fullPage: boolean) {
  const kind = evidencePageKind(page);
  if (!kind) return;
  const testId = testInfo.title.match(/^TC\d+/)?.[0] || 'RMS';
  const screenshotPath = testInfo.outputPath(testId + '-' + suffix + '.png');
  try {
    const image = await page.screenshot({ type: 'png', fullPage, animations: 'disabled', timeout: 8_000 });
    if (evidencePageKind(page) !== kind) return;
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    fs.writeFileSync(screenshotPath, image);
    await testInfo.attach(label, { path: screenshotPath, contentType: 'image/png' });
    console.log('RMS screenshot saved: ' + screenshotPath);
  } catch {
    testInfo.annotations.push({ type: 'screenshot', description: 'Screenshot failed: ' + label });
    console.warn('Screenshot could not be saved: ' + label);
  }
}

// Scroll each count into view and capture count evidence. Match occurrences
// by section; the two sections can legitimately display the same count.
async function captureSectionCount(page: Page, testInfo: import('@playwright/test').TestInfo,
  section: SectionName, state: GridState) {
  if (!state.countLabel) return;
  const start = await tradesTitle(page).elementHandle({ timeout: 2_000 });
  try {
    const end = await pendingTradesTitle(page).elementHandle({ timeout: 2_000 });
    try {
      const labels = page.getByText(state.countLabel, { exact: true }).filter({ visible: true });
      const index = await labels.evaluateAll((els, { start, end, section }) => els.findIndex(el => {
        const afterFirst = !!(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        const afterSecond = !!(end.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        return section === 'primary' ? afterFirst && !afterSecond : afterSecond;
      }), { start, end, section });
      if (index < 0) return;
      await labels.nth(index).scrollIntoViewIfNeeded({ timeout: 3_000 });
      await saveRmsShot(page, testInfo, section + ' - displayed record count', section + '-count', false);
    } finally { await end.dispose(); }
  } finally { await start.dispose(); }
}

// Detect scrollable ancestors of actual table/grid/row elements, including
// a custom application's scrollable wrapper. Use durable element handles
// so virtualized grids can change DOM children while scrolling.
async function captureScrollAreas(page: Page, testInfo: import('@playwright/test').TestInfo) {
  if (!maxScrollShots) return;
  const start = await tradesTitle(page).elementHandle({ timeout: 2_000 });
  try {
    const end = await pendingTradesTitle(page).elementHandle({ timeout: 2_000 });
    try {
      const array = await page.evaluateHandle(({ start, end, rowSelector, gridSelector }) => {
        const follows = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        const roots = Array.from(document.querySelectorAll(gridSelector + ',' + rowSelector.replace(/:visible\b/g, '')))
          .filter(el => follows(start, el) && !el.closest('thead') && el.getClientRects().length);
        const areas = new Set<HTMLElement>();
        for (const root of roots) {
          let el: HTMLElement | null = root as HTMLElement;
          while (el && el !== document.body && el !== document.documentElement) {
            // Overflow containers around either grid, or the shared app panel.
            const style = getComputedStyle(el);
            const x = /(auto|scroll|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 4;
            const y = /(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4;
            if ((x || y) && el.clientWidth > 40 && el.clientHeight > 30) areas.add(el);
            el = el.parentElement;
          }
        }
        return [...areas].sort((a, b) => {
          // Capture each grid before a shared ancestor.
          if (a.contains(b)) return 1;
          if (b.contains(a)) return -1;
          return a.getBoundingClientRect().top - b.getBoundingClientRect().top;
        });
      }, { start, end, rowSelector, gridSelector });
      const props = await array.getProperties();
      let used = 0;
      try {
        for (const [key, handle] of props) {
          if (used >= maxScrollShots || !/^\d+$/.test(key)) continue;
          const el = handle.asElement();
          if (!el) continue;
          const metrics = await el.evaluate(node => {
            const e = node as HTMLElement;
            return { x: e.scrollLeft, y: e.scrollTop, maxX: e.scrollWidth - e.clientWidth,
              maxY: e.scrollHeight - e.clientHeight, width: e.clientWidth, height: e.clientHeight };
          });
          const points = (max: number, step: number) => {
            if (max <= 4) return [0];
            const result = [0, max];
            for (let i = step; i < max && result.length < 36; i += step) result.push(i);
            return result.sort((a,b) => a-b);
          };
          const xs = points(metrics.maxX, Math.max(1, Math.floor(metrics.width * 0.9)));
          const ys = points(metrics.maxY, Math.max(1, Math.floor(metrics.height * 0.9)));
          // Prioritize both ends of both axes, then fill in intermediate tiles.
          const positions = [[0,0], [metrics.maxX,0], [0,metrics.maxY], [metrics.maxX,metrics.maxY],
            ...ys.flatMap(y => xs.map(x => [x,y]))];
          const seen = new Set<string>();
          // Spread screenshots between detected scroll areas rather than letting
          // the first huge grid consume the full budget.
          const remainingAreas = Math.max(1, [...props.keys()].filter(k => /^\d+$/.test(k) && Number(k) >= Number(key)).length);
          const budget = Math.max(1, Math.floor((maxScrollShots - used) / remainingAreas));
          let taken = 0;
          try {
            for (const [x,y] of positions) {
              if (used >= maxScrollShots || taken >= budget) break;
              const id = x + ',' + y;
              if (seen.has(id)) continue;
              seen.add(id);
              if (!isRmsPage(page)) return;
              await el.scrollIntoViewIfNeeded({ timeout: 3_000 });
              await el.evaluate((node, pos) => { (node as HTMLElement).scrollTo({ left: pos.x, top: pos.y, behavior: 'instant' as ScrollBehavior }); }, { x, y });
              await delay(200); // allow any virtual row rendering after scrolling
              taken++; used++;
              await saveRmsShot(page, testInfo, 'Scrollable results - area ' + (Number(key)+1) + ' view ' + taken,
                'scroll-area-' + (Number(key)+1) + '-view-' + taken, false);
            }
          } finally {
            await el.evaluate((node, pos) => { (node as HTMLElement).scrollTo(pos.x, pos.y); }, metrics).catch(() => {});
          }
        }
        if (used >= maxScrollShots) testInfo.annotations.push({ type: 'coverage', description: 'Scroll screenshot limit reached; additional content may not be pictured. Raise RMS_MAX_SCROLL_SCREENSHOTS if needed.' });
      } finally {
        for (const handle of props.values()) await handle.dispose().catch(() => {});
        await array.dispose();
      }
    } finally { await end.dispose(); }
  } finally { await start.dispose(); }
}

test.afterEach(async ({ page }, testInfo) => {
  // Save the initial screenshot before pausing or moving scroll positions.
  const kind = evidencePageKind(page);
  if (kind) {
    if (captureScreenshots) await test.step('Capture full UI', async () => {
      await saveRmsShot(page, testInfo, kind === 'rms' ? 'Full RMS Trade Correction page' : 'Dashboard navigation evidence',
        kind === 'rms' ? 'rms-trade-correction' : 'dashboard-menu-failure', fullPageScreenshot);
    });
    if (kind === 'rms') {
      await test.step('Capture result counts and scrollable sections', async () => {
        let primary: GridState | undefined, pending: GridState | undefined;
        try {
          primary = await gridState(page, 'primary');
          pending = await gridState(page, 'pending');
          const scenario = scenarios.find(s => testInfo.title.startsWith(s.id + ' -'));
          const summary = {
            test: scenario?.id || testInfo.title, bookingCentre: scenario?.centre, processStatus: scenario?.status,
            fromDate: from.ui, toDate: to.ui, testStatus: testInfo.status,
            dtccTrades: publicCounts(primary), dtccApprovalPendingTrades: publicCounts(pending),
            note: 'Total records are read from an explicit UI count; null means not detected. Rendered rows may be only one page of a paginated grid.'
          };
          for (const [label, state] of [['DTCC Trades', primary], ['DTCC Approval Pending Trades', pending]] as const) {
            const description = 'Total records: ' + (state.total ?? 'not detected') + '; rendered rows: ' + state.rows.length +
              (state.empty ? '; no data message shown' : '');
            testInfo.annotations.push({ type: label, description });
          }
          console.log('RMS result counts: ' + JSON.stringify(summary));
          await testInfo.attach('RMS result counts', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
        } catch {
          console.warn('Could not obtain counts from both sections. Full-page evidence remains available.');
          testInfo.annotations.push({ type: 'coverage', description: 'Result count summary unavailable; inspect screenshot and grid markup.' });
        }
        if (captureScreenshots) {
          const sectionShots = async (section: SectionName, heading: Locator, state?: GridState) => {
            try {
              await heading.scrollIntoViewIfNeeded({ timeout: 3_000 });
              await saveRmsShot(page, testInfo, section === 'primary' ? 'DTCC Trades section' : 'DTCC Approval Pending Trades section',
                section + '-section', false);
              if (state) await captureSectionCount(page, testInfo, section, state);
            } catch { testInfo.annotations.push({ type: 'screenshot', description: 'Section evidence incomplete: ' + section }); }
          };
          await sectionShots('primary', tradesTitle(page), primary);
          await sectionShots('pending', pendingTradesTitle(page), pending);
          try {
            await captureScrollAreas(page, testInfo);
          } catch {
            testInfo.annotations.push({ type: 'screenshot', description: 'Scrollable grid evidence incomplete.' });
          }
          // The bottom viewport often contains the paginator or total count.
          if (isRmsPage(page)) {
            await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)).catch(() => {});
            await saveRmsShot(page, testInfo, 'Bottom of page - counts and pagination', 'page-bottom', false);
            await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
          }
        }
      });
    }
  }
  if (viewPauseMs > 0 && !page.isClosed() && evidencePageKind(page)) {
    await test.step('Visual review pause (' + (viewPauseMs / 1000) + ' seconds)', async () => {
      console.log('Keeping RMS open for ' + (viewPauseMs / 1000) + ' seconds...');
      await delay(viewPauseMs);
    });
  }
});

// Single reusable workflow for all three scenarios. Change only the data.
const scenarios = [
  { id: 'TC006', name: 'Search RMS trades for SG', centre: 'SG', status: allItems },
  { id: 'TC007', name: 'Search RMS trades for HK', centre: 'HK', status: allItems },
  { id: 'TC008', name: 'Search RMS trades with PROCESSED status', centre: processedCentre === 'All items' ? allItems : processedCentre, status: 'PROCESSED' }
];

for (const scenario of scenarios) {
  test(`${scenario.id} - ${scenario.name}`, async ({ page }, testInfo) => {
    const tradeType = await dropdown(page, 'Trade Type', process.env.RMS_TRADE_TYPE_SELECTOR);
    const status = await dropdown(page, 'Process Status', process.env.RMS_PROCESS_STATUS_SELECTOR);
    const centre = await dropdown(page, 'Booking Centre', process.env.RMS_BOOKING_CENTRE_SELECTOR);
    const { start, end } = await dateInputs(page);

    await test.step(`Select All items / ${scenario.status} / ${scenario.centre}`, async () => {
      await selectDropdown(tradeType, page, 'Trade Type', allItems);
      await selectDropdown(status, page, 'Process Status', scenario.status);
      await selectDropdown(centre, page, 'Booking Centre', scenario.centre);
      await enterDate(start, from);
      await enterDate(end, to);
      await expectDate(start, from);
      await expectDate(end, to);
      console.log(`RMS filters selected: ${scenario.centre}, ${scenario.status}, ${from.ui} to ${to.ui}.`);
    });

    let apiConfirmed = false;
    let before: GridState;
    await test.step('Click Search and wait for results', async () => {
      // Non-blocking baseline: no populated table is required at this point.
      before = await gridState(page);
      console.log('Before Search: ' + JSON.stringify(publicCounts(before)));
      await expect(search(page)).toBeEnabled({ timeout });
      if (apiPath) {
        const [response] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname === apiPath && ['xhr', 'fetch'].includes(r.request().resourceType()) && r.request().method() !== 'OPTIONS', { timeout }),
          search(page).click()
        ]);
        expect(response.ok(), `Configured RMS search API should succeed (HTTP ${response.status()})`).toBe(true);
        expect(await response.finished(), 'RMS response body should complete').toBeNull();
        apiConfirmed = true;
        console.log(`Search clicked; RMS API returned HTTP ${response.status()}.`);
        // API path is confirmed by the user; request schema is not known yet.
        testInfo.annotations.push({ type: 'coverage', description: 'API response status checked; request filter parameter names and payload schema are not configured.' });
      } else {
        await search(page).click();
        console.log('Search clicked; waiting for DTCC Trades results.');
        testInfo.annotations.push({ type: 'coverage', description: 'UI-only search check. Set RMS_SEARCH_API_PATH to enable backend HTTP status validation.' });
      }
    });

    await test.step('Validate filters and DTCC Trades results', async () => {
      const result = await assertGridResult(page, before!, apiConfirmed, testInfo);
      await assertSelected(tradeType, 'Trade Type', allItems);
      await assertSelected(status, 'Process Status', scenario.status);
      await assertSelected(centre, 'Booking Centre', scenario.centre);
      await expectDate(start, from);
      await expectDate(end, to);
      await expect(tradesTitle(page)).toBeVisible();
      await verifyRowFilters(result, scenario.centre, scenario.status, testInfo);
    });
  });
}
