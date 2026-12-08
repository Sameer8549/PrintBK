import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, execFileSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const installerDir = path.join(rootDir, 'counter-app', 'dist', 'installer');

function resolveToken() {
  const direct = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (direct) return direct;
  try {
    const input = 'protocol=https\nhost=github.com\n\n';
    const output = execSync('git credential fill', { input, encoding: 'utf8' });
    for (const line of output.split('\n')) {
      if (line.startsWith('password=')) return line.substring(9).trim();
    }
  } catch (err) {}
  return null;
}

const token = resolveToken();
if (!token) {
  console.error('No token found');
  process.exit(1);
}

const counterPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'counter-app', 'package.json'), 'utf8'));
const APP_VERSION = counterPkg.version || '1.0.1';
const OWNER = 'Sameer8549';
const REPO = 'PrintBK-releases';
const TAG = `v${APP_VERSION}`;

async function uploadAll() {
  console.log(`Fetching/creating release ${TAG}...`);
  let relRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'PrintBK-Uploader'
    }
  });
  let release;
  if (relRes.status === 404) {
    const createRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'PrintBK-Uploader'
      },
      body: JSON.stringify({
        tag_name: TAG,
        name: `PrintBK Counter ${TAG}`,
        body: `PrintBK Counter ${TAG}: Native GDI+ PrintBKSpooler displaying exact Order # file name on physical printers, <=10 pages printer routing, 4x6 Photo Studio with Passport 4x2 mixed rows (Rs 40 default), and per-grid zoom/crop.`,
        draft: false,
        prerelease: false,
        make_latest: 'true'
      })
    });
    if (!createRes.ok) throw new Error(`Create release failed: ${createRes.status} ${await createRes.text()}`);
    release = await createRes.json();
  } else {
    if (!relRes.ok) throw new Error(`Fetch release failed: ${relRes.status}`);
    release = await relRes.json();
  }
  const releaseId = release.id;
  console.log(`Release ${TAG} ready (ID: ${releaseId})`);

  // Delete existing assets on GitHub to ensure clean overwrite
  for (const a of (release.assets || [])) {
    console.log(`🗑️ Deleting old asset: ${a.name} (ID: ${a.id}, size: ${(a.size/(1024*1024)).toFixed(2)} MB)...`);
    const delRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${a.id}`, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'PrintBK-Uploader'
      }
    });
    if (delRes.status === 204) {
      console.log(`  ✓ Deleted ${a.name}`);
    } else {
      console.log(`  ⚠️ Delete returned ${delRes.status}`);
    }
  }

  // Assets to upload
  const filesToUpload = [
    `PrintBK-Counter-Setup-${APP_VERSION}.exe`,
    'PrintBK-Counter-Setup.exe',
    'latest.yml',
    'checksums.txt',
    `PrintBK-Counter-Setup-${APP_VERSION}.exe.blockmap`
  ].filter(f => fs.existsSync(path.join(installerDir, f)));

  for (const f of filesToUpload) {
    const fullPath = path.join(installerDir, f);
    const stat = fs.statSync(fullPath);
    console.log(`\n📦 Uploading ${f} (${(stat.size / (1024*1024)).toFixed(2)} MB)...`);
    const startTime = Date.now();

    const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(f)}`;
    // Stream large release binaries with curl (native TLS + automatic retries, avoids Node fetch 120MB buffer/socket resets)
    const curlOut = execFileSync('curl.exe', [
      '-fsSL',
      '--http1.1',
      '--retry', '3',
      '--retry-delay', '3',
      '--max-time', '600',
      '-X', 'POST',
      '-H', `Authorization: Bearer ${token}`,
      '-H', 'Accept: application/vnd.github+json',
      '-H', 'Content-Type: application/octet-stream',
      '-H', 'User-Agent: PrintBK-Uploader',
      '--data-binary', `@${fullPath}`,
      uploadUrl
    ], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });

    const upData = JSON.parse(curlOut);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`✅ Uploaded ${f} in ${elapsed}s (ID: ${upData.id}, Download URL: ${upData.browser_download_url})`);
  }

  console.log('\n======================================================');
  console.log('🎉 ALL RELEASE ASSETS UPLOADED AND ACTIVE ON GITHUB!');
  console.log('======================================================\n');
}

uploadAll().catch(e => {
  console.error('Error:', e.message);
  process.exit(1);
});
