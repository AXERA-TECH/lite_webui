import { defineConfig } from 'vite';
import http from 'node:http';
import https from 'node:https';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConcurrentStreamMiddleware } from './src/concurrent-relay-middleware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

/**
 * Bundles and serves pdfjs-dist CMaps & standard fonts locally so offline LAN boards
 * can extract CJK and math-symbol PDFs without external CDN requests.
 */
const pdfjsAssetsPlugin = {
  name: 'pdfjs-assets',
  configureServer(server) {
    const assetRoots = {
      '/pdfjs/cmaps/': path.resolve(__dirname, 'node_modules/pdfjs-dist/cmaps'),
      '/pdfjs/standard_fonts/': path.resolve(__dirname, 'node_modules/pdfjs-dist/standard_fonts'),
    };
    server.middlewares.use((req, res, next) => {
      const urlPath = (req.url || '').split('?')[0];
      for (const [prefix, dir] of Object.entries(assetRoots)) {
        if (!urlPath.startsWith(prefix)) continue;
        const rel = path.normalize(decodeURIComponent(urlPath.slice(prefix.length))).replace(/^(\.\.(\/|\\|$))+/, '');
        const full = path.join(dir, rel);
        if (full.startsWith(dir + path.sep) && existsSync(full)) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(readFileSync(full));
          return;
        }
      }
      next();
    });
  },
  closeBundle() {
    const pairs = [
      ['node_modules/pdfjs-dist/cmaps', 'dist/pdfjs/cmaps'],
      ['node_modules/pdfjs-dist/standard_fonts', 'dist/pdfjs/standard_fonts'],
    ];
    for (const [srcRel, dstRel] of pairs) {
      const src = path.resolve(__dirname, srcRel);
      const dst = path.resolve(__dirname, dstRel);
      if (existsSync(src)) {
        cpSync(src, dst, { recursive: true });
      }
    }
  },
};

/**
 * Dev-only CORS proxy middleware.
 * Browser fetches /lw-proxy/<path> with X-LW-Target header → Vite server forwards to target (no CORS).
 */
const lwProxyPlugin = {
  name: 'lw-proxy',
  configureServer(server) {
    server.middlewares.use('/lw-proxy', (req, res) => {
      const target = req.headers['x-lw-target'];
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing X-LW-Target header' }));
        return;
      }

      let targetUrl;
      try {
        // req.url is the path AFTER /lw-proxy (Connect strips the mount point)
        targetUrl = new URL(req.url ?? '/', target);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid target URL' }));
        return;
      }

      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Only http: and https: targets are allowed' }));
        return;
      }

      const httpModule = targetUrl.protocol === 'https:' ? https : http;

      // Forward headers, stripping browser/CORS-related ones
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const kl = k.toLowerCase();
        if (kl === 'x-lw-target' || kl === 'host' || kl === 'origin' || kl === 'referer') continue;
        fwdHeaders[k] = v;
      }
      fwdHeaders['host'] = targetUrl.host;

      const options = {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: targetUrl.pathname + (targetUrl.search || ''),
        method: req.method,
        headers: fwdHeaders,
      };

      const proxyReq = httpModule.request(options, (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
        proxyRes.pipe(res); // stream response directly (supports SSE)
        proxyRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
      });

      const cleanupUpstream = () => {
        if (!proxyReq.destroyed) proxyReq.destroy();
      };
      req.on('aborted', cleanupUpstream);
      res.on('close', () => {
        if (!res.writableEnded) cleanupUpstream();
      });

      proxyReq.on('error', (err) => {
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
        }
        res.end(JSON.stringify({ error: err.message }));
      });

      req.pipe(proxyReq); // forward request body (needed for POST /v1/chat/completions)
    });
  },
};

/**
 * Multi-user concurrent SSE relay middleware available in BOTH `vite dev` and `vite preview`.
 */
const lwConcurrentStreamPlugin = {
  name: 'lw-concurrent-stream',
  configureServer(server) {
    server.middlewares.use('/lw-concurrent-stream', createConcurrentStreamMiddleware());
  },
  configurePreviewServer(server) {
    server.middlewares.use('/lw-concurrent-stream', createConcurrentStreamMiddleware());
  },
};

export default defineConfig({
  plugins: [lwProxyPlugin, lwConcurrentStreamPlugin, pdfjsAssetsPlugin],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    target: 'esnext',
    minify: 'esbuild',
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('highlight.js')) return 'hljs';
          if (id.includes('marked')) return 'marked';
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.js'],
  },
});
