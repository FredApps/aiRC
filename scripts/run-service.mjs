// Windows scheduled-task entry point. Importing the server keeps it in the
// task's Node process; no fire-and-forget supervisor or second listener.
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { createRotatingLog } from './rotating-log.mjs';
import path from 'node:path';

const file = process.env.AIRC_LOG_FILE;
if (!file || !path.isAbsolute(file)) throw new Error('AIRC_LOG_FILE must be an absolute path');
const write = createRotatingLog(file);
let reported = false;
const stream = new Writable({
  write(chunk, _encoding, done) {
    try {
      write(chunk);
      reported = false;
    } catch (error) {
      if (!reported) process.stderr.write('aiRC log write failed: ' + error.message + '\n');
      reported = true;
    }
    done();
  }
});
globalThis.console = new Console({ stdout: stream, stderr: stream });
await import('../src/server.mjs');
