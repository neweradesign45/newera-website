type EventParams = Record<string, string | number | boolean>;

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
  }
}

/**
 * Safely dispatches a GA4 custom/recommended event without throwing if gtag is blocked or absent.
 */
export function trackEvent(eventName: string, params?: EventParams): void {
  if (typeof window === "undefined" || typeof window.gtag !== "function") {
    return;
  }
  try {
    window.gtag("event", eventName, params ?? {});
  } catch {
    // Analytics must never break user flows
  }
}
