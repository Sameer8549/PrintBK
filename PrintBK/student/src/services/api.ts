import { Basket, ShopConfig, OrderStatus, OrderItem, defaultShopConfig } from '@printbk/shared';
import { useHistory } from '../store/basket';

const API_BASE = import.meta.env.VITE_API_URL || '/server/api';

export function getDeviceId(): string {
  try {
    let id = localStorage.getItem('printbk_device_id');
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem('printbk_device_id', id);
    }
    return id;
  } catch {
    return 'anon_device';
  }
}

export interface CreateOrderResponse {
  orderId: string;
  orderNumber: number;
  status: OrderStatus;
  breakdown: any;
  pickupCode?: string | null;
  accessToken: string;
  items?: OrderItem[];
}

const CACHED_CONFIG_KEY = 'printbk_cached_shop_config_v1';

async function resilientFetch(
  url: string,
  options: RequestInit = {},
  { timeoutMs = 20000, retries = 3 }: { timeoutMs?: number; retries?: number } = {}
): Promise<Response> {
  let lastErr: any = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const backoff = Math.min(600 * Math.pow(1.6, attempt - 1), 3500);
      await new Promise(r => setTimeout(r, backoff));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: options.signal || controller.signal
      });
      if (res.status >= 500 && attempt < retries) {
        continue;
      }
      return res;
    } catch (err: any) {
      lastErr = err;
      if (options.signal?.aborted) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Network connection slow or unavailable. Please retry.');
}

