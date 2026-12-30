const QUEUE_TIMELINE_INTERVAL_MS = 30_000;
const QUEUE_TIMELINE_MAX_POINTS = 360;

// One coarse point every 30s so a run shows when the queue started to grow
// and how the processing rate moved, not just the first and last depth.
export function recordQueueTimeline(
  state,
  nowMs,
  queueDepth,
  processedTotal,
  eventLoopLagMs,
) {
  const timeline = state.queueTimeline;
  const last = timeline[timeline.length - 1];
  if (last && nowMs - Date.parse(last.at) < QUEUE_TIMELINE_INTERVAL_MS) return;
  if (timeline.length >= QUEUE_TIMELINE_MAX_POINTS) return;
  timeline.push({
    at: new Date(nowMs).toISOString(),
    queueDepth,
    processedTotal: processedTotal ?? null,
    eventLoopLagMs: Math.round(eventLoopLagMs),
  });
}
