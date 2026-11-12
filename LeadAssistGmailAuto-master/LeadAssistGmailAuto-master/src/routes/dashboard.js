// Status dashboard served at "/": what's being scraped, its progress, system
// health, and the sheet row the monitor continues from (which can be changed).
//
// Protected by HTTP Basic auth with DASHBOARD_PASSWORD from config.env (user
// DASHBOARD_USER, default "admin"). Without a password the dashboard is off.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const { getAll, getOne, runQuery } = require('../database/setup');
const scrapeProgress = require('../services/scrapeProgress');
const googleSheetsWorkflowService = require('../services/googleSheetsWorkflowService');
const { getQueueStats, getScraperQueue } = require('../queues/setup');
const { cancelScrape } = require('../queues/processors/dockerScraper');
const logger = require('../utils/logger');

const router = express.Router();
const STATIC_DIR = path.join(__dirname, '..', 'dashboard');

// The router is mounted at the app root, so these guards are attached to each
// dashboard route below rather than with router.use(), which would put every
// API request behind the dashboard password.

// Own security headers: helmet's default CSP upgrades requests to HTTPS, which
// breaks loading the page's script over plain http://<ip>.
const securityHeaders = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
    },
  },
  hsts: false,
});

// The page polls every 10s, so it gets its own budget instead of the API's 100/15min.
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false });

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function requireLogin(req, res, next) {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) {
    return res.status(503).type('text').send('Dashboard disabled: set DASHBOARD_PASSWORD in config.env and restart.');
  }

  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString();
    const sep = decoded.indexOf(':');
    const user = decoded.slice(0, sep);
    const pass = decoded.slice(sep + 1);
    if (sep !== -1 && safeEqual(user, process.env.DASHBOARD_USER || 'admin') && safeEqual(pass, password)) {
      return next();
    }
  }

  res.set('WWW-Authenticate', 'Basic realm="Lead pipeline", charset="UTF-8"');
  return res.status(401).type('text').send('Authentication required');
}

const guard = [securityHeaders, limiter, requireLogin];

router.get('/', guard, (req, res) => res.sendFile(path.join(STATIC_DIR, 'index.html')));
router.get('/dashboard/app.js', guard, (req, res) => res.sendFile(path.join(STATIC_DIR, 'app.js')));

// ---------- system health ----------

function readCpuTimes() {
  try {
    const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const [user, nice, system, idle, iowait, irq, softirq, steal = 0] = f;
    return { busy: user + nice + system + irq + softirq, idle: idle + iowait, steal, total: f.reduce((a, b) => a + b, 0) };
  } catch {
    return null; // not Linux
  }
}

// CPU use and steal over a short sample. Steal is how much CPU the hypervisor
// withheld: on a t3 it rises sharply once CPU credits run out.
function sampleCpu(ms = 400) {
  const a = readCpuTimes();
  if (!a) return Promise.resolve(null);
  return new Promise((resolve) => setTimeout(() => {
    const b = readCpuTimes();
    const total = b.total - a.total || 1;
    resolve({
      busyPct: Math.round(((b.busy - a.busy) / total) * 1000) / 10,
      stealPct: Math.round(((b.steal - a.steal) / total) * 1000) / 10,
    });
  }, ms));
}

function memory() {
  try {
    const info = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n')
      .filter(Boolean).map((l) => { const [k, v] = l.split(':'); return [k, parseInt(v, 10) * 1024]; }));
    return { total: info.MemTotal, available: info.MemAvailable, swapTotal: info.SwapTotal, swapFree: info.SwapFree };
  } catch {
    return { total: os.totalmem(), available: os.freemem(), swapTotal: null, swapFree: null };
  }
}

