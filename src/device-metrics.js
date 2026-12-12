// Shared device-metrics helpers for the Health Panel and the chat status strip.
// The aggregator payload is tempmon's /api/stats (single board) or the monitor's
// /api/all (multiple boards); findActiveDevice picks the board matching the
// active endpoint.

function endpointTarget(baseUrl) {
  try {
    const url = new URL(String(baseUrl || ''));
    return {
      hostname: url.hostname,
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    };
  } catch {
    return null;
  }
}

export function findActiveDevice(payload, baseUrl) {
  const boards = Array.isArray(payload?.boards) ? payload.boards : [];
  if (!boards.length) return { board: null, server: null };
  const target = endpointTarget(baseUrl);
  const hostBoard = target
    ? boards.find(board => String(board.ip || board.agent?.ip || '') === target.hostname)
    : null;
  const candidate = hostBoard || (boards.length === 1 ? boards[0] : null);
  if (!candidate) return { board: null, server: null };

  const servers = Array.isArray(candidate.inference?.servers) ? candidate.inference.servers : [];
  if (target) {
    const exact = servers.find(server => Number(server.port) === target.port);
    if (exact) return { board: candidate, server: exact };
  }
  if (servers.length === 1) return { board: candidate, server: servers[0] };
  return { board: candidate, server: null };
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export async function fetchDeviceMetrics(url, { timeoutMs = 5000 } = {}) {
  const target = new URL(String(url || ''), window.location.href);
  // tempmon omits history from /api/all by default. Lite WebUI offers a
  // five-minute trend selector, so explicitly request its bounded ring buffer.
  target.searchParams.set('history', '300');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0
    ? setTimeout(() => controller.abort(new DOMException('Device metrics request timed out', 'TimeoutError')), timeoutMs)
    : null;
  try {
    const response = await fetch(target.toString(), {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Extract the compact values shown in the chat status strip. */
export function statusStripValues(payload, baseUrl) {
  const { board, server } = findActiveDevice(payload, baseUrl);
  if (!board) return null;
  const metrics = board.data || {};
  const memory = metrics.mem || {};
  const cmm = metrics.cmm || {};
  const ddr = metrics.ddr || {};
  const npu = metrics.npu || {};
  const load = metrics.load || {};
  const cores = toFiniteNumber(metrics.cpu_cores) || 0;
  const load1 = toFiniteNumber(load['1']);
  const cpuRaw = toFiniteNumber(metrics.cpu_percent);
  const cpuPercent = cpuRaw !== null
    ? cpuRaw
    : load1 !== null && cores > 0
      ? Math.min(100, (load1 / cores) * 100)
      : null;
  const temperatures = Array.isArray(metrics.zones)
    ? metrics.zones.map(zone => toFiniteNumber(zone?.c)).filter(value => value !== null)
    : [];
  const memTotal = toFiniteNumber(memory.total_kb) || 0;
  const memAvail = toFiniteNumber(memory.avail_kb) || 0;
  const cmmUsed = toFiniteNumber(cmm.used_kb);
  const cmmTotal = toFiniteNumber(cmm.total_kb);
  return {
    cpu: cpuPercent,
    npu: toFiniteNumber(npu.util_avg),
    cmmUsedGb: (cmmUsed || 0) / 1024 / 1024,
    cmmTotalGb: (cmmTotal || 0) / 1024 / 1024,
    osUsedGb: (memTotal - memAvail) / 1024 / 1024,
    osTotalGb: memTotal / 1024 / 1024,
    temp: temperatures.length ? Math.max(...temperatures) : null,
    ddr: toFiniteNumber(ddr.used_bw_gbps),
    model: server?.model || '',
    contextUsed: toFiniteNumber(server?.context_used),
    contextTotal: toFiniteNumber(server?.context_total),
  };
}
