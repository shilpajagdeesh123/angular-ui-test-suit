import { test as base, expect, chromium } from '@playwright/test';
import type { BrowserContext, Locator, Page, Request } from '@playwright/test';
import { test as standardTest } from './fixture';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import environments from '../config/environments.json';

// Replace tests/dashboard.spec.ts in the existing Edge demo.
// Default to the SAME dedicated Edge profile used by the updated auth.cjs.
// No separate Chromium download, TLS bypass, or changes to Edge policy.
const env = (process.env.TEST_ENV || 'qa').trim().toLowerCase();
const role = (process.env.TEST_ROLE || 'application').trim().toLowerCase();
const cfg = environments[env as keyof typeof environments];
if (!cfg?.appUrl) throw new Error(`Unknown TEST_ENV: ${env}`);
if (role !== 'application') throw new Error('Run dashboard tests with TEST_ROLE=application.');
const origin = new URL(cfg.appUrl).origin;
const dashboardUrl = new URL('/dashboard', origin).href;
const authDir = path.resolve('.auth');
const timeout = 60_000;
const endpoint = '/rest/DashboardReport/fetchRmsDashboardData';
// A visual-review pause, NOT a wait for API or element readiness.
// Set DASHBOARD_PAUSE_MS=0 for unattended or CI regression runs.
const viewPauseMs = Number(process.env.DASHBOARD_PAUSE_MS ?? '10000');
if (!Number.isInteger(viewPauseMs) || viewPauseMs < 0 || viewPauseMs > 120_000) {
  throw new Error('DASHBOARD_PAUSE_MS must be a whole number between 0 and 120000.');
}
// Screenshots are captured locally for dashboard evidence, not during login.
// Enable only when permitted by the company's handling rules for test data.
const captureScreenshots = process.env.DASHBOARD_CAPTURE_SCREENSHOT !== '0';
const fullPageScreenshot = process.env.DASHBOARD_SCREENSHOT_FULL_PAGE !== '0';
// The latest run shows Refresh sends fromDate="". Assume it clears both
// until the application contract is confirmed. Use dates mode if appropriate.
const refreshMode = (process.env.DASHBOARD_REFRESH_MODE || 'clear').trim().toLowerCase();
if (!['clear', 'dates'].includes(refreshMode)) {
  throw new Error('DASHBOARD_REFRESH_MODE must be clear or dates.');
}

// Use the visible dates in the supplied screenshot as the initial example.
// Override these in PowerShell to validate a different known UAT data range.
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
const from = dateValue(process.env.DASHBOARD_FROM_DATE || '01/01/2017');
const to = dateValue(process.env.DASHBOARD_TO_DATE || '12/31/2017');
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
const test = process.env.DASHBOARD_PERSISTENT_EDGE === '0' ? standardTest : persistentTest;
test.describe.configure({ mode: 'default' });
test.setTimeout(180_000);

const dashboardTitle = (page: Page) => page.getByText('Dashboard Report-CFTC', { exact: true });
const rmsSection = (page: Page) => page.getByText(/^RMS Trades\s*:?$/i);
const searchButton = (page: Page) => page.getByRole('button', { name: 'Search', exact: true });
const refreshButton = (page: Page) => page.getByRole('button', { name: 'Refresh', exact: true });

