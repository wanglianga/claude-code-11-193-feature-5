#!/usr/bin/env node
/**
 * 零依赖静态文件服务器：托管 ../dist（验收脚本与 README 验证用）。
 * 用法: node tests/serve-dist.cjs [port] [host]
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const port = Number(process.argv[2] || process.env.PORT || 8765);
const host = process.argv[3] || process.env.HOST || '127.0.0.1';
const root = path.resolve(__dirname, '..', 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    // 防路径穿越
    const filePath = path.normalize(path.join(root, rel));
    if (!filePath.startsWith(root)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        // 目录请求：优先返回该目录下的 index.html（如 /renovation/ → /renovation/index.html）
        if (rel.endsWith('/')) {
          const index = path.join(filePath, 'index.html');
          if (index.startsWith(root)) {
            fs.readFile(index, (e2, html) => {
              if (!e2) {
                res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
                res.end(html);
                return;
              }
              fallback();
            });
            return;
          }
        }
        fallback();
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
      res.end(data);
    });

    // SPA 兜底：返回根 index.html。
    function fallback() {
      fs.readFile(path.join(root, 'index.html'), (e2, html) => {
        if (e2) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
    }
  } catch (e) {
    res.writeHead(500);
    res.end(String(e));
  }
});

server.listen(port, host, () => {
  console.log(`[serve-dist] ${host}:${port} -> ${root}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
