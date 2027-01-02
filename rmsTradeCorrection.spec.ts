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

// The app has TWO independent result sections. At initial load the primary
// section may contain only "No data to display", with no table/header at all.
// Locate results in DOM order between the two section titles. Never require
// a populated grid before Search and never use the pending section as evidence.
async function primaryMatches(page: Page, candidates: Locator): Promise<Locator[]> {
  const visible = candidates.filter({ visible: true });
  const first = tradesTitle(page);
  const second = pendingTradesTitle(page);
  if (await first.count() !== 1 || await second.count() !== 1) return [];
  const start = await first.elementHandle({ timeout: 2_000 });
  try {
    const end = await second.elementHandle({ timeout: 2_000 });
    try {
      const indices = await visible.evaluateAll((elements, { start, end }) => {
        // DOM order, not screen coordinates: works for offscreen result rows.
        const eligible = elements.map((el, i) => ({ el, i })).filter(({ el }) =>
          !start.contains(el) && !el.contains(end) &&
          Boolean(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(el.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING));
        // If a role=grid wrapper contains a matching table, prefer the inner table.
        return eligible.filter(({ el }) => !eligible.some(other => other.el !== el && el.contains(other.el)))
          .map(({ i }) => i);
      }, { start, end });
      return indices.map(i => visible.nth(i));
    } finally { await end.dispose(); }
  } finally { await start.dispose(); }
}

async function findTradeGrid(page: Page): Promise<{ grid: Locator | null; matches: number }> {
  const candidates = process.env.RMS_GRID_SELECTOR
    ? page.locator(process.env.RMS_GRID_SELECTOR)
    : page.locator('table:visible, mat-table:visible, [role="table"]:visible, [role="grid"]:visible')
        .filter({ hasText: /Sequence Id/i }).filter({ hasText: /Trade Id/i });
  // An absent table before a search is normal; only inspect current matches.
  const matches = await primaryMatches(page, candidates);
  return { grid: matches.length === 1 ? matches[0] : null, matches: matches.length };
}
const noRecordsText = /^(?:No (?:records|data|trades|results)(?: found| available| to display)?[.!]?|0 records)$/i;
const rowSelector = process.env.RMS_ROW_SELECTOR ||
  'tbody tr, mat-row, tr[mat-row], .mat-row, .mat-mdc-row, [role="row"]:has([role="cell"]), [role="row"]:has([role="gridcell"])';

interface GridState { grid: Locator | null; matches: number; rows: string[][]; empty: boolean; signature: string; }
async function gridState(page: Page): Promise<GridState> {
  const { grid, matches } = await findTradeGrid(page);
  const rows = grid ? await grid.locator(rowSelector).evaluateAll(elements => {
    return elements.flatMap(row => {
      if (row.closest('thead') || row.querySelector('th, mat-header-cell, [role="columnheader"]')) return [];
      if (!row.getClientRects().length) return [];
      const cells = Array.from(row.querySelectorAll('td, mat-cell, [role="cell"], [role="gridcell"]'))
        .map(cell => (cell as HTMLElement).innerText.trim());
      // Exclude header/filter-only rows and single-cell no-data messages.
      if (cells.length < 2 || cells.every(cell => !cell || /^search$/i.test(cell))) return [];
      return [cells];
    });
  }) : [];
  const emptyMessages = process.env.RMS_EMPTY_SELECTOR
    ? page.locator(process.env.RMS_EMPTY_SELECTOR)
    : page.getByText(noRecordsText);
  const empty = (await primaryMatches(page, emptyMessages)).length > 0;
  return { grid, matches, rows, empty, signature: JSON.stringify([rows, empty]) };
}

async function assertGridResult(page: Page, before: GridState, apiConfirmed: boolean): Promise<GridState> {
  let latest = before;
  await expect.poll(async () => {
    latest = await gridState(page);
    if (latest.matches > 1) return 'Multiple primary trade grids: set RMS_GRID_SELECTOR';
    if (!apiConfirmed && latest.signature === before.signature) return 'Waiting for a new grid result';
    if (latest.rows.length > 0 && !latest.empty) return 'Records';
    if (latest.empty && latest.rows.length === 0) {
      return requireRecords ? 'No records; waiting for expected matching trades' : 'No records';
    }
    return 'Waiting for data or an explicit empty-result message';
  }, {
    timeout,
    message: requireRecords
      ? 'Search should produce matching rows in DTCC Trades. Check the selected dates, booking centre, status and grid locator. For identical results, configure RMS_SEARCH_API_PATH with the verified backend path.'
      : 'Search should produce fresh grid rows or an explicit no-record result. If the UI stays unchanged, configure RMS_SEARCH_API_PATH with the verified backend path.'
  }).toMatch(requireRecords ? /^Records$/ : /^(Records|No records)$/);
  console.log(`DTCC Trades visible result rows: ${latest.rows.length}${latest.empty ? ' (no records)' : ''}`);
  return latest;
}

async function verifyRowFilters(grid: Locator, state: GridState, centre: string, status: string, testInfo: import('@playwright/test').TestInfo) {
  if (!state.rows.length) return;
  const headers = await grid.locator('thead tr:first-child th, mat-header-row mat-header-cell, [role="columnheader"]').evaluateAll(cells =>
    cells.map(cell => (cell as HTMLElement).innerText.trim()));
  const expected: Array<{ label: string; value: string; match: RegExp }> = [];
  if (centre !== allItems && centre !== 'All items') expected.push({ label: 'Booking Centre', value: centre, match: /booking cent(?:re|er)/i });
  if (status !== allItems) expected.push({ label: 'Process Status', value: status, match: /process status/i });
  for (const filter of expected) {
    const index = headers.findIndex(h => filter.match.test(h));
    if (index < 0) {
      const message = `${filter.label} column not found: selected filter verified, but returned row values could not be checked.`;
      if (requireFilterColumns) throw new Error(message);
      testInfo.annotations.push({ type: 'coverage', description: message });
      console.warn(message);
      continue;
    }
    for (let i = 0; i < state.rows.length; i++) {
      // Assert booleans rather than printing underlying confidential row values.
      expect(exact(filter.value).test(state.rows[i][index] || ''), `${filter.label} should match ${filter.value} in visible result row ${i + 1}`).toBe(true);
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
test.afterEach(async ({ page }, testInfo) => {
  if (viewPauseMs > 0 && !page.isClosed()) {
    await test.step(`Visual review pause (${viewPauseMs / 1000} seconds)`, async () => {
      console.log(`Keeping RMS Trade Correction open for ${viewPauseMs / 1000} seconds...`);
      await delay(viewPauseMs);
    });
  }
  if (!captureScreenshots) return;
  const kind = evidencePageKind(page);
  if (!kind || (kind === 'dashboard' && testInfo.status === 'passed')) return;
  await test.step(kind === 'rms' ? 'Capture RMS Trade Correction UI result' : 'Capture dashboard menu navigation failure', async () => {
    const testId = testInfo.title.match(/^TC\d+/)?.[0] || 'RMS';
    const screenshotPath = testInfo.outputPath(kind === 'rms' ? `${testId}-rms-trade-correction.png` : `${testId}-dashboard-menu-failure.png`);
    try {
      const image = await page.screenshot({ type: 'png', fullPage: fullPageScreenshot, animations: 'disabled', timeout: 15_000 });
      if (evidencePageKind(page) !== kind) return;
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, image);
      await testInfo.attach(kind === 'rms' ? `${testId} - RMS Trade Correction UI result` : `${testId} - Dashboard menu navigation failure`, { path: screenshotPath, contentType: 'image/png' });
      console.log(`RMS screenshot saved: ${screenshotPath}`);
    } catch {
      console.warn('RMS screenshot or report attachment could not be saved.');
      testInfo.annotations.push({ type: 'screenshot', description: 'UI evidence capture or attachment failed.' });
    }
  });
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
      console.log(`Before Search: ${before.rows.length} result rows; primary empty message: ${before.empty}.`);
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
      const result = await assertGridResult(page, before!, apiConfirmed);
      await assertSelected(tradeType, 'Trade Type', allItems);
      await assertSelected(status, 'Process Status', scenario.status);
      await assertSelected(centre, 'Booking Centre', scenario.centre);
      await expectDate(start, from);
      await expectDate(end, to);
      await expect(tradesTitle(page)).toBeVisible();
      if (result.grid) await verifyRowFilters(result.grid, result, scenario.centre, scenario.status, testInfo);
    });
  });
}
