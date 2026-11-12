'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const csv = require('csv-parser');
const { scraperLogger } = require('../../utils/logger');
const { buildScraperQuery, resolveCountry } = require('../../utils/locationUtils');
const scrapeProgress = require('../../services/scrapeProgress');

// Scraper source lives at the repo root (<repo-root>/google-maps-scraper), which is 5
// levels up from this file (.../src/queues/processors). Anchored to __dirname so it
// resolves correctly wherever the repo is cloned — no per-machine editing needed.
// Override with the DOCKER_SCRAPER_DOCKERFILE_DIR env var if the layout ever differs.
const SCRAPER_DOCKERFILE_DIR = process.env.DOCKER_SCRAPER_DOCKERFILE_DIR
  || path.resolve(__dirname, '../../../../../google-maps-scraper');

const PIPELINE_HEADERS = [
  'Type of Business', 'Sub-Category', 'Name of Business', 'Website',
  '# of Reviews', 'Rating', 'Latest Review Date', 'Business Address', 'Phone Number',
];

function groupQueriesByBusinessType(queries) {
  const groups = {};
  for (const q of queries) {
    if (!groups[q.businessType]) groups[q.businessType] = [];
    // "...in H2A" must be searched as "...in H2A Canada", not "...USA"
    const scraperLine = buildScraperQuery(q.query, resolveCountry(q.location, q.country));
    groups[q.businessType].push(scraperLine);
  }
  return groups;
}

function get(row, key) {
  return row[key] || '';
}