async function disk() {
  try {
    const s = await fs.promises.statfs(process.cwd());
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

function scraperContainers() {
  return new Promise((resolve) => {
    execFile('docker', ['ps', '--filter', 'name=^scraper-job-', '--format', '{{.Names}}\t{{.RunningFor}}'],
      { timeout: 3000 }, (err, stdout) => {
        if (err) return resolve({ ok: false, containers: [] });
        const containers = stdout.trim().split('\n').filter(Boolean)
          .map((l) => { const [name, runningFor] = l.split('\t'); return { name, runningFor }; });
        resolve({ ok: true, containers });
      });
  });
}

// Our job ids the scraper queue is actually running. The database alone can't
// say: jobs interrupted by a crash or restart stay 'processing' there forever.
async function activeJobIds() {
  try {
    const q = getScraperQueue();
    if (!q || typeof q.getActive !== 'function') return null;
    return (await q.getActive()).map((j) => j.data && j.data.jobId).filter(Boolean);
  } catch {
    return null;
  }
}

async function queues() {
  try {
    const q = getScraperQueue();
    const paused = q && typeof q.isPaused === 'function' ? await q.isPaused() : false;
    return { ok: true, paused, ...(await getQueueStats()) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- status ----------

router.get('/dashboard/api/status', guard, async (req, res) => {
  try {
    const [cpu, diskInfo, docker, queueStats, configs, processing, waiting, recent, activeIds] = await Promise.all([
      sampleCpu(),
      disk(),
      scraperContainers(),
      queues(),
      getAll('SELECT id, config_name, sheet_range, is_active, last_check_row, updated_at FROM sheets_config ORDER BY id'),
      getAll(`SELECT sj.job_id, sj.status, sj.started_at, sj.created_at, sj.queries_generated, sj.business_types,
                     r.row_number, r.name_of_list, r.email, r.country
              FROM scraping_jobs sj LEFT JOIN sheets_job_requests r ON r.scraping_job_id = sj.job_id
              WHERE sj.status = 'processing' ORDER BY sj.started_at DESC LIMIT 200`),
      getAll(`SELECT sj.job_id, sj.created_at, sj.queries_generated, r.row_number, r.name_of_list
              FROM scraping_jobs sj LEFT JOIN sheets_job_requests r ON r.scraping_job_id = sj.job_id
              WHERE sj.status = 'pending' ORDER BY sj.created_at LIMIT 20`),
      getAll(`SELECT r.row_number, r.name_of_list, r.sheet_status, r.created_at, r.completed_at, r.error_message,
                     sj.status AS job_status, sj.leads_found, sj.started_at, sj.completed_at AS job_completed_at
              FROM sheets_job_requests r LEFT JOIN scraping_jobs sj ON sj.job_id = r.scraping_job_id
              ORDER BY r.created_at DESC LIMIT 12`),
      activeJobIds(),
    ]);

    // The list really being worked on: the one the queue has active (or,
    // without a queue to ask, the newest 'processing' row)
    const current = activeIds
      ? processing.find((j) => activeIds.includes(j.job_id)) || null
      : processing[0] || null;

    const run = scrapeProgress.getRun();
    const svc = googleSheetsWorkflowService;

    res.json({
      now: new Date().toISOString(),
      system: {
        hostname: os.hostname(),
        uptimeSec: os.uptime(),
        appUptimeSec: process.uptime(),
        nodeRssBytes: process.memoryUsage().rss,
        load: os.loadavg(),
        cpus: os.cpus().length,
        cpu,
        memory: memory(),
        disk: diskInfo,
      },
      docker,
      queues: queueStats,
      monitor: {
        enabled: svc.isMonitoring,
        paused: svc.paused,
        intervalMinutes: svc.intervalMinutes,
        checking: svc.isChecking,
        lastCheckAt: svc.lastCheckAt,
        lastCheckError: svc.lastCheckError,
        configs,
      },
      current,
      // Live per-batch progress belongs to the job it was recorded for
      progress: run && (!current || !run.jobId || run.jobId === current.job_id) ? run : null,
      waiting,
      recent,
    });
  } catch (err) {
    logger.error(`Dashboard status failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ---------- actions ----------

// Sets the next sheet row the monitor will pick up. Rows before it are left
// alone; it and every row after it are treated as new requests.
router.post('/dashboard/api/next-row', guard, express.json(), async (req, res) => {
  const nextRow = Number(req.body && req.body.nextRow);
  if (!Number.isInteger(nextRow) || nextRow < 2) {
    return res.status(400).json({ error: 'nextRow must be a whole number of 2 or more (row 1 is the header).' });
  }
  if (googleSheetsWorkflowService.isChecking) {
    return res.status(409).json({ error: 'A sheet check is running right now. Try again in a few seconds.' });
  }

  const configId = req.body.configId ? Number(req.body.configId) : null;
  const result = configId
    ? await runQuery('UPDATE sheets_config SET last_check_row = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND is_active = 1', [nextRow - 1, configId])
    : await runQuery('UPDATE sheets_config SET last_check_row = ?, updated_at = CURRENT_TIMESTAMP WHERE is_active = 1', [nextRow - 1]);

  if (!result.changes) return res.status(404).json({ error: 'No active sheet configuration to update.' });

  logger.info(`Dashboard: next sheet row set to ${nextRow} (last_check_row=${nextRow - 1}) from ${req.ip}`);
  res.json({ ok: true, nextRow });
});

router.post('/dashboard/api/check-now', guard, async (req, res) => {
  if (!googleSheetsWorkflowService.isMonitoring) {
    return res.status(409).json({ error: 'Sheet monitoring is turned off (ENABLE_SHEETS_MONITORING).' });
  }
  if (googleSheetsWorkflowService.isChecking) {
    return res.status(409).json({ error: 'A sheet check is already running.' });
  }

  logger.info(`Dashboard: sheet check requested from ${req.ip}`);
  googleSheetsWorkflowService.checkForNewRequests()
    .catch((err) => logger.error(`Dashboard-triggered sheet check failed: ${err.message}`));
  res.status(202).json({ ok: true });
});

// Pauses or resumes taking on work: the sheet monitor stops picking up rows,
// and the scraper queue doesn't start lists already waiting in it. A list that
// is already scraping carries on.
async function setPaused(paused) {
  googleSheetsWorkflowService.setPaused(paused);
  const q = getScraperQueue();
  if (q && typeof q.pause === 'function') {
    if (paused) await q.pause();
    else await q.resume();
  }
}

router.post('/dashboard/api/pause', guard, express.json(), async (req, res) => {
  const paused = Boolean(req.body && req.body.paused);
  try {
    await setPaused(paused);
    logger.info(`Dashboard: ${paused ? 'paused' : 'resumed'} from ${req.ip}`);
    res.json({ ok: true, paused });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stops the list being scraped. "skip" moves on to the next list as usual;
// "stop" also pauses, so nothing new starts until Resume.
router.post('/dashboard/api/current/stop', guard, express.json(), async (req, res) => {
  const { jobId, then } = req.body || {};
  if (!['skip', 'stop'].includes(then)) return res.status(400).json({ error: 'then must be "skip" or "stop".' });

  const current = await getOne("SELECT job_id FROM scraping_jobs WHERE status = 'processing' AND job_id = ?", [jobId]);
  if (!current) return res.status(409).json({ error: 'That list is no longer being scraped. Refresh the page.' });

  const run = scrapeProgress.getRun();
  if (run && run.jobId === jobId && run.finishedAt) {
    return res.status(409).json({ error: 'Scraping has finished; the file is being prepared and sent, so it can no longer be stopped.' });
  }

  try {
    if (then === 'stop') await setPaused(true); // before cancelling, so the next list doesn't start
    cancelScrape(jobId);
    logger.info(`Dashboard: list ${jobId} stopped (${then}) from ${req.ip}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
