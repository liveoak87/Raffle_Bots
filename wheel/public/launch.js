"use strict";

// Signal Telegram as soon as the shell exists. Nothing below requires a network
// round trip to telegram.org, a canvas context, or a successful API request.
const wheelLaunch = (() => {
  const byId = id => document.getElementById(id);
  const retry = byId("retry");
  retry.onclick = () => location.reload();
  const timeout = setTimeout(() => {
    byId("headline").textContent = "Still connecting";
    byId("detail").textContent = "You can retry without starting another draw.";
    retry.hidden = false;
  }, 8000);

  function signal(eventType) {
    try {
      if (window.TelegramWebviewProxy) {
        window.TelegramWebviewProxy.postEvent(eventType, JSON.stringify(""));
      } else if (window.parent !== window) {
        window.parent.postMessage(JSON.stringify({eventType, eventData: ""}), "https://web.telegram.org");
      }
    } catch {
      // Some clients finish installing the bridge later. The SDK retries below.
    }
  }
  signal("web_app_ready");
  signal("web_app_expand");

  const launch = new URLSearchParams(location.hash.slice(1));
  const raw = launch.get("tgWebAppData");
  const sdk = new Promise(resolve => {
    // The official SDK supplies theme changes, haptics, and restored sessions.
    // Load it after the first document has finished so it cannot block WebView load.
    const load = () => {
      const script = document.createElement("script");
      script.src = "https://telegram.org/js/telegram-web-app.js?65";
      script.async = true;
      script.onerror = () => resolve(null);
      script.onload = () => {
        const app = window.Telegram?.WebApp;
        resolve(app);
        if (!app) return;
        app.ready();
        app.expand();
        const theme = () => { document.documentElement.style.colorScheme = app.colorScheme; };
        theme();
        app.onEvent("themeChanged", theme);
        if (app.isVersionAtLeast?.("8.0")) {
          const visibility = () => window.dispatchEvent(new Event("wheelvisibility"));
          app.onEvent("activated", visibility);
          app.onEvent("deactivated", visibility);
          if (app.isActive === false) visibility();
        }
      };
      document.head.appendChild(script);
    };
    window.addEventListener("load", load, {once:true});
  });
  const session = raw ? Promise.resolve(raw) : Promise.race([
    sdk.then(app => app?.initData),
    new Promise(resolve => setTimeout(() => resolve(null), 4500))
  ]);
  return {
    session,
    finish() {
      clearTimeout(timeout);
      retry.hidden = true;
    }
  };
})();
