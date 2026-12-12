import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Model the small interface Telegram injects into a mobile WebView. The host's
// signed session must reach the app even if the optional SDK never loads.
function launch(raw: string) {
  const postEvent = vi.fn();
  const reload = vi.fn();
  const elements = {
    headline: { textContent: "" },
    detail: { textContent: "" },
    retry: { hidden: true, onclick: () => {} },
  };
  const events: Record<string, () => void> = {};
  const script = { onload: () => {}, onerror: () => {} };
  const context = {
    URLSearchParams,
    clearTimeout,
    setTimeout,
    location: { hash: "#tgWebAppData=" + encodeURIComponent(raw), reload },
    window: {
      TelegramWebviewProxy: { postEvent },
      addEventListener: (name: string, callback: () => void) => { events[name] = callback; },
    },
    document: {
      getElementById: (key: keyof typeof elements) => elements[key],
      createElement: () => script,
      head: { appendChild: vi.fn() },
    },
  };
  const source = readFileSync("wheel/public/launch.js", "utf8");
  const startup = runInNewContext(source + "\nwheelLaunch", context);
  return { postEvent, reload, elements, events, script, startup };
}

describe("Telegram wheel startup", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("signals ready before window load and keeps the exact signed data with the SDK stalled", async () => {
    const raw = "user=%7B%22first_name%22%3A%22A%2BB%20%26%20C%22%7D&hash=abc";
    const { postEvent, startup, elements, events } = launch(raw);
    expect(postEvent.mock.calls).toEqual([["web_app_ready", '""'], ["web_app_expand", '""']]);
    events.load();
    await expect(startup.session).resolves.toBe(raw);
    startup.finish();
    vi.advanceTimersByTime(9000);
    expect(elements.retry.hidden).toBe(true);
  });

  it("offers a reload if startup stalls and clears it on recovery", () => {
    const { elements, startup, reload } = launch("signed");
    vi.advanceTimersByTime(8000);
    expect(elements.retry.hidden).toBe(false);
    elements.retry.onclick();
    expect(reload).toHaveBeenCalledOnce();
    startup.finish();
    expect(elements.retry.hidden).toBe(true);
  });

  it("exits the loading state if neither the launch hash nor the library is available", async () => {
    const { events, script, startup } = launch("");
    events.load();
    script.onerror();
    await expect(startup.session).resolves.toBeUndefined();
  });

  it("bounds the wait for a restored session on a stalled network", async () => {
    const { startup, events } = launch("");
    events.load();
    vi.advanceTimersByTime(4500);
    await expect(startup.session).resolves.toBeNull();
  });
});
