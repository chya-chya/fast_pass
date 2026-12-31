#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, toPublicConfig } from '../lib/config.js';

const toolDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(toolDirectory, '..', '..');
const resultsRoot = path.join(repositoryRoot, 'k6', 'results');
const EXECUTION_STATES = new Set(['COMPLETED', 'FAILED', 'ABORTED']);
const FAILURE_CODES = new Set([
  'NONE',
  'PREFLIGHT_REJECTED',
  'K6_FAILED',
  'INTERRUPTED',
  'ARTIFACT_VALIDATION_FAILED',
  'ARTIFACT_UPLOAD_FAILED',
  'AUDIT_FAILED',
  'RUNNER_FAILED',
  'WATCHDOG_ABORTED',
  'WATCHDOG_FAILED',
  'K6_THRESHOLD_ABORTED',
]);
const SUMMARY_METRICS = new Set([
  'checks',
  'http_req_duration',
  'http_req_failed',
  'iterations',
  'vus_max',
  'accepted',
  'expected_conflict',
  'unexpected_error',
  'timeout',
  'unexpected_error_rate',
  'request_start_offset_ms',
  'rebooking_first_accepted',
  'rebooking_second_accepted',
  'reservation_requests',
  'accepted_duration_ms',
  'expected_conflict_duration_ms',
  'unexpected_error_duration_ms',
  'timeout_duration_ms',
  'capacity_stage_1_requests',
  'capacity_stage_2_requests',
  'capacity_stage_3_requests',
  'capacity_stage_4_requests',
  'dropped_iterations',
  'reservation_requests_started',
  'reservation_responses_completed',
  'rps_stage_1_requests_started',
  'rps_stage_2_requests_started',
  'rps_stage_3_requests_started',
  'rps_stage_4_requests_started',
  'rps_stage_1_responses_completed',
  'rps_stage_2_responses_completed',
  'rps_stage_3_responses_completed',
  'rps_stage_4_responses_completed',
  'load_requests_started',
  'load_responses_completed',
  'spike_baseline_requests_started',
  'spike_baseline_responses_completed',
  'spike_baseline_accepted_duration_ms',
  'spike_baseline_unexpected_error',
  'spike_baseline_timeout',
  'spike_peak_requests_started',
  'spike_peak_responses_completed',
  'spike_peak_accepted_duration_ms',
  'spike_peak_unexpected_error',
  'spike_peak_timeout',
  'spike_recovery_requests_started',
  'spike_recovery_responses_completed',
  'spike_recovery_accepted_duration_ms',
  'spike_recovery_unexpected_error',
  'spike_recovery_timeout',
  'soak_requests_started',
  'soak_responses_completed',
  'soak_accepted_duration_ms',
  'soak_unexpected_error',
  'soak_timeout',
  ...Array.from({ length: 6 }, (_, index) => [
    `soak_window_${index + 1}_requests_started`,
    `soak_window_${index + 1}_responses_completed`,
    `soak_window_${index + 1}_accepted_duration_ms`,
    `soak_window_${index + 1}_unexpected_error`,
    `soak_window_${index + 1}_timeout`,
  ]).flat(),
]);
const SENSITIVE_KEY =
  /(authorization|password|secret|access.?token|refresh.?token|database.?url|redis.?url|preflight.?token)/i;
const SENSITIVE_TEXT =
  /(bearer\s+[A-Za-z0-9._~+\/-]+=*|postgres(?:ql)?:\/\/[^\s"']+|redis(?:s)?:\/\/[^\s"']+)/i;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function atomicWrite(filePath, contents) {
  const tempPath = `${filePath}.write-${process.pid}`;
  await writeFile(tempPath, contents, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  await rename(tempPath, filePath);
}

function commandOutput(command, args) {
  const result = spawnSync(command, args, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : 'unavailable';
}

function assertNoSecrets(value, pathName = 'artifact') {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoSecrets(item, `${pathName}[${index}]`),
    );
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key))
        throw new Error(`${pathName} contains a forbidden field`);
      assertNoSecrets(child, `${pathName}.${key}`);
    }
    return;
  }
  if (typeof value === 'string' && SENSITIVE_TEXT.test(value)) {
    throw new Error(`${pathName} contains sensitive text`);
  }
}

