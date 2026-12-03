import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..', '..');

const notes = `### PrintBK Counter — Official Workstation Setup (Windows 64-bit)

Official desktop counter workstation release for HKBK Campus Print Services. Hardened release (v1.0.0, Updated December 1, 2026).

#### Release Highlights & Verified Fixes
- **Zoho Catalyst Free-Tier Optimization & Ultra-Fast Sync**: Replaced aggressive 250ms–1s background polling loops with monotonic epoch caching, pre-ZCQL HTTP \`304\`/\`204\` short-circuits, 15-minute database write throttling for printer/device heartbeats, \`<5ms\` Counter IPC \`poll_now\` instant wakeup for approved jobs, mutation-triggered \`0ms\` Staff UI refresh, and visibility-aware Student polling with \`0ms\` resume when returning from UPI apps.
- **Simplified Default Print Workflow**: Documents & gallery images default to B&W and 1-1 Single-Sided; **Copies** appears first in settings; Paper size (\`A3\`/\`Legal\`), Orientation, and Image Framing selectors removed for streamlined student and staff experience.
- **Merged B&W Batch Printing with Sheet Boundary Protection**: Multi-file B&W uploads merge cleanly into a single B&W queue batch and combined PDF spool while inserting duplex blank back-page padding between odd-page files so File 2 never prints onto File 1's page or reverse sheet.
- **Guaranteed Multi-Copy Expansion**: Multi-copy jobs pre-expand sheet-aligned pages inside PDF bytes (\`<= 300\` pages) or loop spool dispatch, eliminating Windows printer driver drops that printed only 1 copy.
- **Gallery Image vs PDF Routing Parity & Dynamic Printer Switching**: Gallery images and PDFs both honor selected B&W / Colour mode uniformly, while printer assignments in Staff Settings push immediately over Counter App IPC and \`shop_settings.printer_mapping\` without reverting to stale defaults or overwriting roles on heartbeat.
- **UPI Payment Enable/Disable Synchronization**: Student Checkout dynamically hides UPI and switches to Cash when disabled by Staff, backed by ETag cache-busting on \`/config\` and validation on \`POST /orders\`.
- **Enterprise & Institutional Network Hardening**: Standardized Chromium \`net.fetch\`, system PAC/proxy support, RFC 8305 dual-stack resolution, and clean workstation pairing reset (\`PBK-SETUP-9022\`).

#### Direct Downloads
- **[PrintBK-Counter-Setup.exe](https://github.com/Sameer8549/PrintBK-releases/releases/download/v1.0.0/PrintBK-Counter-Setup.exe)** (100.56 MB)
- **[PrintBK-Counter-Setup-1.0.0.exe](https://github.com/Sameer8549/PrintBK-releases/releases/download/v1.0.0/PrintBK-Counter-Setup-1.0.0.exe)** (100.56 MB)

#### SHA-256 Checksums
\`\`\`
57a9e73f41b6cb8d7a2e6c90edf83ecceb504306c4c92adf2b1c3cb716d11d28  PrintBK-Counter-Setup.exe
57a9e73f41b6cb8d7a2e6c90edf83ecceb504306c4c92adf2b1c3cb716d11d28  PrintBK-Counter-Setup-1.0.0.exe
\`\`\`

#### Windows Verification
\`\`\`powershell
Get-FileHash "$HOME\\Downloads\\PrintBK-Counter-Setup.exe" -Algorithm SHA256
\`\`\`
Expected Hash: \`57a9e73f41b6cb8d7a2e6c90edf83ecceb504306c4c92adf2b1c3cb716d11d28\`
`;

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
const OWNER = 'Sameer8549';
const REPO = 'PrintBK-releases';
const TAG = 'v1.0.0';

async function updateNotes() {
  console.log('Updating local release notes documentation...');
  const pathsToUpdate = [
    path.join(rootDir, 'work', 'release-notes.md'),
    path.join(rootDir, 'PrintBK', 'work', 'release-notes.md')
  ];
  for (const p of pathsToUpdate) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, notes);
    console.log(`  ✓ Updated ${p}`);
  }

  if (!token) {
    console.warn('⚠️ No GitHub token available to update GitHub Release body remotely.');
    return;
  }

  console.log(`Fetching release ${TAG} from ${OWNER}/${REPO}...`);
  const getRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${TAG}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'PrintBK-Release-Updater'
    }
  });

  if (!getRes.ok) {
    throw new Error(`Fetch release failed: ${getRes.status} ${await getRes.text()}`);
  }

  const release = await getRes.json();
  console.log(`Found release ID ${release.id}. Updating release notes body...`);

  const patchRes = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/${release.id}`, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'PrintBK-Release-Updater'
    },
    body: JSON.stringify({
      name: 'PrintBK Counter v1.0.0 (Production Go-Live Hardened)',
      body: notes
    })
  });

  if (!patchRes.ok) {
    throw new Error(`Update release notes failed: ${patchRes.status} ${await patchRes.text()}`);
  }

  const updated = await patchRes.json();
  console.log('✅ GitHub Release body updated successfully!');
  console.log(`   Release URL: ${updated.html_url}`);
}

updateNotes().catch(err => {
  console.error('Error updating release notes:', err.message);
  process.exit(1);
});
