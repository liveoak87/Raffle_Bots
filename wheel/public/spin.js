"use strict";

// Position is measured in turns. Everyone shares the same launch curve. At
// 60% the target has arrived, and we match both angle and speed onto a
// shorter or longer coast that stops exactly at the selected slice's center.
function spinTurns(progress, center) {
  const t = Math.max(0, Math.min(1, progress));
  const handoff = 0.6;
  const turns = 15;
  const power = 2.5;
  if (t <= handoff || center == null) return turns * (1 - (1 - t) ** power);
  const left = turns * (1 - handoff) ** power;
  const stop = turns + Math.round(center) - center;
  const distance = stop - (turns - left);
  const coast = (power * left) / distance;
  return stop - distance * ((1 - t) / (1 - handoff)) ** coast;
}

// Sorted crossing positions are measured in the direction of rotation. Using
// a running count handles unequal referral weights and skipped animation frames.
function passedPegs(turn, pegs) {
  const whole = Math.floor(turn);
  const fraction = turn - whole;
  let lo = 0,
    hi = pegs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pegs[mid] <= fraction) lo = mid + 1;
    else hi = mid;
  }
  return whole * pegs.length + lo;
}

// The bot's MP4 renderer and the live Mini App share exactly the same motion.
if (typeof module !== "undefined" && module.exports) module.exports = { spinTurns, passedPegs };

function createWheelSound(toggle, unlock) {
  const Context = window.AudioContext || window.webkitAudioContext;
  let audio,
    sample,
    muted = false,
    watching = false,
    lastTime = -Infinity;
  try {
    muted = localStorage.getItem("wheel-muted") === "1";
  } catch {}
  function update() {
    toggle.hidden = !Context;
    toggle.setAttribute("aria-pressed", String(!muted));
    toggle.title = muted ? "Turn on wheel sound" : "Mute wheel sound";
    unlock.hidden = !Context || !watching || muted || audio?.state === "running";
  }

  // A short wooden click with two damped resonances. Reuse one mono buffer
  // for the entire draw without fetching files or starting a timer per peg.
  function makeClick(ctx) {
    const buffer = ctx.createBuffer(1, Math.ceil(0.034 * ctx.sampleRate), ctx.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const t = i / ctx.sampleRate;
      const tone = Math.sin(2 * Math.PI * 1170 * t) + 0.6 * Math.sin(2 * Math.PI * 2680 * t);
      const hit = (Math.random() - 0.5) * Math.exp(-850 * t);
      samples[i] = (0.25 * tone * Math.exp(-180 * t) + 0.45 * hit) * Math.min(1, t * 5000);
    }
    return buffer;
  }
  function enable() {
    if (!Context || muted) return;
    try {
      if (!audio) {
        audio = new Context();
        audio.onstatechange = update;
        sample = makeClick(audio);
      }
      if (audio.state !== "running") audio.resume().catch(update);
    } catch {
      /* Sound is optional in Telegram WebViews. */
    }
    update();
  }
  function click() {
    if (muted || !sample || audio.state !== "running" || document.hidden) return;
    const time = audio.currentTime;
    if (time - lastTime < 0.032) return;
    lastTime = time;
    const source = audio.createBufferSource();
    source.buffer = sample;
    source.connect(audio.destination);
    source.start();
  }
  toggle.onclick = () => {
    muted = !muted;
    try {
      localStorage.setItem("wheel-muted", muted ? "1" : "0");
    } catch {}
    if (!muted) {
      enable();
      click();
    }
    update();
  };
  unlock.onclick = () => {
    enable();
    click();
  };
  return {
    enable,
    click,
    show(isWatching) {
      watching = isWatching;
      update();
    },
  };
}