async function getPaths(config) {
  const resultDirectory = path.join(resultsRoot, config.runId);
  const root = await lstat(resultsRoot);
  const result = await lstat(resultDirectory);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    !result.isDirectory() ||
    result.isSymbolicLink() ||
    path.dirname(resultDirectory) !== resultsRoot
  ) {
    throw new Error('artifact path is unsafe');
  }
  return {
    resultDirectory,
    metadata: path.join(resultDirectory, 'metadata.json'),
    summaryTemp: path.join(resultDirectory, '.summary.json.tmp'),
    summary: path.join(resultDirectory, 'summary.json'),
    fixtureTemp: path.join(resultDirectory, '.fixture-manifest.json.tmp'),
    fixture: path.join(resultDirectory, 'fixture-manifest.json'),
    auditTemp: path.join(resultDirectory, '.consistency-audit.json.tmp'),
    audit: path.join(resultDirectory, 'consistency-audit.json'),
    metricsTemp: path.join(resultDirectory, '.server-metrics.json.tmp'),
    metrics: path.join(resultDirectory, 'server-metrics.json'),
    metricsBaselineTemp: path.join(
      resultDirectory,
      '.app-metrics-baseline.json.tmp',
    ),
    watchdogTemp: path.join(resultDirectory, '.watchdog.json.tmp'),
    settleTemp: path.join(resultDirectory, '.db-settle.json.tmp'),
    reportTemp: path.join(resultDirectory, '.report.md.tmp'),
    report: path.join(resultDirectory, 'report.md'),
    checksums: path.join(resultDirectory, 'checksums.sha256'),
  };
}

function validateSummary(summary, config) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    throw new Error('summary must be an object');
  }
  if (
    summary.schemaVersion !== 1 ||
    summary.runId !== config.runId ||
    summary.scenario !== config.scenario ||
    typeof summary.generatedAt !== 'string' ||
    !Number.isFinite(Date.parse(summary.generatedAt)) ||
    typeof summary.thresholdPassed !== 'boolean' ||
    !Array.isArray(summary.thresholdFailures) ||
    !summary.metrics ||
    typeof summary.metrics !== 'object' ||
    Array.isArray(summary.metrics)
  ) {
    throw new Error('summary schema is invalid');
  }
  if (
    summary.thresholdFailures.some(
      (failure) =>
        !failure ||
        typeof failure !== 'object' ||
        typeof failure.metric !== 'string' ||
        typeof failure.threshold !== 'string',
    ) ||
    Object.keys(summary.metrics).some((name) => !SUMMARY_METRICS.has(name))
  ) {
    throw new Error('summary schema is invalid');
  }
  assertNoSecrets(summary, 'summary');
}

function validateFixture(fixture, config) {
  if (fixture?.schemaVersion === 2) {
    if (
      fixture.runId !== config.runId ||
      fixture.testEnvId !== config.testEnvId ||
      fixture.userRange?.kind !== 'deterministic-v1' ||
      fixture.seatRange?.kind !== 'deterministic-v1' ||
      !Number.isInteger(fixture.userRange.count) ||
      !Number.isInteger(fixture.seatRange.count) ||
      !fixture.counts ||
      typeof fixture.counts !== 'object'
    ) {
      throw new Error('fixture range manifest schema is invalid');
    }
    assertNoSecrets(fixture, 'fixture manifest');
    return;
  }
  if (
    !fixture ||
    fixture.schemaVersion !== 1 ||
    fixture.runId !== config.runId ||
    fixture.testEnvId !== config.testEnvId ||
    !Array.isArray(fixture.userIds) ||
    !Array.isArray(fixture.eventIds) ||
    !Array.isArray(fixture.performanceIds) ||
    !Array.isArray(fixture.seatIds) ||
    !Array.isArray(fixture.requestIds) ||
    !Array.isArray(fixture.reservationIds) ||
    !fixture.counts ||
    typeof fixture.counts !== 'object'
  ) {
    throw new Error('fixture manifest schema is invalid');
  }
  assertNoSecrets(fixture, 'fixture manifest');
}