// Converts "YYYY-M-D" to "X days/weeks/months/years ago"
function convertToRelativeDate(when) {
  if (!when) return 'No review date';
  const parts = String(when).split('-');
  if (parts.length !== 3) return 'No review date';
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1;
  const day = parseInt(parts[2], 10);
  if (isNaN(year) || isNaN(month) || isNaN(day)) return 'No review date';
  const reviewDate = new Date(year, month, day);
  if (isNaN(reviewDate.getTime())) return 'No review date';
  const diffDays = Math.floor((Date.now() - reviewDate) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 'No review date';
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} months ago`;
  return `${Math.floor(diffDays / 365)} years ago`;
}

// Rebuilds on every run so Go source changes are always picked up; Docker's layer
// cache makes this a few seconds when nothing changed. Falls back to the existing
// image if the build fails (e.g. no network to pull base images).
function imageId(image) {
  return new Promise((resolve) => {
    const proc = spawn('docker', ['images', '-q', image], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('exit', () => resolve(out.trim()));
    proc.on('error', () => resolve(''));
  });
}

const SOURCE_HASH_LABEL = 'scraper.source-hash';

// Fingerprint of the scraper source; result CSVs don't affect the build.
async function scraperSourceHash() {
  const hash = crypto.createHash('sha256');

  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') await walk(full);
      } else if (e.isFile() && !e.name.endsWith('.csv')) {
        hash.update(path.relative(SCRAPER_DOCKERFILE_DIR, full).replace(/\\/g, '/'));
        hash.update('\0');
        hash.update(await fs.readFile(full));
        hash.update('\0');
      }
    }
  }

  await walk(SCRAPER_DOCKERFILE_DIR);
  return hash.digest('hex');
}

function imageLabel(image, label) {
  return new Promise((resolve) => {
    const proc = spawn('docker', ['image', 'inspect', '--format', `{{ index .Config.Labels "${label}" }}`, image], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('exit', () => resolve(out.trim()));
    proc.on('error', () => resolve(''));
  });
}

// Rebuilds only when the scraper source has changed since the image was built.
async function ensureImageExists(image) {
  const existing = await imageId(image);
  const sourceHash = await scraperSourceHash();

  if (existing && (await imageLabel(image, SOURCE_HASH_LABEL)) === sourceHash) {
    scraperLogger.info(`Docker image "${image}" is up to date with scraper source — skipping build`);
    return;
  }

  scraperLogger.info(`Scraper source changed — building Docker image "${image}" from ${SCRAPER_DOCKERFILE_DIR}`);

  try {
    await buildImage(image, sourceHash);
  } catch (err) {
    if (!existing) throw err;
    scraperLogger.warn(`${err.message} — falling back to existing image "${image}", which may be outdated`);
    return;
  }

  // A rebuild after a code change leaves the previous ~2GB image untagged; remove it
  // so repeated rebuilds don't fill the disk. Fails harmlessly if a container uses it.
  const current = await imageId(image);
  if (existing && current && existing !== current) {
    await new Promise((resolve) => {
      const proc = spawn('docker', ['rmi', existing], { stdio: 'ignore' });
      proc.on('exit', (code) => {
        if (code === 0) scraperLogger.info(`Removed previous scraper image ${existing}`);
        resolve();
      });
      proc.on('error', resolve);
    });
  }
}

function buildImage(image, sourceHash) {
  return new Promise((resolve, reject) => {
    const args = ['build', '-t', image, '--label', `${SOURCE_HASH_LABEL}=${sourceHash}`, SCRAPER_DOCKERFILE_DIR];
    const proc = spawn('docker', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => scraperLogger.info(`[docker:build] ${d.toString().trim()}`));
    proc.stderr.on('data', (d) => scraperLogger.info(`[docker:build] ${d.toString().trim()}`));
    proc.on('exit', (code) => {
      if (code === 0) { scraperLogger.info(`Docker image "${image}" built successfully`); resolve(); }
      else reject(new Error(`Failed to build Docker image "${image}" (exit code ${code})`));
    });
    proc.on('error', (err) => reject(new Error(`Failed to start Docker build: ${err.message}`)));
  });
}

// Truncate raw_results.csv to empty (matching reset_raw() in run_scraper.py)
async function resetRaw(rawResultsFile) {
  await fs.writeFile(rawResultsFile, '', 'utf8');
}

// Run docker for one batch — exactly mirrors run_docker() in run_scraper.py
// `rm -f` rather than `kill`: it stops and removes the container in one step and is a
// no-op if the container is already gone. Killing only the `docker run` client (as
// proc.kill does) leaves the container running, which is how containers leaked.
function killContainer(containerName) {
  return new Promise((resolve) => {
    const proc = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
    proc.on('exit', resolve);
    proc.on('error', resolve);
  });
}

// Scraper containers left behind by a previous run of this app (crash, restart, killed
// client). Call once at server startup, before queues start, so nothing live is
// removed. Never run it on import: tests and maintenance scripts load this module
// while the server may be mid-scrape.
function removeOrphanContainers() {
  const ls = spawn('docker', ['ps', '-aq', '--filter', 'name=^scraper-job-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  ls.stdout.on('data', (d) => { out += d; });
  ls.on('error', () => {});
  ls.on('exit', () => {
    const ids = out.split(/\s+/).filter(Boolean);
    if (!ids.length) return;
    scraperLogger.warn(`Removing ${ids.length} orphaned scraper container(s) from a previous run`);
    spawn('docker', ['rm', '-f', ...ids], { stdio: 'ignore' }).on('error', () => {});
  });
}

// ---------- cancelling from the dashboard ----------

const cancelledJobs = new Set();
let runningContainer = null; // { jobId, name } of the batch running right now

class ScrapeCancelledError extends Error {
  constructor() {
    super('Stopped from the dashboard');
    this.cancelled = true;
  }
}

// Stops the scrape of jobId: kills its running container, and no further
// batches start. executeDockerScraper then throws ScrapeCancelledError.
function cancelScrape(jobId) {
  cancelledJobs.add(jobId);
  if (runningContainer && runningContainer.jobId === jobId) killContainer(runningContainer.name);
}

// Splits a stream's chunks into whole lines; a chunk can end mid-line.
function lineSplitter(onLine) {
  let rest = '';
  return (chunk) => {
    const lines = (rest + chunk.toString()).split('\n');
    rest = lines.pop();
    for (const line of lines) onLine(line);
  };
}

async function runDocker(image, scraperQueriesFile, rawResultsFile, depth, zoom, concurrency, inactivity, minReviews, onLine = () => {}, onStart = () => {}) {
  const winToDockerPath = (p) => p.replace(/\\/g, '/');

  // Use a fixed container name so we can kill it by name on cleanup/timeout
  const containerName = `scraper-job-${Date.now()}`;
  onStart(containerName);

  const dockerArgs = [
    'run', '--rm',
    '--name', containerName,
    '-v', `${winToDockerPath(scraperQueriesFile)}:/scraper_queries.txt`,
    '-v', `${winToDockerPath(rawResultsFile)}:/raw_results.csv`,
    image,
    '-input', '/scraper_queries.txt',
    '-results', '/raw_results.csv',
    '-depth', depth,
    '-zoom', zoom,
    '-c', concurrency,
    '-exit-on-inactivity', inactivity,
    // Don't open places the lead filter would reject for too few reviews
    '-min-reviews', String(minReviews || 0),
  ];

  scraperLogger.info(`Running: docker ${dockerArgs.join(' ')}`);

  return new Promise((resolve, reject) => {
    const proc = spawn('docker', dockerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

    const timeoutMinutes = parseInt(process.env.DOCKER_SCRAPER_TIMEOUT_MINUTES, 10) || 120;
    const timeoutMs = timeoutMinutes * 60 * 1000;

    const cleanup = async () => {
      await killContainer(containerName);
      proc.kill('SIGKILL');
    };

    // Gracefully stop container if the Node process exits (Ctrl+C, crash, etc.)
    const shutdownHandler = () => { killContainer(containerName); };
    process.once('SIGINT', shutdownHandler);
    process.once('SIGTERM', shutdownHandler);

    const removeHandlers = () => {
      process.removeListener('SIGINT', shutdownHandler);
      process.removeListener('SIGTERM', shutdownHandler);
    };

    const timeoutId = setTimeout(async () => {
      scraperLogger.warn(`Docker process timed out after ${timeoutMinutes} minutes`);
      removeHandlers();
      await cleanup();
      resolve(-1);
    }, timeoutMs);

    // Set once the scraper reports it is done. We then kill the lingering
    // container ourselves, and `docker run` can exit 137 from that kill: the
    // batch still succeeded, its results are already written.
    let scrapeFinished = false;

    proc.stdout.on('data', lineSplitter(onLine));
    proc.stderr.on('data', lineSplitter(onLine));

    proc.stdout.on('data', (d) => {
      const output = d.toString().trim();
      scraperLogger.info(`[docker] ${output}`);
      if (output.includes('"message":"scrapemate exited"')) {
        scraperLogger.warn('Scrapemate finished! Force-killing zombie container to continue...');
        scrapeFinished = true;
        cleanup();
      }
    });

    proc.stderr.on('data', (d) => {
      const output = d.toString().trim();
      scraperLogger.warn(`[docker] ${output}`);
      if (output.includes('"message":"scrapemate exited"')) {
        scraperLogger.warn('Scrapemate finished! Force-killing zombie container to continue...');
        scrapeFinished = true;
        cleanup();
      }
    });

    proc.on('exit', (code, signal) => {
      clearTimeout(timeoutId);
      removeHandlers();
      killContainer(containerName); // guarantee the container never outlives its run
      scraperLogger.info(`[docker process EVENT] 'exit' event fired with code: ${code}`);
      const finalCode = (code === null || scrapeFinished) ? 0 : code;
      resolve(finalCode);
    });
    proc.on('close', (code) => {
      scraperLogger.info(`[docker process EVENT] 'close' event fired with code: ${code}`);
    });
    proc.on('error', (err) => {
      clearTimeout(timeoutId);
      removeHandlers();
      scraperLogger.error(`[docker process EVENT] 'error' fired: ${err.message}`);
      if (err.code === 'ENOENT') reject(new Error('Docker is not running or not installed. Please start Docker Desktop.'));
      else reject(new Error(`Failed to start Docker: ${err.message}`));
    });
  });
}

// Append rows from raw_results.csv into the open LeadsApart.csv write stream
// Mirrors append_results() in run_scraper.py
function appendResults(businessType, rawResultsFile, writeStream) {
  return new Promise((resolve, reject) => {
    let count = 0;

    fsSync.createReadStream(rawResultsFile, { encoding: 'utf8' })
      .pipe(csv())
      .on('data', (row) => {
        const fields = {
          'Type of Business': businessType,
          'Sub-Category': get(row, 'category'),
          'Name of Business': get(row, 'title'),
          'Website': get(row, 'website'),
          '# of Reviews': get(row, 'review_count'),
          'Rating': get(row, 'review_rating'),
          'Latest Review Date': convertToRelativeDate(get(row, 'latest_review_date')),
          'Business Address': get(row, 'address'),
          'Phone Number': get(row, 'phone'),
        };
        // QUOTE_MINIMAL: only quote if value contains comma, quote, or newline
        const values = PIPELINE_HEADERS.map((h) => {
          const val = String(fields[h]);
          return /[,"\n\r]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
        });
        writeStream.write(values.join(',') + '\n');
        count++;
      })
      .on('end', () => resolve(count))
      .on('error', (err) => {
        scraperLogger.error(`Error reading ${rawResultsFile}: ${err.message}`);
        resolve(0);
      });
  });
}

// Main orchestrator — mirrors the top-level logic of run_scraper.py exactly
// minReviews: the lead filter's minimum review count; places whose search
// result card shows fewer are skipped without opening them.
async function executeDockerScraper(job, optimizedQueries, { minReviews = 0, jobId = null } = {}) {
  const image = process.env.DOCKER_SCRAPER_IMAGE || 'google_maps_scraper:1.13.0';
  const depth = process.env.DOCKER_SCRAPER_DEPTH || '1';
  const zoom = process.env.DOCKER_SCRAPER_ZOOM || '5';
  const concurrency = process.env.DOCKER_SCRAPER_CONCURRENCY || '3';
  const inactivity = process.env.DOCKER_SCRAPER_INACTIVITY || '10m';

  await ensureImageExists(image);

  const outputsDir = process.env.LEADS_APART_FILE
    ? path.dirname(path.join(process.cwd(), process.env.LEADS_APART_FILE))
    : path.join(process.cwd(), './Outputs');

  await fs.mkdir(outputsDir, { recursive: true });

  // Fixed filenames — same as run_scraper.py's SCRAPER_QUERIES and RAW_RESULTS
  const scraperQueriesFile = path.join(outputsDir, 'scraper_queries.txt');
  const rawResultsFile = path.join(outputsDir, 'raw_results.csv');

  const finalOutput = process.env.LEADS_APART_FILE
    ? path.join(process.cwd(), process.env.LEADS_APART_FILE)
    : path.join(process.cwd(), './Outputs/LeadsApart.csv');

  // Group queries by business type — same as batches = OrderedDict() in run_scraper.py
  const groups = groupQueriesByBusinessType(optimizedQueries);
  const businessTypes = Object.keys(groups);

  scraperLogger.info(`${businessTypes.length} business types, ${optimizedQueries.length} total queries`);

  // Open LeadsApart.csv for writing and write header immediately — same as run_scraper.py
  const writeStream = fsSync.createWriteStream(finalOutput, { encoding: 'utf8' });
  writeStream.write(PIPELINE_HEADERS.join(',') + '\n');

  let totalCount = 0;

  scrapeProgress.startRun(jobId, businessTypes.map((t) => ({ businessType: t, queries: groups[t].length })));

  let stopped = false;

  for (let i = 0; i < businessTypes.length; i++) {
    const businessType = businessTypes[i];
    const queries = groups[businessType];

    if (cancelledJobs.has(jobId)) {
      stopped = true;
      break;
    }

    try {
      scraperLogger.info(`[${i + 1}/${businessTypes.length}] Business type: '${businessType}' (${queries.length} queries)`);
      scrapeProgress.startBatch(i);

      // Write keywords file — same as writing SCRAPER_QUERIES in run_scraper.py
      await fs.writeFile(scraperQueriesFile, queries.join('\n') + '\n', 'utf8');

      // Reset raw results — same as reset_raw() in run_scraper.py
      await resetRaw(rawResultsFile);

      const code = await runDocker(image, scraperQueriesFile, rawResultsFile, depth, zoom, concurrency, inactivity, minReviews,
        (line) => scrapeProgress.recordScraperLine(i, line),
        (name) => { runningContainer = { jobId, name }; });
      runningContainer = null;
      scraperLogger.info(`Docker exit code: ${code}`);

      if (cancelledJobs.has(jobId)) {
        scrapeProgress.finishBatch(i, { exitCode: code, stopped: true });
        stopped = true;
        break;
      }

      if (code !== 0) {
        scraperLogger.warn(`WARNING: Docker exited with code ${code}, skipping batch.`);
        scrapeProgress.finishBatch(i, { exitCode: code, failed: true });
        continue;
      }

      // Append results directly to LeadsApart.csv — same as append_results() + fout.flush() in run_scraper.py
      const count = await appendResults(businessType, rawResultsFile, writeStream);
      totalCount += count;
      scrapeProgress.finishBatch(i, { exitCode: code, rowsWritten: count });
      scraperLogger.info(`${count} businesses written for '${businessType}'`);
      scraperLogger.info(`Moving to next batch...`);

    } catch (err) {
      scraperLogger.error(`ERROR in batch '${businessType}': ${err.message}`);
      scrapeProgress.finishBatch(i, { failed: true });
      continue;
    }

    if (job.progress) {
      job.progress(20 + Math.floor(((i + 1) / businessTypes.length) * 50));
    }
  }

  await new Promise((resolve, reject) => {
    writeStream.end((err) => err ? reject(err) : resolve());
  });

  if (stopped) {
    cancelledJobs.delete(jobId);
    scrapeProgress.finishRun({ cancelled: true });
    scraperLogger.warn(`Job ${jobId} stopped from the dashboard`);
    throw new ScrapeCancelledError();
  }

  scrapeProgress.finishRun();

  scraperLogger.info(`Done. Results saved to ${finalOutput} (${totalCount} total rows)`);

  return { stdout: '', stderr: '', exitCode: 0 };
}

module.exports = {
  groupQueriesByBusinessType,
  executeDockerScraper,
  convertToRelativeDate,
  removeOrphanContainers,
  cancelScrape,
};
