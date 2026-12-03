import React, { useEffect } from 'react';
import { AppRouter } from './app/router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { initShopConfigPolling } from './store/shopConfig';
import { ErrorBoundary } from './components/ui/ErrorBoundary';

const queryClient = new QueryClient();

export default function App() {
  useEffect(() => {
    initShopConfigPolling();
  }, []);

  // Prevent mobile software keyboard from hiding inputs behind fixed bottom docks
  useEffect(() => {
    const isTextField = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
      if (el.tagName === 'INPUT') {
        const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'file', 'range', 'button', 'submit', 'reset', 'color'].includes(t);
      }
      return false;
    };

    let blurTimer: number | null = null;
    const setKeyboardClass = (open: boolean) => {
      document.documentElement.classList.toggle('keyboard-open', open);
    };

    const handleFocusIn = (e: FocusEvent) => {
      if (blurTimer) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      if (isTextField(e.target)) {
        setKeyboardClass(true);
        const targetEl = e.target as HTMLElement;
        setTimeout(() => {
          try {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch (_) {}
        }, 180);
      }
    };

    const handleFocusOut = () => {
      if (blurTimer) window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        if (!isTextField(document.activeElement)) {
          setKeyboardClass(false);
        }
      }, 120);
    };

    const vv = window.visualViewport;
    const initialH = window.innerHeight;
    const handleViewport = () => {
      if (!vv) return;
      const keyboardVisible = (initialH - vv.height > 150) || isTextField(document.activeElement);
      setKeyboardClass(keyboardVisible);
    };

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    vv?.addEventListener('resize', handleViewport);

    return () => {
      if (blurTimer) window.clearTimeout(blurTimer);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      vv?.removeEventListener('resize', handleViewport);
      setKeyboardClass(false);
    };
  }, []);

  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <div className="app" data-screen="entry">
          <AppRouter />
        </div>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