export const api = {
  async getConfig(): Promise<ShopConfig & { paymentMethods?: { cash: boolean; upi: boolean } }> {
    try {
      const res = await resilientFetch(`${API_BASE}/config`, {}, { timeoutMs: 12000, retries: 2 });
      if (res.ok) {
        const data = await res.json();
        try { localStorage.setItem(CACHED_CONFIG_KEY, JSON.stringify(data)); } catch (_) {}
        return data;
      }
    } catch (err) {
      console.warn('Failed to fetch config cleanly, trying cached shop config:', err);
    }
    try {
      const cached = localStorage.getItem(CACHED_CONFIG_KEY);
      if (cached) return JSON.parse(cached);
    } catch (_) {}
    return defaultShopConfig;
  },

  async uploadFile(
    file: File,
    onProgress?: (percent: number) => void,
    maxRetries = 4
  ): Promise<{ cloudId: string }> {
    let lastError: any = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        const delay = Math.min(800 * Math.pow(1.6, attempt - 1), 4000);
        await new Promise(r => setTimeout(r, delay));
      }
      try {
        const result = await new Promise<{ cloudId: string }>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `${API_BASE}/upload`, true);
          xhr.timeout = 75000; // 75s timeout for large files on low-bandwidth campus networks

          if (xhr.upload && onProgress) {
            xhr.upload.onprogress = (e) => {
              if (e.lengthComputable && e.total > 0) {
                const percent = Math.min(100, Math.round((e.loaded / e.total) * 100));
                onProgress(percent);
              }
            };
          }

          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              try {
                const parsed = JSON.parse(xhr.responseText);
                if (parsed?.cloudId) {
                  if (onProgress) onProgress(100);
                  resolve(parsed);
                } else {
                  reject(new Error(parsed?.error || 'Invalid upload response from server'));
                }
              } catch (e) {
                reject(new Error('Failed to parse upload response'));
              }
            } else {
              let msg = 'Failed to upload file';
              try {
                const err = JSON.parse(xhr.responseText);
                if (err.error) msg = err.error;
              } catch (_) {}
              reject(new Error(msg));
            }
          };

          xhr.onerror = () => reject(new Error('Network connection error during file upload'));
          xhr.ontimeout = () => reject(new Error('Upload timed out due to slow connection'));

          const formData = new FormData();
          formData.append('file', file);
          xhr.send(formData);
        });

        return result;
      } catch (err: any) {
        lastError = err;
        console.warn(`[Upload] Attempt ${attempt + 1}/${maxRetries + 1} failed for ${file.name}:`, err.message);
      }
    }
    throw lastError || new Error(`Failed to upload ${file.name} after multiple attempts`);
  },

  async createOrder(basket: Basket & { payment?: string; expectedTotal?: number; settingsVersion?: number; phone?: string }): Promise<CreateOrderResponse> {
    const res = await resilientFetch(`${API_BASE}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': getDeviceId()
      },
      body: JSON.stringify(basket),
    }, { timeoutMs: 25000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const errorObj = new Error(err.error || 'Failed to create order');
      Object.assign(errorObj, err);
      throw errorObj;
    }
    return res.json();
  },

  async getOrder(orderId: string, token?: string): Promise<any> {
    const headers: Record<string, string> = {
      'X-Device-Id': getDeviceId()
    };
    if (token) {
      headers['X-Order-Token'] = token;
    }
    const res = await resilientFetch(`${API_BASE}/orders/${orderId}`, { headers }, { timeoutMs: 15000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to fetch order');
    }
    return res.json();
  },

  async deleteFiles(orderId: string, token?: string): Promise<{ ok: boolean; deletedAt: number }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Device-Id': getDeviceId()
    };
    let effectiveToken = token;
    if (!effectiveToken) {
      try {
        const historyOrders = useHistory.getState().orders;
        const matchMem = historyOrders.find((o: any) => o.id === orderId);
        if (matchMem?.accessToken) effectiveToken = matchMem.accessToken;

        if (!effectiveToken) {
          for (const key of ['printbk-history-v1', 'printbk_history', 'printbk-basket-v4']) {
            const stored = localStorage.getItem(key);
            if (stored) {
              const parsed = JSON.parse(stored);
              const orders = parsed?.state?.orders || parsed?.orders || (Array.isArray(parsed) ? parsed : []);
              const match = orders.find((o: any) => o.id === orderId);
              if (match?.accessToken) {
                effectiveToken = match.accessToken;
                break;
              }
            }
          }
        }
      } catch (_) {}
    }
    if (effectiveToken) {
      headers['X-Order-Token'] = effectiveToken;
    }
    const res = await resilientFetch(`${API_BASE}/orders/${orderId}/delete-files`, {
      method: 'POST',
      headers,
    }, { timeoutMs: 15000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to delete files');
    }
    return res.json();
  },

  async chooseCash(orderId: string, token?: string): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Device-Id': getDeviceId()
    };
    if (token) headers['X-Order-Token'] = token;
    const res = await resilientFetch(`${API_BASE}/orders/${orderId}/choose-cash`, {
      method: 'POST',
      headers
    }, { timeoutMs: 18000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to select cash payment');
    }
    return res.json();
  },

  async startUpi(orderId: string, token?: string): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Device-Id': getDeviceId()
    };
    if (token) headers['X-Order-Token'] = token;
    const res = await resilientFetch(`${API_BASE}/orders/${orderId}/start-upi`, {
      method: 'POST',
      headers
    }, { timeoutMs: 18000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to initiate UPI payment');
    }
    return res.json();
  },

  async upiReturn(orderId: string, token?: string, utr?: string): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Device-Id': getDeviceId()
    };
    if (token) headers['X-Order-Token'] = token;
    const res = await resilientFetch(`${API_BASE}/orders/${orderId}/upi-return`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ utr })
    }, { timeoutMs: 18000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to claim UPI payment');
    }
    return res.json();
  },

  async createCheckout(payload: {
    orderId?: string;
    files?: any[];
    services?: any[];
    rush?: boolean;
    phone?: string;
    userId?: string;
    customerEmail?: string;
  }): Promise<{
    orderId: string;
    orderNumber?: number;
    baseAmount: number;
    payableAmount: number;
    qrCodeData: string;
    upiIntentUrl: string;
    merchantUpiId: string;
    payeeName: string;
    expiresAt: string;
    status: string;
    accessToken?: string;
  }> {
    const res = await resilientFetch(`${API_BASE}/checkout/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': getDeviceId()
      },
      body: JSON.stringify(payload)
    }, { timeoutMs: 22000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to create UPILerify checkout session');
    }
    return res.json();
  },

  async getCheckoutStatus(orderId: string): Promise<{
    orderId: string;
    orderNumber: number | null;
    status: 'PENDING' | 'UNDER_REVIEW' | 'PAID' | 'EXPIRED';
    fulfillmentStatus: string;
    baseAmount: number;
    payableAmount: number;
    qrCodeData?: string;
    upiIntentUrl?: string;
    merchantUpiId?: string;
    payeeName?: string;
    utrNumber?: string;
    expiresAt: string;
    pickupCode?: string | null;
  }> {
    const res = await resilientFetch(`${API_BASE}/checkout/status/${orderId}`, {
      headers: {
        'X-Device-Id': getDeviceId()
      }
    }, { timeoutMs: 12000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to fetch checkout status');
    }
    return res.json();
  },

  async submitManualUtr(orderId: string, utrNumber: string): Promise<{
    success: boolean;
    status: string;
    orderId: string;
    utrNumber: string;
    redirectUrl: string;
  }> {
    const res = await resilientFetch(`${API_BASE}/checkout/manual-utr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': getDeviceId()
      },
      body: JSON.stringify({ orderId, utrNumber })
    }, { timeoutMs: 20000, retries: 2 });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to submit 12-digit UTR');
    }
    return res.json();
  },
};
