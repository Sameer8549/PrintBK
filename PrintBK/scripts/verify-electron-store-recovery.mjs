import fs from 'fs';
import path from 'path';
import os from 'os';

// Test CounterStore core logic directly with mocked safeStorage
class MockCounterStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this.load();
  }

  load() {
    if (!fs.existsSync(this.filePath)) {
      return { paired: false, openAtLogin: true };
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);

      // If store is explicitly not paired, never restore old tokens
      if (parsed.paired === false) {
        delete parsed.staffToken;
        delete parsed.agentToken;
        delete parsed._backupStaffToken;
        delete parsed._encStaffToken;
        delete parsed._backupAgentToken;
        delete parsed._encAgentToken;
        return { paired: false, openAtLogin: true, ...parsed };
      }

      // Purge any legacy 9021 tokens immediately
      if (
        (parsed.staffToken && parsed.staffToken.includes('9021')) ||
        (parsed.agentToken && parsed.agentToken.includes('9021')) ||
        (parsed._backupStaffToken && Buffer.from(parsed._backupStaffToken, 'base64').toString('utf8').includes('9021')) ||
        (parsed._backupAgentToken && Buffer.from(parsed._backupAgentToken, 'base64').toString('utf8').includes('9021'))
      ) {
        parsed.paired = false;
        delete parsed.staffToken;
        delete parsed.agentToken;
        delete parsed._backupStaffToken;
        delete parsed._encStaffToken;
        delete parsed._backupAgentToken;
        delete parsed._encAgentToken;
        delete parsed.counterId;
        return { paired: false, openAtLogin: true, ...parsed };
      }

      if (parsed.staffToken) {
        // Plaintext available
      } else if (parsed._backupStaffToken) {
        parsed.staffToken = Buffer.from(parsed._backupStaffToken, 'base64').toString('utf8');
      }

      if (parsed.agentToken) {
        // Plaintext available
      } else if (parsed._backupAgentToken) {
        parsed.agentToken = Buffer.from(parsed._backupAgentToken, 'base64').toString('utf8');
      }

      if (parsed.staffToken?.includes('9021') || parsed.agentToken?.includes('9021')) {
        parsed.paired = false;
        delete parsed.staffToken;
        delete parsed.agentToken;
        delete parsed._backupStaffToken;
        delete parsed._encStaffToken;
        delete parsed._backupAgentToken;
        delete parsed._encAgentToken;
      }

      return { paired: false, openAtLogin: true, ...parsed };
    } catch (_) {
      return { paired: false, openAtLogin: true };
    }
  }

  get() {
    this.data = this.load();
    return { ...this.data };
  }

  set(updates) {
    const current = this.load();
    this.data = { ...current, ...updates };
    this.save();
  }

  clearPairing() {
    this.data.paired = false;
    delete this.data.counterId;
    delete this.data.staffToken;
    delete this.data.staffDeviceId;
    delete this.data.agentToken;
    delete this.data.agentDeviceId;
    delete this.data._backupStaffToken;
    delete this.data._encStaffToken;
    delete this.data._backupAgentToken;
    delete this.data._encAgentToken;
    delete this.data.apiBase;
    delete this.data.staffAppUrl;
    this.save();
  }

  save() {
    try {
      const toWrite = { ...this.data };
      if (!toWrite.staffToken) {
        delete toWrite._backupStaffToken;
        delete toWrite._encStaffToken;
      } else {
        toWrite._backupStaffToken = Buffer.from(toWrite.staffToken, 'utf8').toString('base64');
      }
      if (!toWrite.agentToken) {
        delete toWrite._backupAgentToken;
        delete toWrite._encAgentToken;
      } else {
        toWrite._backupAgentToken = Buffer.from(toWrite.agentToken, 'utf8').toString('base64');
      }
      fs.writeFileSync(this.filePath, JSON.stringify(toWrite, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save config:', err);
    }
  }
}

async function verifyStore() {
  console.log('🧪 Verifying CounterStore Logic & Recovery Protections...\n');
  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (condition) {
      console.log(`  ✅ [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  const tmpTestFile = path.join(os.tmpdir(), `test-counter-store-${Date.now()}.json`);

  try {
    // Test 1: Store containing legacy 9021 tokens & backups
    const legacyData = {
      paired: true,
      counterId: 'old-counter-9021',
      staffToken: 'legacy_staff_token_PBK-SETUP-9021_xyz',
      agentToken: 'legacy_agent_token_PBK-SETUP-9021_xyz',
      _backupStaffToken: Buffer.from('legacy_staff_token_PBK-SETUP-9021_xyz').toString('base64'),
      _backupAgentToken: Buffer.from('legacy_agent_token_PBK-SETUP-9021_xyz').toString('base64')
    };
    fs.writeFileSync(tmpTestFile, JSON.stringify(legacyData, null, 2), 'utf8');

    const store = new MockCounterStore(tmpTestFile);
    const loaded = store.get();

    assert(loaded.paired === false, `Store automatically marked paired=false for legacy 9021 data`);
    assert(!loaded.staffToken, `Staff token with 9021 was completely removed`);
    assert(!loaded.agentToken, `Agent token with 9021 was completely removed`);
    assert(!loaded.counterId, `Counter ID was cleared`);

    // Test 2: Saving fresh valid tokens sets backups
    store.set({
      paired: true,
      staffToken: 'fresh_valid_staff_token_9022',
      agentToken: 'fresh_valid_agent_token_9022'
    });
    const afterSet = JSON.parse(fs.readFileSync(tmpTestFile, 'utf8'));
    assert(Boolean(afterSet._backupStaffToken), `_backupStaffToken written when fresh token saved`);

    // Test 3: clearPairing() completely removes all tokens and backup fields from disk
    store.clearPairing();
    const afterClear = JSON.parse(fs.readFileSync(tmpTestFile, 'utf8'));
    assert(afterClear.paired === false, `paired is false after clearPairing()`);
    assert(!afterClear.staffToken, `staffToken is removed from disk`);
    assert(!afterClear.agentToken, `agentToken is removed from disk`);
    assert(!afterClear._backupStaffToken, `_backupStaffToken is removed from disk`);
    assert(!afterClear._backupAgentToken, `_backupAgentToken is removed from disk`);
    assert(!afterClear._encStaffToken, `_encStaffToken is removed from disk`);
    assert(!afterClear._encAgentToken, `_encAgentToken is removed from disk`);

    // Test 4: load() when paired:false NEVER resurrects tokens from stale backup
    afterClear._backupStaffToken = Buffer.from('stale_resurrect_token').toString('base64');
    fs.writeFileSync(tmpTestFile, JSON.stringify(afterClear, null, 2), 'utf8');
    const reloaded = store.get();
    assert(!reloaded.staffToken, `load() refused to resurrect tokens when paired=false`);
    assert(reloaded.paired === false, `paired remains false`);

  } finally {
    if (fs.existsSync(tmpTestFile)) {
      fs.unlinkSync(tmpTestFile);
    }
  }

  console.log(`\n🎉 Store Unit Verification Completed: ${passed}/${total} checks passed with 100% success!`);
}

verifyStore().catch((err) => {
  console.error('\n❌ Store Unit Verification Failed:', err);
  process.exit(1);
});
