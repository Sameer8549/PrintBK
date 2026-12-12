import { contextBridge, ipcRenderer } from 'electron';

// Synchronously sync credentials to localStorage before web page scripts execute
try {
  const creds = ipcRenderer.sendSync('counter:get-credentials-sync');
  if (creds && creds.paired && creds.staffToken && !creds.staffToken.includes('9021')) {
    window.localStorage.setItem('printbk_staff_token', creds.staffToken);
    if (creds.staffDeviceId) {
      window.localStorage.setItem('printbk_staff_device_id', creds.staffDeviceId);
    }
    if (creds.counterId) {
      window.localStorage.setItem('printbk_counter_id', creds.counterId);
    }
    window.localStorage.setItem('printbk-paired', 'true');
  } else {
    window.localStorage.removeItem('printbk_staff_token');
    window.localStorage.removeItem('printbk_staff_device_id');
    window.localStorage.removeItem('printbk_counter_id');
    window.localStorage.removeItem('printbk-paired');
  }
} catch (_) {}

// Minimal, whitelisted IPC interface exposed to the renderer
contextBridge.exposeInMainWorld('printbkCounter', {
  isCounterApp: true,
  version: (() => {
    try { return ipcRenderer.sendSync('counter:get-version-sync') || '1.0.9'; } catch { return '1.0.9'; }
  })(),
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('counter:get-version'),
  getAgentStatus: (): Promise<string> => ipcRenderer.invoke('counter:get-agent-status'),
  getDiscoveredPrinters: (): Promise<any[]> => ipcRenderer.invoke('counter:get-printers'),
  getLocalPrintersConfig: (): Promise<{
    bw: string;
    bw_small: string;
    colour: string;
    colour_small: string;
    photo: string;
    photo_bw: string;
    passport_photo: string;
    staffDeviceId: string;
    agentDeviceId: string;
    deviceLabel: string;
  }> => ipcRenderer.invoke('counter:get-local-printers'),
  updatePrinters: (printers: { bw?: string; bw_small?: string; colour?: string; colour_small?: string; photo?: string; photo_bw?: string; passport_photo?: string }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('counter:update-printers', printers),
  addIpPrinter: (payload: { name: string; role?: 'bw' | 'bw_small' | 'colour' | 'colour_small' | 'photo' | 'photo_bw' | 'passport_photo' | 'both'; ip: string; port?: number; protocol?: 'raw' | 'lpr' }): Promise<{ ok: boolean; error?: string; name?: string; ip?: string; port?: number }> =>
    ipcRenderer.invoke('counter:add-ip-printer', payload),
  wakeAgent: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('counter:wake-agent'),
  openWindowsPrinterSettings: (): Promise<void> => ipcRenderer.invoke('counter:open-printer-settings'),
  openExternalDocument: (payload: { name?: string; base64?: string; filePath?: string; url?: string }): Promise<{ ok: boolean; error?: string; path?: string }> =>
    ipcRenderer.invoke('counter:open-external-document', payload),
  triggerTestPrint: (role: 'bw' | 'bw_small' | 'colour' | 'colour_small' | 'photo' | 'photo_bw' | 'passport_photo', specificPrinter?: string): Promise<{ success: boolean; message?: string }> =>
    ipcRenderer.invoke('counter:test-print', role, specificPrinter),
  pairWorkstation: (setupCode: string, label?: string, serverUrl?: string): Promise<{ ok: boolean; error?: string; serverBase?: string }> =>
    ipcRenderer.invoke('counter:pair', { setupCode, label, serverUrl }),
  invalidateCredentials: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('counter:invalidate-credentials'),
  getServerConfig: (): Promise<{ apiBase: string; staffAppUrl: string; environment: string }> =>
    ipcRenderer.invoke('counter:get-server-config'),
  getHealth: (): Promise<any> => ipcRenderer.invoke('counter:get-health'),
  repairInstallation: (): Promise<{ ok: boolean; message: string }> => ipcRenderer.invoke('counter:repair'),
  reloadStaffApp: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('counter:reload-staff'),
  checkForUpdates: (opts?: { silent?: boolean }): Promise<any> =>
    ipcRenderer.invoke('counter:check-update', opts),
  getUpdateState: (): Promise<any> =>
    ipcRenderer.invoke('counter:get-update-state'),
  downloadUpdate: (): Promise<any> =>
    ipcRenderer.invoke('counter:download-update'),
  installUpdate: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('counter:install-update'),
  onUpdateStatus: (callback: (state: any) => void) => {
    const handler = (_event: any, state: any) => callback(state);
    ipcRenderer.on('counter:update-status', handler);
    return () => ipcRenderer.removeListener('counter:update-status', handler);
  },
  finishWizard: (config: any): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('counter:finish-wizard', config),
  getNetworkDiagnostics: (): Promise<any> =>
    ipcRenderer.invoke('counter:get-network-diagnostics'),
  testNetworkConnectivity: (targetUrl?: string): Promise<any> =>
    ipcRenderer.invoke('counter:test-connectivity', targetUrl),
  openCaptivePortal: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('counter:open-captive-portal'),
  openWindowsNetworkSettings: (): Promise<void> =>
    ipcRenderer.invoke('counter:open-network-settings'),
  submitProxyAuth: (requestId: string, username: string, password: string): Promise<void> =>
    ipcRenderer.invoke('counter:proxy-auth-submit', { requestId, username, password }),
  cancelProxyAuth: (requestId: string): Promise<void> =>
    ipcRenderer.invoke('counter:proxy-auth-cancel', { requestId }),
  getStaffTokenSync: (): string | null => {
    try {
      const creds = ipcRenderer.sendSync('counter:get-credentials-sync');
      if (!creds || !creds.paired || !creds.staffToken || creds.staffToken.includes('9021')) {
        return null;
      }
      return creds.staffToken || null;
    } catch {
      return null;
    }
  },
  onAgentStatusChange: (callback: (status: string) => void) => {
    const handler = (_event: any, status: string) => callback(status);
    ipcRenderer.on('agent:status', handler);
    return () => ipcRenderer.removeListener('agent:status', handler);
  },
  onNetworkDiagnostic: (callback: (diag: any) => void) => {
    const handler = (_event: any, diag: any) => callback(diag);
    ipcRenderer.on('network:diagnostic', handler);
    return () => ipcRenderer.removeListener('network:diagnostic', handler);
  }
});
