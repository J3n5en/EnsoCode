import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { installSilently, killApp } from './app.mjs';
import { hasVisibleWindow, listProcesses } from './win32.mjs';

for (let round = 1; round <= 4; round += 1) {
  for (const mode of ['asuser-lnk', 'asuser-exe', 'shell-lnk', 'shell-exe', 'exec']) {
    killApp();
    await sleep(1000);
    await installSilently('installers/dist-before/EnsoCode-Setup-99.0.1.exe');
    const seen = new Set(listProcesses().map((p) => p.pid));
    const start = Date.now();
    const child = spawn(path.resolve(`diag-${mode}.exe`), { stdio: 'ignore' });
    let exit;
    child.on('exit', () => {
      exit = Date.now() - start;
    });
    let app;
    let window;
    const others = new Set();
    while (!window || exit === undefined) {
      await sleep(10);
      const now = Date.now() - start;
      if (now > 30000) break;
      const all = listProcesses();
      for (const p of all)
        if (!seen.has(p.pid) && !/^(diag-|EnsoCode)/.test(p.name)) {
          seen.add(p.pid);
          others.add(`${p.name}@${now}`);
        }
      const apps = all.filter((p) => p.name === 'EnsoCode.exe');
      if (apps.length) app ??= now;
      if (hasVisibleWindow(new Set(apps.map((p) => p.pid)), 300)) window ??= now;
    }
    console.log(
      `#${round} ${mode}: process=${app} window=${window} launcher-exit=${exit} others=${[...others].slice(0, 8)}`
    );
  }
}
killApp();
