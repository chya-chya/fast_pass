#!/usr/bin/env node
// Print one compact JSON line per Run directory with the numbers the
// stage-13 analysis needs. Usage: node k6/tools/summarize-results.mjs <dir>...
// Each <dir> is a k6/results/<run-id>/ style directory (summary.json,
// server-metrics.json, consistency-audit.json, metadata.json).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

async function readJson(directory, name) {
  try {
    return JSON.parse(await readFile(path.join(directory, name), 'utf8'));
  } catch {
    return null;
  }
}

function round(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function latency(values) {
  if (!values) return null;
  return {
    med: round(values.med),
    p95: round(values['p(95)']),
    p99: round(values['p(99)']),
    max: round(values.max),
  };
}

function count(metrics, name) {
  const value = metrics?.[name]?.values?.count;
  return value === undefined ? null : Number(value);
}

function histogram(value) {
  if (!value || typeof value !== 'object') return null;
  const picked = {};
  for (const key of [
    'count',
    'p50UpperBound',
    'p95UpperBound',
    'p99UpperBound',
  ]) {
    if (value[key] !== undefined) picked[key] = round(value[key], 4);
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

function findHistograms(serverMetrics) {
  const candidates = [
    serverMetrics?.app?.summary?.histograms,
    serverMetrics?.app?.histograms,
    serverMetrics?.histograms,
  ];
  const found = candidates.find((item) => item && typeof item === 'object');
  if (!found) return null;
  return Object.fromEntries(
    Object.entries(found).map(([key, value]) => [key, histogram(value)]),
  );
}

async function summarize(directory) {
  const summary = await readJson(directory, 'summary.json');
  const server = await readJson(directory, 'server-metrics.json');
  const audit = await readJson(directory, 'consistency-audit.json');
  const metadata = await readJson(directory, 'metadata.json');
  const metrics = summary?.metrics || {};
  const parameters = metadata?.parameters || {};
  const maxima = server?.app?.summary?.maxima || {};
  return {
    run: path.basename(path.resolve(directory)),
    scenario: summary?.scenario ?? metadata?.scenario ?? null,
    profile: parameters.rpsTestProfile || parameters.capacityProfile || null,
    execution: metadata?.execution ?? null,
    artifactSet: metadata?.artifactSet ?? null,
    gitSha: metadata?.source?.gitSha ?? null,
    k6: metadata?.runtime?.k6 ?? null,
    window: [metadata?.startedAt ?? null, metadata?.finishedAt ?? null],
    verdict: summary?.verdict ?? null,
    thresholdPassed: summary?.thresholdPassed ?? null,
    target: {
      vus: parameters.vus ?? null,
      capacityTargets: parameters.capacityTargets ?? null,
      rpsTargets: parameters.rpsTargets ?? null,
      rpsRate: parameters.rpsRate ?? null,
      loadMaxRate: parameters.loadMaxRate ?? null,
      spikeBaselineRps: parameters.spikeBaselineRps ?? null,
      spikePeakRps: parameters.spikePeakRps ?? null,
      confirmedSustainableRps: parameters.confirmedSustainableRps ?? null,
      soakRps: parameters.soakRps ?? null,
      durationMs:
        parameters.rpsLoadDurationMs ?? parameters.loadDurationMs ?? null,
    },
    outcomes: {
      accepted: count(metrics, 'accepted'),
      expectedConflict: count(metrics, 'expected_conflict'),
      unexpectedError: count(metrics, 'unexpected_error'),
      timeout: count(metrics, 'timeout'),
      httpReqFailedRate: round(metrics.http_req_failed?.values?.rate, 6),
      checksRate: round(metrics.checks?.values?.rate, 6),
      droppedIterations: count(metrics, 'dropped_iterations') ?? 0,
      vusMax: metrics.vus_max?.values?.max ?? null,
    },
    latencyMs: {
      accepted: latency(metrics.accepted_duration_ms?.values),
      expectedConflict: latency(metrics.expected_conflict_duration_ms?.values),
      httpReq: latency(metrics.http_req_duration?.values),
    },
    load: summary?.rpsLoad ?? summary?.longRunLoad ?? server?.load ?? null,
    capacityStages: summary?.capacityStages ?? null,
    rpsStages: summary?.rpsStages ?? null,
    longRunPhases: (summary?.longRunPhases || null)?.map?.((phase) => ({
      ...phase,
      acceptedLatency: latency(phase.acceptedLatency),
    })),
    soakWindows: (summary?.soakWindows || null)?.map?.((window) => ({
      window: window.window,
      startedRequests: window.startedRequests,
      completedResponses: window.completedResponses,
      acceptedLatency: latency(window.acceptedLatency),
      unexpectedErrors: window.unexpectedErrors,
      timeouts: window.timeouts,
    })),
    server: {
      maxima: Object.fromEntries(
        Object.entries(maxima).map(([key, value]) => [key, round(value, 3)]),
      ),
      minCpuCredit: server?.app?.summary?.minima?.cpuCreditBalance ?? null,
      trends: server?.app?.summary?.trends ?? null,
      histograms: findHistograms(server),
      workerStageSeconds:
        server?.app?.summary?.workerStageSeconds ??
        server?.app?.workerStageSeconds ??
        null,
      expirationRuns: server?.app?.summary?.expirationRuns ?? null,
      appInternals: server?.app?.summary?.appInternals ?? null,
      slowTransactions: server?.app?.summary?.slowTransactions
        ? { ...server.app.summary.slowTransactions, slowest: undefined }
        : null,
      queueTimeline: server?.app?.summary?.queueTimeline ?? null,
      databaseSettle: server?.database?.settle ?? null,
      pm2Restarts: server?.pm2?.processRestarts ?? null,
      watchdog: server?.watchdog
        ? {
            status: server.watchdog.status,
            abortReason: server.watchdog.abortReason,
            sampleCount: server.watchdog.sampleCount,
            monitoringFailures: server.watchdog.monitoringFailures,
            databaseProbeMisses: server.watchdog.databaseProbeMisses ?? null,
            databaseActivity: server.watchdog.databaseActivity ?? null,
            databaseStatements: server.watchdog.databaseStatements ?? null,
          }
        : null,
    },
    audit: audit
      ? {
          drainMs: audit.drain?.elapsedMs ?? null,
          queues: audit.queues ?? null,
          maxQueueDepth:
            audit.counters?.max_queue_depth ??
            audit.counters?.maxQueueDepth ??
            null,
          counters: audit.counters ?? null,
          ids: audit.aggregateIds ?? null,
          database: audit.database
            ? {
                reservationCount: audit.database.reservationCount,
                distinctRequestCount: audit.database.distinctRequestCount,
                duplicateRequestCount: audit.database.duplicateRequestCount,
                assignmentMismatchCount: audit.database.assignmentMismatchCount,
              }
            : null,
          requestAudit: audit.requestAudit
            ? {
                expectedCount: audit.requestAudit.expectedCount,
                actualCount: audit.requestAudit.actualCount,
                expectedAccepted: audit.requestAudit.expectedAccepted,
                actualAccepted: audit.requestAudit.actualAccepted,
              }
            : null,
          pass: audit.consistency?.pass ?? null,
          verdict: audit.experimentVerdict ?? null,
        }
      : null,
  };
}

const directories = process.argv.slice(2);
if (directories.length === 0) {
  process.stderr.write('usage: summarize-results.mjs <run-dir>...\n');
  process.exit(2);
}
for (const directory of directories) {
  process.stdout.write(`${JSON.stringify(await summarize(directory))}\n`);
}