function validateAudit(audit, config) {
  if (audit?.schemaVersion === 2) {
    if (
      audit.runId !== config.runId ||
      audit.testEnvId !== config.testEnvId ||
      !audit.drain ||
      !audit.queues ||
      !audit.counters ||
      !audit.database ||
      !audit.aggregateIds ||
      !audit.consistency ||
      typeof audit.consistency.pass !== 'boolean' ||
      !Array.isArray(audit.consistency.reasons) ||
      !audit.requestAudit ||
      typeof audit.requestAudit.expectedCount !== 'number' ||
      typeof audit.requestAudit.actualCount !== 'number' ||
      !audit.experimentVerdict ||
      !Array.isArray(audit.experimentVerdict.reasons)
    ) {
      throw new Error('range consistency audit schema is invalid');
    }
    assertNoSecrets(audit, 'consistency audit');
    return;
  }
  if (
    !audit ||
    audit.schemaVersion !== 1 ||
    audit.runId !== config.runId ||
    audit.testEnvId !== config.testEnvId ||
    !audit.drain ||
    !audit.queues ||
    !audit.counters ||
    !audit.database ||
    !audit.ids ||
    !Array.isArray(audit.ids.acceptedReservationIds) ||
    !Array.isArray(audit.ids.persistedReservationIds) ||
    !audit.consistency ||
    typeof audit.consistency.pass !== 'boolean' ||
    !Array.isArray(audit.consistency.reasons)
  ) {
    throw new Error('consistency audit schema is invalid');
  }
  if (
    config.scenario !== 'smoke' &&
    (!audit.requestAudit ||
      typeof audit.requestAudit.expectedCount !== 'number' ||
      typeof audit.requestAudit.actualCount !== 'number' ||
      !audit.requestAudit.expectedRequestsPerSeat ||
      !audit.requestAudit.actualRequestsPerSeat)
  ) {
    throw new Error('consistency request audit schema is invalid');
  }
  if (
    config.scenario === 'rebooking' &&
    (!audit.rebooking ||
      !audit.rebooking.firstReservationId ||
      !audit.rebooking.secondReservationId ||
      typeof audit.rebooking.activeCount !== 'number')
  ) {
    throw new Error('rebooking audit schema is invalid');
  }
  if (
    ['spike', 'soak'].includes(config.scenario) &&
    (!audit.experimentVerdict ||
      typeof audit.experimentVerdict.kind !== 'string' ||
      typeof audit.experimentVerdict.status !== 'string' ||
      !Array.isArray(audit.experimentVerdict.reasons))
  ) {
    throw new Error('long-run experiment verdict is invalid');
  }
  assertNoSecrets(audit, 'consistency audit');
}

function validateServerMetrics(metrics, config) {
  if (
    !metrics ||
    ![1, 2].includes(metrics.schemaVersion) ||
    metrics.runId !== config.runId ||
    !metrics.window ||
    !metrics.app ||
    !metrics.database ||
    !metrics.redis
  ) {
    throw new Error('server metrics schema is invalid');
  }
  for (const component of [metrics.app, metrics.database, metrics.redis]) {
    if (!['available', 'unavailable'].includes(component.status)) {
      throw new Error('server metrics component status is invalid');
    }
    if (component.status === 'unavailable' && !component.reason) {
      throw new Error('unavailable server metrics require a reason');
    }
  }
  if (
    metrics.schemaVersion === 2 &&
    (metrics.window.timezone !== 'UTC' ||
      typeof metrics.app.valid !== 'boolean' ||
      !Array.isArray(metrics.app.missingMetrics) ||
      !metrics.pm2)
  ) {
    throw new Error('server metrics observability schema is invalid');
  }
  if (
    (['spike', 'soak'].includes(config.scenario) || !config.isLocal) &&
    (!metrics.load ||
      !metrics.watchdog ||
      metrics.watchdog.runId !== config.runId ||
      !['COMPLETED', 'ABORTED'].includes(metrics.watchdog.status))
  ) {
    if (!config.isLocal && !['spike', 'soak'].includes(config.scenario)) {
      if (
        !metrics.watchdog ||
        metrics.watchdog.runId !== config.runId ||
        !['COMPLETED', 'ABORTED'].includes(metrics.watchdog.status)
      ) {
        throw new Error('remote watchdog metrics are invalid');
      }
    } else {
      throw new Error('long-run watchdog metrics are invalid');
    }
  }
  assertNoSecrets(metrics, 'server metrics');
}

function validateReport(report, config) {
  if (
    typeof report !== 'string' ||
    !report.startsWith(`# k6 Run ${config.runId}\n`) ||
    !report.includes('## 정합성 결과') ||
    !report.includes('## 한계') ||
    !report.includes('## 다음 결정')
  ) {
    throw new Error('report schema is invalid');
  }
  assertNoSecrets(report, 'report');
}

