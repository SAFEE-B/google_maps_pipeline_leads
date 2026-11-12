// Live progress of the scrape currently running, for the status dashboard.
// In memory only: it describes what this process is doing right now, and the
// database remains the record of what happened.

let run = null;

function startRun(jobId, batches) {
  run = {
    jobId: jobId || null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    cancelled: false,
    batches: batches.map(({ businessType, queries }) => ({
      businessType,
      queries,
      status: 'pending', // pending | running | done | failed | stopped
      startedAt: null,
      finishedAt: null,
      searchesDone: 0,
      placesFound: 0,
      placesSkipped: 0,
      placesScraped: 0,
      rowsWritten: 0,
      exitCode: null,
    })),
  };
}

function batch(index) {
  return run && run.batches[index];
}

function startBatch(index) {
  const b = batch(index);
  if (!b) return;
  b.status = 'running';
  b.startedAt = new Date().toISOString();
}

function finishBatch(index, { exitCode = null, rowsWritten = 0, failed = false, stopped = false } = {}) {
  const b = batch(index);
  if (!b) return;
  b.status = stopped ? 'stopped' : failed ? 'failed' : 'done';
  b.finishedAt = new Date().toISOString();
  b.exitCode = exitCode;
  b.rowsWritten = rowsWritten;
}

// Counts scraper events from one line of the scraper container's output.
function recordScraperLine(index, line) {
  const b = batch(index);
  if (!b) return;

  const found = line.match(/"(\d+) places found"/);
  if (found) {
    b.searchesDone += 1;
    b.placesFound += Number(found[1]);
    return;
  }

  const skipped = line.match(/"(\d+) places skipped/);
  if (skipped) {
    b.placesSkipped += Number(skipped[1]);
    return;
  }

  // Each finished job logs one line with its duration; place pages have /maps/place/ URLs.
  if (line.includes('"duration"') && line.includes('/maps/place/')) {
    b.placesScraped += 1;
  }
}

function finishRun({ cancelled = false } = {}) {
  if (!run) return;
  run.finishedAt = new Date().toISOString();
  run.cancelled = cancelled;
}

function getRun() {
  return run;
}

module.exports = { startRun, startBatch, finishBatch, recordScraperLine, finishRun, getRun };
