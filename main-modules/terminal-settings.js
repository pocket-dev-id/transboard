'use strict';
const fs = require('fs');

function validParent(value) {
  return /^[a-z0-9_.-]{1,253}$/i.test(value);
}

// Keep encrypted bytes in memory only. Missing files are distinct from unreadable files.
function snapshotSettings(paths, write) {
  const original = new Map();
  for (const file of paths) {
    try { original.set(file, fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      original.set(file, null);
    }
  }
  return {
    existed: file => original.get(file) != null,
    restore() {
      let ok = true;
      for (const [file, content] of [...original].reverse()) {
        try {
          if (content === null) fs.rmSync(file, { force: true });
          else write(file, content);
        } catch { ok = false; }
      }
      return ok;
    }
  };
}

module.exports = { validParent, snapshotSettings };
