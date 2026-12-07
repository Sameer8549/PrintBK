import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const envArg = args.find(a => a.startsWith('--env='));
const targetEnv = envArg ? envArg.split('=')[1] : 'prod';

console.log(`[Build] Building PrintBK Counter (${targetEnv})...`);

// 1. Compile TypeScript
console.log('[Build] Step 1: Compiling TypeScript...');
try {
  execSync('npx tsc', { stdio: 'inherit' });
} catch (e) {
  console.error('[Build] TypeScript compilation failed');
  process.exit(1);
}

// 2. Ensure dist directories exist
const distDir = path.resolve('dist');
const uiDist = path.join(distDir, 'ui');
const configDist = path.join(distDir, 'config');
const publicDist = path.join(distDir, 'public');
const binDist = path.join(distDir, 'bin');

// Clean temporary win-unpacked folder and stale setup installers inside dist/installer if present
const installerDist = path.join(distDir, 'installer');
if (fs.existsSync(installerDist)) {
  for (const entry of fs.readdirSync(installerDist)) {
    const full = path.join(installerDist, entry);
    if (entry === 'win-unpacked' || entry.startsWith('PrintBK-Counter-Setup-')) {
      try { fs.rmSync(full, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

[uiDist, configDist, publicDist, binDist].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// 3. Copy UI HTML files
console.log('[Build] Step 2: Copying UI templates...');
const uiSrc = path.resolve('src/ui');
if (fs.existsSync(uiSrc)) {
  fs.readdirSync(uiSrc).forEach(f => {
    if (f.endsWith('.html')) {
      fs.copyFileSync(path.join(uiSrc, f), path.join(uiDist, f));
    }
  });
}

// 4. Copy Config file for target environment
console.log(`[Build] Step 3: Copying configurations (active: ${targetEnv})...`);
['prod.json', 'dev.json'].forEach(cfg => {
  const cfgPath = path.resolve(`config/${cfg}`);
  if (fs.existsSync(cfgPath)) {
    fs.copyFileSync(cfgPath, path.join(configDist, cfg));
  }
});
const activeSrc = path.resolve(`config/${targetEnv}.json`);
if (fs.existsSync(activeSrc)) {
  fs.copyFileSync(activeSrc, path.join(configDist, 'active.json'));
}

// 5. Copy Public assets
console.log('[Build] Step 4: Copying icons and public assets...');
const publicSrc = path.resolve('public');
if (fs.existsSync(publicSrc)) {
  fs.readdirSync(publicSrc).forEach(f => {
    fs.copyFileSync(path.join(publicSrc, f), path.join(publicDist, f));
  });
}

// 6. Copy Binaries (SumatraPDF & PrintBKSpooler)
console.log('[Build] Step 5: Bundling SumatraPDF and PrintBKSpooler binaries...');
const binSrc = path.resolve('bin');
if (fs.existsSync(binSrc)) {
  fs.readdirSync(binSrc).forEach(f => {
    fs.copyFileSync(path.join(binSrc, f), path.join(binDist, f));
  });
}

// 6b. Bundle dereferenced mupdf ESM + WASM outside app.asar so native ESM import works in packaged builds
console.log('[Build] Step 5b: Bundling mupdf WASM renderer into dist/mupdf...');
const mupdfLinkCandidates = [
  path.resolve('node_modules/mupdf'),
  path.resolve('../agent/node_modules/mupdf'),
  path.resolve('../node_modules/mupdf')
];
const mupdfSrcRaw = mupdfLinkCandidates.find(p => fs.existsSync(p));
if (!mupdfSrcRaw) {
  throw new Error('Could not locate mupdf package for desktop bundle');
}
const mupdfSrcDir = fs.realpathSync(mupdfSrcRaw);
const mupdfTargetDir = path.join(distDir, 'mupdf');
if (fs.existsSync(mupdfTargetDir)) fs.rmSync(mupdfTargetDir, { recursive: true, force: true });
fs.cpSync(mupdfSrcDir, mupdfTargetDir, { recursive: true, dereference: true });
if (!fs.existsSync(path.join(mupdfTargetDir, 'dist', 'mupdf.js'))) {
  throw new Error(`mupdf bundle missing dist/mupdf.js inside ${mupdfTargetDir}`);
}

// 7. Copy agent daemon bundle into dist/bundled-agent
console.log('[Build] Step 6: Bundling print agent daemon...');
const agentSrc = path.resolve('../agent/dist');
const agentTarget = path.join(distDir, 'bundled-agent');
if (fs.existsSync(agentSrc)) {
  if (!fs.existsSync(agentTarget)) fs.mkdirSync(agentTarget, { recursive: true });
  fs.cpSync(agentSrc, agentTarget, { recursive: true });
}

// 8. Copy root agent.js launcher into dist/agent.js
const rootAgentJs = path.resolve('agent.js');
if (fs.existsSync(rootAgentJs)) {
  fs.copyFileSync(rootAgentJs, path.join(distDir, 'agent.js'));
}

console.log('[Build] SUCCESS: PrintBK Counter desktop build assembled in dist/!');
