import fs from 'node:fs';

// On Windows the child can still own the SQLite sidecars after kill() returns.
export async function closeFixture(child, root, mailServer) {
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    const stopped = new Promise(resolve => child.once('close', resolve));
    child.kill();
    await stopped;
  }
  mailServer?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