async function readMetadata(metadataPath, config) {
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  if (metadata.runId !== config.runId || metadata.schemaVersion !== 1) {
    throw new Error('metadata identity is invalid');
  }
  return metadata;
}

export async function initializeArtifacts(config) {
  const paths = await getPaths(config);
  const script = await readFile(path.join(repositoryRoot, config.scriptPath));
  const gitSha = commandOutput('git', ['rev-parse', 'HEAD']);
  const gitStatus = commandOutput('git', ['status', '--porcelain']);
  if (
    !config.isLocal &&
    (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,95}$/.test(
      process.env.REMOTE_APPROVAL_ID || '',
    ) ||
      !/^[0-9a-f]{64}$/.test(process.env.REMOTE_APPROVAL_CHECKSUM || '') ||
      !/^[0-9a-f]{64}$/.test(process.env.REMOTE_PROFILE_SHA256 || '') ||
      !/^[0-9a-f]{64}$/.test(process.env.REMOTE_INFRASTRUCTURE_SHA256 || '') ||
      !/^sha256:[0-9a-f]{64}$/.test(process.env.APP_IMAGE_DIGEST || '') ||
      !/^sha256:[0-9a-f]{64}$/.test(process.env.RUNNER_IMAGE_DIGEST || '') ||
      !/^\d{17}$/.test(process.env.REMOTE_EXECUTION_TIMESTAMP || '') ||
      !['baseline', 'candidate'].includes(process.env.REMOTE_IMAGE_ROLE) ||
      !process.env.REMOTE_APPROVAL_VERSION_ID)
  ) {
    throw new Error('remote artifact identity is incomplete');
  }
  const metadata = {
    schemaVersion: 1,
    runId: config.runId,
    scenario: config.scenario,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    execution: 'RUNNING',
    artifactSet: 'OPEN',
    preflight: 'PENDING',
    preflightVerifiedAt: null,
    statusReason: null,
    source: {
      gitSha,
      gitDirty: gitStatus === 'unavailable' ? null : gitStatus.length > 0,
      scriptSha256: sha256(script),
    },
    runtime: {
      node: process.version,
      k6: commandOutput('k6', ['version']),
    },
    parameters: toPublicConfig(config),
    ...(config.isLocal
      ? {}
      : {
          remoteApproval: {
            approvalId: process.env.REMOTE_APPROVAL_ID,
            versionId: process.env.REMOTE_APPROVAL_VERSION_ID,
            checksum: process.env.REMOTE_APPROVAL_CHECKSUM,
            manifestUri: process.env.REMOTE_APPROVAL_MANIFEST,
            executionTimestamp: process.env.REMOTE_EXECUTION_TIMESTAMP,
          },
          immutableImages: {
            role: process.env.REMOTE_IMAGE_ROLE,
            applicationGitSha: config.expectedBuildSha,
            applicationDigest: process.env.APP_IMAGE_DIGEST,
            runnerDigest: process.env.RUNNER_IMAGE_DIGEST,
          },
          comparability: {
            profileSha256: process.env.REMOTE_PROFILE_SHA256,
            infrastructureSha256: process.env.REMOTE_INFRASTRUCTURE_SHA256,
            cacheProfile: config.cacheProfile,
            tracingEnabled: config.expectedTracingEnabled,
          },
        }),
  };
  assertNoSecrets(metadata, 'metadata');
  await atomicWrite(paths.metadata, `${JSON.stringify(metadata, null, 2)}\n`);
}

export async function markPreflightVerified(config) {
  const paths = await getPaths(config);
  const metadata = await readMetadata(paths.metadata, config);
  if (metadata.execution !== 'RUNNING' || metadata.artifactSet !== 'OPEN') {
    throw new Error('artifact set is not open');
  }
  const next = {
    ...metadata,
    preflight: 'VERIFIED',
    preflightVerifiedAt: new Date().toISOString(),
  };
  assertNoSecrets(next, 'metadata');
  await atomicWrite(paths.metadata, `${JSON.stringify(next, null, 2)}\n`);
}

