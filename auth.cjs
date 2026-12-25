'use strict';

// Angular regression setup: Node.js 22 + installed Microsoft Edge.
// Run only with company-approved test accounts and browser automation.
// This does not change Edge policies, skip MFA, or ignore TLS errors.
const { chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { setTimeout: delay } = require('node:timers/promises');

const env = (process.env.TEST_ENV || 'qa').trim().toLowerCase();
const role = (process.env.TEST_ROLE || 'application').trim().toLowerCase();
const captureSession = process.env.USE_SESSION_STORAGE === '1';
const authDir = path.join(__dirname, '.auth');
const landingRoutes = { application: '/dashboard', admin: '/userDetails' };
const knownRoutes = [...Object.values(landingRoutes), '/logout'];

function normalizePath(value) {
  return value.replace(/\/+$/, '') || '/';
}

// Angular Router may use normal paths or hash-based routes. Check the exact
// route on the configured application origin, never a substring of a URL.
// Ignore query parameters and token-bearing callback fragments.
function getLandingRoute(rawUrl, entryUrl) {
  let current;
  try { current = new URL(rawUrl); } catch { return null; }
  if (current.origin !== entryUrl.origin) return null;
  const base = normalizePath(entryUrl.pathname);
  const currentPath = normalizePath(current.pathname);
  if (current.hash.startsWith('#/') && (currentPath === base || currentPath === '/')) {
    const hashPath = normalizePath(current.hash.slice(1).split(/[?#]/, 1)[0]);
    return knownRoutes.includes(hashPath) ? hashPath : null;
  }
  return knownRoutes.find(route => currentPath === route ||
    currentPath === `${base === '/' ? '' : base}${route}`) || null;
}

async function main() {
  if (!/^[a-z0-9_-]+$/.test(env)) {
    throw new Error('Invalid TEST_ENV.');
  }
  if (!['application', 'admin'].includes(role)) {
    throw new Error('TEST_ROLE must be application or admin.');
  }

  const environments = require('./config/environments.json');
  const cfg = environments[env];
  if (!cfg?.appUrl) {
    throw new Error(`Set appUrl for ${env} in config/environments.json.`);
  }
  const entryUrl = new URL(cfg.appUrl);
  if (entryUrl.protocol !== 'https:' || entryUrl.username || entryUrl.password) {
    throw new Error('Use the approved HTTPS Angular entry URL, without credentials.');
  }
  const expectedRoute = landingRoutes[role];

  // Dedicated persistent test profile, NOT the everyday Edge User Data folder.
  // LOCALAPPDATA is outside the project so browser credentials are not in Git.
  if (!process.env.LOCALAPPDATA) {
    throw new Error('LOCALAPPDATA is missing. Run this from Windows PowerShell.');
  }
  const profileDir = path.join(process.env.LOCALAPPDATA,
    'AngularRegressionEdge', env, role);
  fs.mkdirSync(profileDir, { recursive: true });

  let context;
  let rl;
  let closed = false;
  let closingNormally = false;
  let stage = 'launching Edge';
  const abortInput = new AbortController();

  function assertOpen() {
    if (closed) throw new Error('Edge closed before authentication completed.');
  }

  async function confirm(message) {
    assertOpen();
    await rl.question(message, { signal: abortInput.signal });
    assertOpen();
  }

  try {
    console.log(`Environment: ${env} | Expected role: ${role}`);
    console.log('Opening installed Microsoft Edge with a dedicated test profile.');
    console.log('If Edge requires profile sign-in, use your approved company account.');
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'msedge',
      headless: false,
      chromiumSandbox: true,
      ignoreHTTPSErrors: false,
      timeout: 120000
    });

    context.on('close', () => {
      closed = true;
      abortInput.abort();
      if (!closingNormally) console.error('Edge context closed unexpectedly.');
    });
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    stage = 'Edge profile sign-in';
    await confirm('1. Finish Edge PROFILE sign-in if prompted. Keep Edge open, then press Enter: ');

    stage = 'opening Angular URL';
    // Ignore restored tabs belonging to an earlier run.
    const existingTabs = new Set(context.pages());
    const page = await context.newPage();
    await page.bringToFront();
    await page.goto(entryUrl.href, { waitUntil: 'domcontentloaded', timeout: 60000 })
      .catch(error => {
        // A client-side SSO redirect can interrupt the original navigation.
        // Only tolerate that specific interruption while the browser is open.
        if (closed || page.isClosed() || !String(error.message).includes('net::ERR_ABORTED')) {
          throw error;
        }
      });
    stage = 'CIDP authentication';
    console.log('Angular opened. Follow the automatic CIDP redirect.');
    await confirm('2. Complete CIDP login/MFA and wait for the role-based home page. Keep Edge open, then press Enter: ');

    stage = 'validating role-based home page';
    console.log(`Waiting for the expected Angular route: ${expectedRoute}`);
    const deadline = Date.now() + 120000;
    let app;
    let detectedRoute;
    let roleMismatch;
    while (Date.now() < deadline) {
      assertOpen();
      // The SSO flow may return to a new tab in the same context.
      for (const tab of context.pages()) {
        if (tab.isClosed() || existingTabs.has(tab)) continue;
        const route = getLandingRoute(tab.url(), entryUrl);
        if (route === '/logout') {
          throw new Error('Angular redirected to /logout. Check that the account has an assigned application role.');
        }
        if (route && route !== expectedRoute) roleMismatch = route;
        if (route !== expectedRoute) continue;
        // Your app sets userValid=false when there are no assigned roles.
        // A missing key is not proof of failure or success.
        const userValid = await tab.evaluate(() => sessionStorage.getItem('userValid'))
          .catch(() => undefined);
        if (userValid === undefined) continue;
        if (userValid === 'false') {
          throw new Error('Angular reports userValid=false. No authentication state saved.');
        }
        if (getLandingRoute(tab.url(), entryUrl) !== expectedRoute) continue;
        app = tab;
        detectedRoute = route;
        break;
      }
      if (app) break;
      await delay(500);
    }
    if (!app) {
      if (roleMismatch) throw new Error(`Expected ${expectedRoute}, but found ${roleMismatch}. Check TEST_ROLE and the signed-in account.`);
      throw new Error(`Expected route ${expectedRoute} not found on the configured application origin.`);
    }
    assertOpen();
    console.log(`Role-based Angular route validated: ${detectedRoute}`);

    stage = 'saving authentication state';
    // Keep the existing demo's storageState filenames so its config still works.
    // Saving a different role for the same environment replaces that state.
    let session;
    if (captureSession) {
      session = await app.evaluate(() => Object.fromEntries(
        Object.keys(sessionStorage).map(key => [key, sessionStorage.getItem(key)])
      ));
    }
    const state = await context.storageState({ indexedDB: true });
    assertOpen();
    if (app.isClosed() || getLandingRoute(app.url(), entryUrl) !== expectedRoute) {
      throw new Error('The application left the expected home route before authentication could be saved.');
    }
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    if (captureSession) {
      fs.writeFileSync(path.join(authDir, `${env}.session.json`),
        JSON.stringify(session), { mode: 0o600 });
    }
    fs.writeFileSync(path.join(authDir, `${env}.json`),
      JSON.stringify(state, null, 2), { mode: 0o600 });
    console.log(`Authentication saved successfully: .auth/${env}.json`);
    if (captureSession) console.log(`Session storage saved: .auth/${env}.session.json`);
    console.log('Keep the test profile and .auth files private. Do not commit or share them.');
  } catch (error) {
    console.error(`Authentication failed during: ${stage}`);
    if (closed) {
      console.error('Edge disconnected. Check the managed profile sign-in and contact IT if it still closes.');
    } else {
      // Do not print raw navigation errors containing CIDP callback URLs or tokens.
      if (stage === 'validating role-based home page') {
        if (typeof error.message === 'string' && /^(Angular |Expected )/.test(error.message)) console.error(error.message);
        console.error('Verify TEST_ROLE, the signed-in account, and the configured application origin.');
      } else if (String(error.message).includes('ERR_CERT_AUTHORITY_INVALID')) {
        console.error('Certificate trust failed. Obtain the approved certificate-chain fix from IT.');
      } else {
        console.error(`${error.name || 'Error'}: verify Edge profile, application configuration and sign-in.`);
      }
    }
    console.error('Do not run authenticated tests using any old state file after a failed setup.');
    process.exitCode = 1;
  } finally {
    closingNormally = true;
    rl?.close();
    if (context && !closed) {
      await context.close().catch(() => {});
    }
  }
}

main().catch(error => {
  console.error('Authentication setup failed. Check the project configuration and prerequisites.');
  // Initial configuration errors are handled before any login/navigation.
  if (!/https?:\/\//i.test(String(error.message))) console.error(error.message);
  process.exitCode = 1;
});