async function dateInputs(page: Page): Promise<{start: Locator; end: Locator}> {
  // Angular Material range inputs typically expose these classes/attributes.
  // The screenshot does not reveal DOM attributes; overrides allow adjustment.
  const startOverride = process.env.DASHBOARD_START_SELECTOR;
  const endOverride = process.env.DASHBOARD_END_SELECTOR;
  if (startOverride || endOverride) {
    if (!startOverride || !endOverride) throw new Error('Set both dashboard input selectors.');
    return { start: page.locator(startOverride), end: page.locator(endOverride) };
  }
  const start = page.locator('input[matstartdate]:visible, input.mat-start-date:visible, input[placeholder="Start date" i]:visible');
  const end = page.locator('input[matenddate]:visible, input.mat-end-date:visible, input[placeholder="End date" i]:visible');
  if (await start.count() === 1 && await end.count() === 1) return { start, end };
  const range = page.locator('mat-date-range-input:visible input:visible:not([type="hidden"])');
  if (await range.count() === 2) return { start: range.nth(0), end: range.nth(1) };
  throw new Error('Date inputs not uniquely identified. Inspect both inputs in Edge and set DASHBOARD_START_SELECTOR and DASHBOARD_END_SELECTOR.');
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

async function waitForRmsRequest(page: Page, button: Locator): Promise<Request> {
  await expect(button).toBeEnabled({ timeout });
  // Register the network listener BEFORE clicking. Match the endpoint only,
  // so wrong query dates or non-200 responses fail explicitly, not via timeout.
  const [request] = await Promise.all([
    page.waitForRequest(req => new URL(req.url()).pathname === endpoint && req.method() !== 'OPTIONS', { timeout }),
    button.click()
  ]);
  expect(request.method(), 'RMS dashboard request method').toBe('GET');
  return request;
}
async function expectRmsSuccess(request: Request) {
  const response = await request.response();
  expect(response, 'RMS dashboard API should return a response').not.toBeNull();
  expect(response!.status(), 'RMS dashboard API should return HTTP 200').toBe(200);
  expect(await response!.finished(), 'Response body should complete').toBeNull();
}

async function assertDashboard(page: Page) {
  await expect(dashboardTitle(page)).toBeVisible({ timeout });
  await expect(searchButton(page)).toBeVisible();
  await expect(refreshButton(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  // The screenshot confirms the dashboard route is at the application origin.
  // Authentication and the default role redirect were checked by auth.cjs.
  await page.goto(dashboardUrl, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForURL(url => url.origin === origin && url.pathname === '/dashboard', { timeout });
  await assertDashboard(page);
});

// Playwright runs afterEach before tearing down the page fixture. Keep the
// current tab visible and then capture evidence, even if an assertion failed.
function isDashboardPage(page: Page): boolean {
  if (page.isClosed()) return false;
  try {
    const url = new URL(page.url());
    return url.origin === origin && url.pathname === '/dashboard';
  } catch { return false; }
}

test.afterEach(async ({ page }, testInfo) => {
  if (viewPauseMs > 0 && !page.isClosed()) {
    await test.step(`Visual review pause (${viewPauseMs / 1000} seconds)`, async () => {
      console.log(`Keeping dashboard open for ${viewPauseMs / 1000} seconds before closing the tab...`);
      await delay(viewPauseMs);
    });
  }
  if (!captureScreenshots) return;
  if (!isDashboardPage(page)) {
    console.warn('Screenshot skipped: dashboard is no longer open (login pages are not captured).');
    return;
  }
  await test.step('Capture dashboard UI result and attach evidence', async () => {
    const testId = testInfo.title.match(/^TC\d+/)?.[0] || 'Dashboard';
    const screenshotPath = testInfo.outputPath(`${testId}-dashboard-result.png`);
    try {
      // Keep the image in memory until checking that the page did not redirect.
      const image = await page.screenshot({
        type: 'png', fullPage: fullPageScreenshot,
        animations: 'disabled', timeout: 15_000
      });
      if (!isDashboardPage(page)) {
        console.warn('Screenshot skipped: dashboard navigated away during capture.');
        return;
      }
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, image);
      await testInfo.attach(`${testId} - Dashboard UI result`, {
        path: screenshotPath, contentType: 'image/png'
      });
      console.log(`Dashboard screenshot saved: ${screenshotPath}`);
    } catch {
      // Evidence capture is separate from the business assertions; a screenshot
      // problem does not change their pass/fail status.
      console.warn('Dashboard screenshot or report attachment could not be saved.');
      testInfo.annotations.push({ type: 'screenshot', description: 'UI evidence capture or attachment failed.' });
    }
  });
});

test('TC003 - Authenticated dashboard and search controls are available', async ({ page }) => {
  await test.step('Check dashboard route, report title and controls', async () => {
    expect(new URL(page.url()).pathname).toBe('/dashboard');
    await assertDashboard(page);
  });
  await test.step('Check start date and end date inputs', async () => {
    const { start, end } = await dateInputs(page);
    await expect(start).toBeVisible();
    await expect(end).toBeVisible();
    // Default date values are not known; validate input availability instead.
    await expect(start).toBeEditable();
    await expect(end).toBeEditable();
  });
});

test('TC004 - Search by date range sends correct dates and returns HTTP 200', async ({ page }) => {
  const { start, end } = await dateInputs(page);
  await test.step(`Enter date range ${from.ui} - ${to.ui}`, async () => {
    await enterDate(start, from);
    await enterDate(end, to);
    await expectDate(start, from);
    await expectDate(end, to);
  });
  await test.step('Click Search and verify RMS request dates', async () => {
    const request = await waitForRmsRequest(page, searchButton(page));
    const query = new URL(request.url()).searchParams;
    expect(query.get('fromDate'), 'API fromDate must match the selected start date').toBe(from.api);
    expect(query.get('toDate'), 'API toDate must match the selected end date').toBe(to.api);
    await expectRmsSuccess(request);
  });
  await test.step('Confirm date range and RMS Trades section remain visible', async () => {
    await expectDate(start, from);
    await expectDate(end, to);
    await expect(rmsSection(page)).toBeVisible({ timeout });
  });
});

test('TC005 - Refresh reloads RMS dashboard data successfully', async ({ page }) => {
  await test.step('Click Refresh and verify the RMS API request succeeds', async () => {
    const request = await waitForRmsRequest(page, refreshButton(page));
    const query = new URL(request.url()).searchParams;
    if (refreshMode === 'clear') {
      expect(query.get('fromDate'), 'Refresh should clear fromDate').toBe('');
      expect(query.get('toDate'), 'Refresh should clear toDate').toBe('');
    } else {
      expect(query.get('fromDate'), 'Refresh should send a formatted fromDate').toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
      expect(query.get('toDate'), 'Refresh should send a formatted toDate').toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
    }
    await expectRmsSuccess(request);
  });
  await assertDashboard(page);
  await expect(rmsSection(page)).toBeVisible({ timeout });
});