export async function markIncomplete(config, execution, statusReason) {
  if (!EXECUTION_STATES.has(execution) || !FAILURE_CODES.has(statusReason)) {
    throw new Error('invalid artifact state transition');
  }
  const paths = await getPaths(config);
  for (const tempPath of [
    paths.summaryTemp,
    paths.fixtureTemp,
    paths.auditTemp,
    paths.metricsTemp,
    paths.metricsBaselineTemp,
    paths.watchdogTemp,
    paths.settleTemp,
    paths.reportTemp,
  ]) {
    try {
      await unlink(tempPath);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
  const metadata = await readMetadata(paths.metadata, config);
  if (
    metadata.artifactSet === 'FINALIZED' &&
    statusReason !== 'ARTIFACT_VALIDATION_FAILED'
  )
    return;
  const next = {
    ...metadata,
    finishedAt: new Date().toISOString(),
    execution,
    artifactSet: 'INCOMPLETE',
    statusReason,
  };
  assertNoSecrets(next, 'metadata');
  await atomicWrite(paths.metadata, `${JSON.stringify(next, null, 2)}\n`);
}

export async function finalizeArtifacts(config, execution, statusReason) {
  if (!EXECUTION_STATES.has(execution) || !FAILURE_CODES.has(statusReason)) {
    throw new Error('invalid artifact state transition');
  }
  const paths = await getPaths(config);
  const current = await readMetadata(paths.metadata, config);
  if (current.execution !== 'RUNNING' || current.artifactSet !== 'OPEN') {
    throw new Error('artifact set is not open');
  }
  if (current.preflight !== 'VERIFIED') {
    throw new Error('preflight was not verified');
  }

  const summaryText = await readFile(paths.summaryTemp, 'utf8');
  const summary = JSON.parse(summaryText);
  validateSummary(summary, config);
  const fixture = JSON.parse(await readFile(paths.fixtureTemp, 'utf8'));
  validateFixture(fixture, config);
  const audit = JSON.parse(await readFile(paths.auditTemp, 'utf8'));
  validateAudit(audit, config);
  const metrics = JSON.parse(await readFile(paths.metricsTemp, 'utf8'));
  validateServerMetrics(metrics, config);
  const report = await readFile(paths.reportTemp, 'utf8');
  validateReport(report, config);
  const normalizedSummary = `${JSON.stringify(summary, null, 2)}\n`;
  const normalizedFixture = `${JSON.stringify(fixture, null, 2)}\n`;
  const normalizedAudit = `${JSON.stringify(audit, null, 2)}\n`;
  const normalizedMetrics = `${JSON.stringify(metrics, null, 2)}\n`;
  const finalMetadata = {
    ...current,
    finishedAt: new Date().toISOString(),
    execution,
    artifactSet: 'FINALIZED',
    statusReason,
    audit: {
      pass: audit.consistency.pass,
      reasons: audit.consistency.reasons,
    },
    verdict: audit.experimentVerdict || summary.verdict,
    artifacts: [
      'metadata.json',
      'fixture-manifest.json',
      'summary.json',
      'consistency-audit.json',
      'server-metrics.json',
      'report.md',
    ],
  };
  assertNoSecrets(finalMetadata, 'metadata');
  const metadataText = `${JSON.stringify(finalMetadata, null, 2)}\n`;
  const checksums = [
    `${sha256(metadataText)}  metadata.json`,
    `${sha256(normalizedFixture)}  fixture-manifest.json`,
    `${sha256(normalizedSummary)}  summary.json`,
    `${sha256(normalizedAudit)}  consistency-audit.json`,
    `${sha256(normalizedMetrics)}  server-metrics.json`,
    `${sha256(report)}  report.md`,
    '',
  ].join('\n');

  await atomicWrite(paths.fixture, normalizedFixture);
  await atomicWrite(paths.summary, normalizedSummary);
  await atomicWrite(paths.audit, normalizedAudit);
  await atomicWrite(paths.metrics, normalizedMetrics);
  await atomicWrite(paths.report, report);
  await atomicWrite(paths.checksums, checksums);
  await atomicWrite(paths.metadata, metadataText);
  await Promise.all([
    unlink(paths.summaryTemp),
    unlink(paths.fixtureTemp),
    unlink(paths.auditTemp),
    unlink(paths.metricsTemp),
    unlink(paths.metricsBaselineTemp).catch((error) => {
      if (!error || error.code !== 'ENOENT') throw error;
    }),
    unlink(paths.watchdogTemp).catch((error) => {
      if (!error || error.code !== 'ENOENT') throw error;
    }),
    unlink(paths.settleTemp).catch((error) => {
      if (!error || error.code !== 'ENOENT') throw error;
    }),
    unlink(paths.reportTemp),
  ]);
}

export async function verifyArtifacts(config) {
  const paths = await getPaths(config);
  const metadata = await readMetadata(paths.metadata, config);
  const checksumText = await readFile(paths.checksums, 'utf8');
  const expectedFiles = new Set([
    'metadata.json',
    'fixture-manifest.json',
    'summary.json',
    'consistency-audit.json',
    'server-metrics.json',
    'report.md',
    ...(metadata.artifacts?.includes('cleanup.json') ? ['cleanup.json'] : []),
  ]);
  const entries = checksumText
    .trim()
    .split('\n')
    .map((line) => /^([a-f0-9]{64})  ([A-Za-z0-9.-]+)$/.exec(line));
  if (
    entries.some((entry) => !entry) ||
    entries.length !== expectedFiles.size
  ) {
    throw new Error('checksum manifest schema is invalid');
  }
  for (const entry of entries) {
    const [, expectedHash, fileName] = entry;
    if (!expectedFiles.delete(fileName)) {
      throw new Error('checksum manifest contains an unexpected file');
    }
    const contents = await readFile(path.join(paths.resultDirectory, fileName));
    if (sha256(contents) !== expectedHash) {
      throw new Error(`checksum mismatch for ${fileName}`);
    }
  }
  if (expectedFiles.size !== 0)
    throw new Error('checksum manifest is incomplete');
}

async function sealCleanup(config) {
  const paths = await getPaths(config);
  const metadata = await readMetadata(paths.metadata, config);
  if (
    metadata.artifactSet !== 'FINALIZED' ||
    metadata.artifacts?.includes('cleanup.json')
  ) {
    throw new Error('cleanup seal requires an unsealed finalized run');
  }
  const cleanupPath = path.join(paths.resultDirectory, 'cleanup.json');
  const cleanup = JSON.parse(await readFile(cleanupPath, 'utf8'));
  if (
    ![1, 2].includes(cleanup.schemaVersion) ||
    cleanup.runId !== config.runId ||
    cleanup.testEnvId !== config.testEnvId ||
    cleanup.mode !== 'executed' ||
    cleanup.verification?.runOwnedRowsRemaining !== 0 ||
    cleanup.verification?.foreignRunDataPreserved !== true
  ) {
    throw new Error('cleanup result is not verified');
  }
  assertNoSecrets(cleanup, 'cleanup');
  const finalMetadata = {
    ...metadata,
    cleanup: {
      status: 'VERIFIED',
      executedAt: cleanup.executedAt,
    },
    artifacts: [...metadata.artifacts, 'cleanup.json'],
  };
  const metadataText = `${JSON.stringify(finalMetadata, null, 2)}\n`;
  const names = [
    'fixture-manifest.json',
    'summary.json',
    'consistency-audit.json',
    'server-metrics.json',
    'report.md',
    'cleanup.json',
  ];
  const checksumLines = [`${sha256(metadataText)}  metadata.json`];
  for (const name of names) {
    checksumLines.push(
      `${sha256(await readFile(path.join(paths.resultDirectory, name)))}  ${name}`,
    );
  }
  checksumLines.push('');
  await atomicWrite(paths.metadata, metadataText);
  await atomicWrite(paths.checksums, checksumLines.join('\n'));
  await verifyArtifacts(config);
}

async function main() {
  const [command, execution, statusReason] = process.argv.slice(2);
  if (
    ![
      'init',
      'preflight',
      'finalize',
      'incomplete',
      'verify',
      'seal-cleanup',
    ].includes(command)
  ) {
    throw new Error(
      'usage: artifact-state.mjs init|preflight|finalize|incomplete|verify|seal-cleanup',
    );
  }
  const config = loadConfig(process.env, { requireExecution: true });
  if (command === 'init') return initializeArtifacts(config);
  if (command === 'preflight') return markPreflightVerified(config);
  if (command === 'verify') return verifyArtifacts(config);
  if (command === 'seal-cleanup') return sealCleanup(config);
  if (command === 'finalize')
    return finalizeArtifacts(config, execution, statusReason);
  return markIncomplete(config, execution, statusReason);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`artifact operation rejected: ${error.message}\n`);
    process.exitCode = 1;
  });
}
