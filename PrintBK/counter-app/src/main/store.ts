import fs from 'fs';
import path from 'path';
import os from 'os';
import { safeStorage } from 'electron';

export interface CounterStoreData {
  paired: boolean;
  apiBase?: string;
  staffAppUrl?: string;
  counterId?: string;
  deviceLabel?: string;
  staffToken?: string;
  staffDeviceId?: string;
  agentToken?: string;
  agentDeviceId?: string;
  bwPrinter?: string;
  bwSmallPrinter?: string;
  colourPrinter?: string;
  colourSmallPrinter?: string;
  photoPrinter?: string;
  photoBwPrinter?: string;
  passportPhotoPrinter?: string;
  openAtLogin?: boolean;
  windowBounds?: {
    width: number;
    height: number;
    x?: number;
    y?: number;
    isMaximized?: boolean;
  };
}

export class CounterStore {
  private filePath: string;
  private data: CounterStoreData;

  constructor() {
    const baseDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const appDir = path.join(baseDir, 'PrintBK');
    if (!fs.existsSync(appDir)) {
      try {
        fs.mkdirSync(appDir, { recursive: true });
      } catch (_) {}
    }
    this.filePath = path.join(appDir, 'counter-store.json');
    this.data = this.load();
  }

  private load(): CounterStoreData {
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

      // 1. Recover tokens from plaintext if preserved
      if (parsed.staffToken) {
        // Plaintext available
      } else if (parsed._encStaffToken && safeStorage?.isEncryptionAvailable()) {
        try {
          const buf = Buffer.from(parsed._encStaffToken, 'base64');
          parsed.staffToken = safeStorage.decryptString(buf);
        } catch (_) {}
      }
      if (!parsed.staffToken && parsed._backupStaffToken) {
        try {
          parsed.staffToken = Buffer.from(parsed._backupStaffToken, 'base64').toString('utf8');
        } catch (_) {}
      }

      if (parsed.agentToken) {
        // Plaintext available
      } else if (parsed._encAgentToken && safeStorage?.isEncryptionAvailable()) {
        try {
          const buf = Buffer.from(parsed._encAgentToken, 'base64');
          parsed.agentToken = safeStorage.decryptString(buf);
        } catch (_) {}
      }
      if (!parsed.agentToken && parsed._backupAgentToken) {
        try {
          parsed.agentToken = Buffer.from(parsed._backupAgentToken, 'base64').toString('utf8');
        } catch (_) {}
      }

      // Sanity check recovered tokens for legacy 9021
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

  public get(): CounterStoreData {
    this.data = this.load();
    return { ...this.data };
  }

  public set(updates: Partial<CounterStoreData>): void {
    const current = this.load();
    this.data = { ...current, ...updates };
    this.save();
  }

  public clearPairing(): void {
    this.data.paired = false;
    delete this.data.counterId;
    delete this.data.staffToken;
    delete this.data.staffDeviceId;
    delete this.data.agentToken;
    delete this.data.agentDeviceId;
    delete (this.data as any)._backupStaffToken;
    delete (this.data as any)._encStaffToken;
    delete (this.data as any)._backupAgentToken;
    delete (this.data as any)._encAgentToken;
    delete this.data.apiBase;
    delete this.data.staffAppUrl;
    this.save();
    try {
      const baseDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      const agentCfg = path.join(baseDir, 'PrintBK', 'agent-config.json');
      if (fs.existsSync(agentCfg)) {
        fs.unlinkSync(agentCfg);
      }
    } catch (_) {}
  }

  private save(): void {
    try {
      const toWrite: any = { ...this.data };

      // Clean up backup/enc fields if tokens are not present
      if (!toWrite.staffToken) {
        delete toWrite._backupStaffToken;
        delete toWrite._encStaffToken;
      } else {
        toWrite._backupStaffToken = Buffer.from(toWrite.staffToken, 'utf8').toString('base64');
        if (safeStorage?.isEncryptionAvailable()) {
          try {
            toWrite._encStaffToken = safeStorage.encryptString(toWrite.staffToken).toString('base64');
          } catch (_) {}
        }
      }

      if (!toWrite.agentToken) {
        delete toWrite._backupAgentToken;
        delete toWrite._encAgentToken;
      } else {
        toWrite._backupAgentToken = Buffer.from(toWrite.agentToken, 'utf8').toString('base64');
        if (safeStorage?.isEncryptionAvailable()) {
          try {
            toWrite._encAgentToken = safeStorage.encryptString(toWrite.agentToken).toString('base64');
          } catch (_) {}
        }
      }

      fs.writeFileSync(this.filePath, JSON.stringify(toWrite, null, 2), 'utf8');
    } catch (err) {
      console.error('[CounterStore] Failed to save config:', err);
    }
  }
}
