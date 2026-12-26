/**
 * Formats a cycle / completion duration in seconds into a concise, readable string.
 * Examples: 18.4 -> "18.4s", 95 -> "1m 35s", 3600 -> "1h 00m", null -> "—"
 */
export function formatCycleDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return '—';
  }
  if (seconds < 60) {
    const rounded = seconds < 10 ? Number(seconds.toFixed(1)) : Math.round(seconds);
    return `${rounded}s`;
  }
  const totalSec = Math.round(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}
