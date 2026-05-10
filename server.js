const express = require('express');
const { chromium } = require('playwright');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));
app.use('/screenshots', express.static(path.join(__dirname, 'screenshots')));

if (!fs.existsSync('./screenshots')) fs.mkdirSync('./screenshots');

// ── Persistent browser session ────────────────────────────────────────────────
let browser = null;
let page = null;
let sessionReady = false;

async function getSession() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: false,          // 👁  visible browser window
      slowMo: 50,
      args: ['--start-maximized'],
    });
  }

  if (!page || page.isClosed()) {
    const context = await browser.newContext({
      viewport: null,           // use the real window size
      ignoreHTTPSErrors: true,
    });
    page = await context.newPage();
    sessionReady = false;
  }

  return page;
}

// ── /open  – open browser at the Jira URL ────────────────────────────────────
app.post('/open', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });

  try {
    const p = await getSession();
    sessionReady = false;

    // Use domcontentloaded – never times out on Jira the way networkidle does
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // Small extra wait so the page visually settles
    await p.waitForTimeout(2000);

    const currentUrl = p.url();
    const needsLogin =
      currentUrl.includes('login') ||
      currentUrl.includes('id.atlassian.com') ||
      !!(await p.$('input[type="email"], input[name="username"], #username').catch(() => null));

    res.json({ success: true, needsLogin, currentUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── /login  – fill credentials and submit ────────────────────────────────────
app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!page || page.isClosed())
    return res.status(400).json({ error: 'Open a URL first' });

  try {
    // Step 1 – email / username field
    const emailSel = 'input[type="email"], input[name="username"], #username, input[name="email"]';
    await page.waitForSelector(emailSel, { timeout: 8000 });
    await page.fill(emailSel, username);

    // Some Atlassian flows require clicking "Continue" before password appears
    const continueBtn = await page.$('#login-submit, button[type="submit"]');
    if (continueBtn) {
      await continueBtn.click();
      await page.waitForTimeout(2000);
    }

    // Step 2 – password field (may appear after clicking Continue)
    const pwdSel = 'input[type="password"], input[name="password"], #password';
    const pwdField = await page.$(pwdSel).catch(() => null);
    if (pwdField) {
      await pwdField.fill(password);
      const loginBtn = await page.$('#login-submit, button[type="submit"]');
      if (loginBtn) {
        await loginBtn.click();
        // Wait for navigation away from login page
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(3000);
      }
    }

    const currentUrl = page.url();
    const stillOnLogin =
      currentUrl.includes('login') || currentUrl.includes('id.atlassian.com');

    sessionReady = !stillOnLogin;
    res.json({ success: true, loggedIn: !stillOnLogin, currentUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── /status  – check what page the browser is on ─────────────────────────────
app.get('/status', async (req, res) => {
  if (!page || page.isClosed())
    return res.json({ open: false });

  try {
    const currentUrl = page.url();
    const title = await page.title().catch(() => '');
    const onLogin =
      currentUrl.includes('login') || currentUrl.includes('id.atlassian.com');
    res.json({ open: true, currentUrl, title, onLogin, sessionReady });
  } catch {
    res.json({ open: false });
  }
});

// ── /mark-ready  – user confirms they're on the dashboard ─────────────────────
app.post('/mark-ready', async (_req, res) => {
  sessionReady = true;
  res.json({ success: true });
});

// ── /scrape  – capture charts from whatever page is currently open ────────────
app.post('/scrape', async (_req, res) => {
  if (!page || page.isClosed())
    return res.status(400).json({ error: 'No browser session. Open a URL first.' });

  try {
    // Scroll through page to trigger lazy-loaded charts
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 400) {
        window.scrollTo(0, y);
        await new Promise(r => setTimeout(r, 350));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(2500);

    const chartSelectors = [
      '[data-testid*="gadget"]',
      '.gadget',
      '.dashboard-item',
      '[class*="gadget"]',
      'canvas',
      'svg:not([aria-hidden="true"])',
      '.ghx-chart',
      '[class*="chart"]',
      '[class*="Chart"]',
      '[class*="widget"]',
      '[class*="Widget"]',
      '.highcharts-container',
      '[class*="highcharts"]',
      '[class*="echarts"]',
      '[data-component-selector*="chart"]',
      '[class*="gadget-container"]',
    ];

    const charts = [];
    const seen = new Set();
    const timestamp = Date.now();

    for (const selector of chartSelectors) {
      const elements = await page.$$(selector);
      for (const el of elements) {
        const box = await el.boundingBox();
        if (!box || box.width < 80 || box.height < 60) continue;

        const key = `${Math.round(box.x)}_${Math.round(box.y)}_${Math.round(box.width)}_${Math.round(box.height)}`;
        if (seen.has(key)) continue;
        seen.add(key);

        try {
          const title = await el.evaluate(node => {
            const t =
              node.querySelector('[class*="title"],[class*="heading"],h1,h2,h3,h4,.gadget-title,[data-testid*="title"]') ||
              node.closest('[class*="gadget"]')?.querySelector('[class*="title"],h1,h2,h3,h4');
            return t ? t.innerText.trim() : '';
          }).catch(() => '');

          const filename = `chart_${timestamp}_${charts.length + 1}.png`;
          await el.screenshot({ path: `./screenshots/${filename}` });

          charts.push({
            index: charts.length + 1,
            filename,
            url: `/screenshots/${filename}`,
            title: title || `Chart ${charts.length + 1}`,
            selector,
            dimensions: { width: Math.round(box.width), height: Math.round(box.height) },
          });
        } catch { /* element gone, skip */ }
      }
    }

    const fullFilename = `full_${timestamp}.png`;
    await page.screenshot({ path: `./screenshots/${fullFilename}`, fullPage: true });

    const pageTitle = await page.title();

    res.json({
      success: true,
      pageTitle,
      pageUrl: page.url(),
      totalCharts: charts.length,
      charts,
      fullScreenshot: `/screenshots/${fullFilename}`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ── /close  – shut the browser ───────────────────────────────────────────────
app.post('/close', async (_req, res) => {
  try {
    if (browser) await browser.close();
    browser = null; page = null; sessionReady = false;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3333;
app.listen(PORT, () => {
  console.log(`✅  Jira Chart Scraper  →  http://localhost:${PORT}`);
});
