import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

console.log('1. Terminating running PrintBK Counter and electron processes...');
try {
  execSync('taskkill /F /IM "PrintBK Counter.exe" /T', { stdio: 'inherit' });
} catch (e) {
  console.log('No "PrintBK Counter.exe" was running or already stopped.');
}

try {
  execSync('taskkill /F /IM "electron.exe" /T', { stdio: 'inherit' });
} catch (e) {
  console.log('No "electron.exe" was running or already stopped.');
}

console.log('2. Wiping local AppData cache...');
const appData = process.env.APPDATA;
if (appData) {
  const pbkDir = path.join(appData, 'PrintBK');
  if (fs.existsSync(pbkDir)) {
    try {
      fs.rmSync(pbkDir, { recursive: true, force: true });
      console.log('✅ Successfully removed: ' + pbkDir);
    } catch (err) {
      console.error('Error removing ' + pbkDir + ': ' + err.message);
    }
  } else {
    console.log('Directory does not exist: ' + pbkDir);
  }
}

const localAppData = process.env.LOCALAPPDATA;
if (localAppData) {
  const localPbk = path.join(localAppData, 'PrintBK');
  if (fs.existsSync(localPbk)) {
    try {
      fs.rmSync(localPbk, { recursive: true, force: true });
      console.log('✅ Successfully removed: ' + localPbk);
    } catch (_) {}
  }
}

console.log('Local cache wipe complete.');
