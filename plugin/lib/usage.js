'use strict';

// Normalize observed upstream quota data. GET /usage reports percentages;
// message_limit.windows reports fractions. Null means unknown, never zero.
function epochSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n > 1e12 ? n / 1000 : n);
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function finiteNumber(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function windowReading(value, fraction, source, observedAt) {
  if (!value || typeof value !== 'object') return null;
  const explicitPercent = finiteNumber(value.percent ?? value.utilization_percent);
  const utilization = finiteNumber(value.utilization);
  const utilizationPercent = explicitPercent ?? (utilization == null ? null : utilization * (fraction ? 100 : 1));
  const resetsAt = epochSeconds(value.resets_at ?? value.reset_at ?? value.resetsAt);
  const status = typeof value.status === 'string' ? value.status : null;
  if (utilizationPercent == null && resetsAt == null && !status) return null;
  return { utilizationPercent, resetsAt, status, source, observedAt };
}

function normalizeUsagePayload(payload, source = 'api', observedAt = Math.floor(Date.now() / 1000)) {
  if (!payload || typeof payload !== 'object') return null;
  const limit = payload.details?.message_limit ?? payload.message_limit ?? payload;
  const windows = limit.windows;
  let fiveHour = windowReading(payload.five_hour, false, source, observedAt);
  let sevenDay = windowReading(payload.seven_day, false, source, observedAt);
  if (windows && typeof windows === 'object') {
    fiveHour = windowReading(windows['5h'] ?? windows.five_hour, true, source, observedAt) || fiveHour;
    sevenDay = windowReading(windows['7d'] ?? windows.seven_day, true, source, observedAt) || sevenDay;
  }
  const resolved = limit.resolved?.limit;
  const candidates = [...(Array.isArray(payload.limits) ? payload.limits : []), ...(resolved ? [resolved] : [])];
  for (const entry of candidates) {
    if (!entry || typeof entry !== 'object') continue;
    // Per-model limits are not the all-model account window.
    if (entry.model || entry.model_group || entry.model_family) continue;
    const kind = String(entry.kind || entry.window || '').toLowerCase();
    const reading = windowReading(entry, false, source, observedAt);
    // resolved.limit 是当前生效的限制；free 账号默认是 5h session 窗口，kind 缺失时归 fiveHour
    if (['session', '5h', 'five_hour'].includes(kind) || kind === '') fiveHour ||= reading;
    if (['weekly', 'week', '7d', 'seven_day'].includes(kind)) sevenDay ||= reading;
  }
  return { fiveHour, sevenDay, source, observedAt, hasReadings: Boolean(fiveHour || sevenDay) };
}

module.exports = { normalizeUsagePayload, epochSeconds };
