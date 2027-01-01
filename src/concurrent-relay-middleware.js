import http from 'node:http';
import https from 'node:https';

const MAX_CONCURRENT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CONCURRENT_SLOTS = 64;

function parseUpstreamErrorMessage(statusCode, rawText) {
  let msg = `Upstream HTTP ${statusCode}`;
  try {
    const parsed = JSON.parse(rawText);
    if (parsed?.error?.message) return String(parsed.error.message);
    if (typeof parsed?.error === 'string' && parsed.error) return parsed.error;
    if (typeof parsed?.message === 'string' && parsed.message) return parsed.message;
  } catch {
    // Plain text error body
  }
  const trimmed = String(rawText || '').trim();
  if (trimmed) msg += `: ${trimmed.slice(0, 300)}`;
  return msg;
}

/**
 * Shared Node HTTP/HTTPS middleware for POST /lw-concurrent-stream.
 * Multiplexes N parallel OpenAI-compatible SSE upstream requests over a single
 * browser SSE response so HTTP/1.1's 6-connection per-origin limit never throttles
 * 8-way / 16-way concurrency benchmarks.
 */
export function createConcurrentStreamMiddleware({ httpMod = http, httpsMod = https } = {}) {
  return (req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, { Allow: 'GET, HEAD, POST, OPTIONS' });
      res.end();
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: true, mode: 'vite-relay' }));
      return;
    }
    if (method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let bodyTooLarge = false;

    req.on('data', (chunk) => {
      if (bodyTooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_CONCURRENT_BODY_BYTES) {
        bodyTooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Request payload too large' }));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('error', () => {
      if (!res.writableEnded) {
        if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to read request body' }));
      }
    });

    req.on('end', () => {
      if (bodyTooLarge || res.writableEnded) return;

      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON request body' }));
        return;
      }

      const rawTargetUrl = typeof payload?.target_url === 'string' ? payload.target_url.trim() : '';
      let targetUrl;
      try {
        targetUrl = new URL(rawTargetUrl);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid target_url' }));
        return;
      }

      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Only http: and https: targets are allowed' }));
        return;
      }

      const requests = Array.isArray(payload?.requests) ? payload.requests : [];
      if (requests.length === 0 || requests.length > MAX_CONCURRENT_SLOTS) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `requests must contain between 1 and ${MAX_CONCURRENT_SLOTS} items` }));
        return;
      }

      const apiKey = typeof payload?.api_key === 'string' ? payload.api_key.trim() : '';
      const transport = targetUrl.protocol === 'https:' ? httpsMod : httpMod;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();

      let closed = false;
      const activeUpstreams = new Set();
      const wallStart = Date.now();

      const writeEvent = (obj) => {
        if (closed || res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      const cleanupUpstreams = () => {
        if (closed) return;
        closed = true;
        for (const upstream of activeUpstreams) {
          try {
            if (!upstream.destroyed) upstream.destroy();
          } catch {}
        }
        activeUpstreams.clear();
      };

      req.on('aborted', cleanupUpstreams);
      res.on('close', () => {
        if (!res.writableEnded) cleanupUpstreams();
      });

      const runSlot = (item, idx) => new Promise((resolve) => {
        const slot = Number.isInteger(item?.slot) ? item.slot : idx;
        const slotStart = Date.now();
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        if (closed) {
          finish();
          return;
        }

        let bodyBytes;
        try {
          bodyBytes = Buffer.from(JSON.stringify(item?.body ?? {}), 'utf8');
        } catch (err) {
          writeEvent({ slot, type: 'error', status: 400, message: err?.message || 'Invalid slot body' });
          finish();
          return;
        }

        writeEvent({ slot, type: 'start', ts_ms: slotStart });

        const headers = {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'Content-Length': String(bodyBytes.length),
          Host: targetUrl.host,
        };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const options = {
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
          path: targetUrl.pathname + (targetUrl.search || ''),
          method: 'POST',
          headers,
        };

        const upstreamReq = transport.request(options, (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 200;
          if (status < 200 || status >= 300) {
            const errChunks = [];
            let errLen = 0;
            upstreamRes.on('data', (c) => {
              if (errLen >= 4096) return;
              const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
              errChunks.push(buf);
              errLen += buf.length;
            });
            upstreamRes.on('end', () => {
              activeUpstreams.delete(upstreamReq);
              const errText = Buffer.concat(errChunks).toString('utf8');
              writeEvent({ slot, type: 'error', status, message: parseUpstreamErrorMessage(status, errText) });
              finish();
            });
            upstreamRes.on('error', (err) => {
              activeUpstreams.delete(upstreamReq);
              writeEvent({ slot, type: 'error', status: 502, message: err?.message || 'Upstream response error' });
              finish();
            });
            return;
          }

          const contentType = String(upstreamRes.headers?.['content-type'] || '').toLowerCase();
          const isPlainJson = contentType.includes('application/json') && !contentType.includes('text/event-stream');

          if (isPlainJson) {
            const jsonChunks = [];
            upstreamRes.on('data', (c) => {
              jsonChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
            });
            upstreamRes.on('end', () => {
              activeUpstreams.delete(upstreamReq);
              try {
                const parsed = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
                if (parsed?.error) {
                  writeEvent({ slot, type: 'error', status: 502, message: parsed.error.message || 'Upstream error' });
                } else {
                  writeEvent({ slot, type: 'chunk', data: parsed });
                  writeEvent({ slot, type: 'done', elapsed_ms: Date.now() - slotStart });
                }
              } catch (err) {
                writeEvent({ slot, type: 'error', status: 502, message: err?.message || 'Invalid JSON from upstream' });
              }
              finish();
            });
            upstreamRes.on('error', (err) => {
              activeUpstreams.delete(upstreamReq);
              writeEvent({ slot, type: 'error', status: 502, message: err?.message || 'Upstream stream error' });
              finish();
            });
            return;
          }

          const decoder = new TextDecoder('utf-8');
          let lineBuffer = '';
          let sawError = false;

          const processLine = (line) => {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) return;
            const dataStr = trimmed.slice(5).trimStart();
            if (!dataStr || dataStr === '[DONE]') return;
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed?.error) {
                sawError = true;
                writeEvent({ slot, type: 'error', status: 502, message: parsed.error.message || 'Upstream stream error' });
              } else {
                writeEvent({ slot, type: 'chunk', data: parsed });
              }
            } catch {
              // Ignore malformed/partial SSE comments or non-JSON lines
            }
          };

          upstreamRes.on('data', (c) => {
            if (closed) return;
            lineBuffer += decoder.decode(c, { stream: true });
            const lines = lineBuffer.split('\n');
            lineBuffer = lines.pop() ?? '';
            for (const line of lines) processLine(line);
          });

          upstreamRes.on('end', () => {
            activeUpstreams.delete(upstreamReq);
            lineBuffer += decoder.decode();
            if (lineBuffer.trim()) {
              for (const line of lineBuffer.split('\n')) processLine(line);
            }
            if (!closed && !sawError) {
              writeEvent({ slot, type: 'done', elapsed_ms: Date.now() - slotStart });
            }
            finish();
          });

          upstreamRes.on('error', (err) => {
            activeUpstreams.delete(upstreamReq);
            if (!closed) {
              writeEvent({ slot, type: 'error', status: 502, message: err?.message || 'Upstream stream interrupted' });
            }
            finish();
          });
        });

        activeUpstreams.add(upstreamReq);

        upstreamReq.on('error', (err) => {
          activeUpstreams.delete(upstreamReq);
          if (!closed) {
            writeEvent({ slot, type: 'error', status: 502, message: err?.message || 'Upstream connection failed' });
          }
          finish();
        });

        upstreamReq.on('close', () => {
          activeUpstreams.delete(upstreamReq);
        });

        upstreamReq.end(bodyBytes);
      });

      Promise.all(requests.map((item, idx) => runSlot(item, idx))).finally(() => {
        if (!closed && !res.writableEnded && !res.destroyed) {
          writeEvent({ type: 'all_done', elapsed_ms: Date.now() - wallStart });
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });
    });
  };
}
