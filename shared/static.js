'use strict';
// Which file a URL path may name, and its type. Used by the hub and by the local page of a device.
const fs = require('fs');
const path = require('path');

const inside = (root, file) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// The absolute path of an existing regular file inside root, or null. "/" is index.html.
function resolveStatic(root, pathname) {
  if (!pathname.startsWith('/')) return null;
  let rel;
  try { rel = decodeURIComponent(pathname.slice(1)) || 'index.html'; } catch (e) { return null; }
  // On Windows a colon makes a drive, a stream or a device name ("CON:"), and path functions leave
  // a ".." after a device name in place, so a check on the text would not see where it leads.
  if (/[:\\\u0000]/.test(rel)) return null;
  const base = path.resolve(root);
  const file = path.resolve(base, rel);
  if (!inside(base, file)) return null;
  try {
    if (!fs.statSync(file).isFile()) return null;
    return inside(fs.realpathSync(base), fs.realpathSync(file)) ? file : null;
  } catch (e) {
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon'
};

const contentType = (file) => MIME[path.extname(file)] || 'application/octet-stream';

module.exports = { resolveStatic, contentType };
