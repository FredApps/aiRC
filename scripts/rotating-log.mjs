import fs from 'node:fs';

export function createRotatingLog(file, { maxBytes = 10 * 1024 * 1024, generations = 3 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(generations) || generations < 1)
    throw new TypeError('Invalid log retention limits');
  function rotate() {
    fs.rmSync(file + '.' + generations, { force: true });
    for (let i = generations - 1; i >= 1; --i) {
      if (fs.existsSync(file + '.' + i)) fs.renameSync(file + '.' + i, file + '.' + (i + 1));
    }
    if (fs.existsSync(file)) fs.renameSync(file, file + '.1');
  }
  return value => {
    const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
    // When converting the existing unbounded log, do not keep an oversized
    // generation. Rotate the tail only once, before writing current output.
    let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size > maxBytes) {
      const fd = fs.openSync(file, 'r');
      const tail = Buffer.allocUnsafe(maxBytes);
      let n;
      try { n = fs.readSync(fd, tail, 0, maxBytes, size - maxBytes); } finally { fs.closeSync(fd); }
      fs.writeFileSync(file, tail.subarray(0, n));
      size = n;
    }
    for (let offset = 0; offset < b.length;) {
      if (size >= maxBytes) { rotate(); size = 0; }
      const end = Math.min(offset + maxBytes - size, b.length);
      fs.appendFileSync(file, b.subarray(offset, end));
      size += end - offset;
      offset = end;
    }
  };
}
