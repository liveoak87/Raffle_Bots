import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const script = readFileSync("wheel/public/spin.js", "utf8");
const { spinTurns, passedPegs } = runInNewContext(script + "\n({spinTurns, passedPegs})");

describe("live wheel motion", () => {
  it("starts above five turns per second and slows continuously onto each selected center", () => {
    for (const center of [0, 0.06, 0.25, 0.49999, 0.5, 0.74, 0.99]) {
      let previous = 0;
      let speed = Infinity;
      let worstIncrease = 0;
      for (let i = 1; i <= 650; i++) {
        const t = i / 650;
        const angle = spinTurns(t, i < 290 ? undefined : center);
        const rate = (angle - previous) * 100;
        if (i === 1) expect(rate).toBeGreaterThan(5);
        if (i === 390) expect(angle).toBe(spinTurns(t, undefined));
        worstIncrease = Math.max(worstIncrease, rate - speed, -rate);
        speed = rate;
        previous = angle;
      }
      expect(worstIncrease).toBeLessThan(0.00001);
      expect(speed).toBeLessThan(0.02);
      expect(previous + center).toBeCloseTo(Math.round(previous + center), 9);
      expect(spinTurns(1.3, center)).toEqual(previous);
    }
  });

  it("follows the actual slice boundaries even with uneven weights and skipped frames", () => {
    const pegs = [0.1, 0.2, 0.8, 0.9];
    expect([0, 0.15, 0.2, 0.76, 0.81, 1.4, 2.05].map((t) => passedPegs(t, pegs))).toEqual([
      0, 1, 2, 2, 3, 6, 8,
    ]);
  });

  it("creates one reusable click sample, limits burst volume and honors the local mute control", () => {
    const start = vi.fn();
    let time = 0;
    const sample = new Float32Array(1632);
    class AudioContext {
      state = "running";
      sampleRate = 48000;
      get currentTime() {
        return time;
      }
      createBuffer() {
        return { getChannelData: () => sample };
      }
      createBufferSource() {
        return { connect: vi.fn(), start };
      }
    }
    const toggle = { setAttribute: vi.fn(), onclick: () => {} };
    const unlock = { hidden: false, onclick: () => {} };
    const create = runInNewContext(script + "\ncreateWheelSound", {
      window: { AudioContext },
      document: { hidden: false },
    });
    const sound = create(toggle, unlock);
    sound.show(true);
    expect(unlock.hidden).toBe(false);
    unlock.onclick();
    expect(unlock.hidden).toBe(true);
    expect(sample.some((x) => Math.abs(x) > 0.1)).toBe(true);
    expect(Math.abs(sample[sample.length - 1])).toBeLessThan(0.002);
    time = 0.01;
    sound.click();
    expect(start).toHaveBeenCalledTimes(1);
    time = 0.05;
    sound.click();
    expect(start).toHaveBeenCalledTimes(2);
    toggle.onclick();
    time = 0.1;
    sound.click();
    expect(start).toHaveBeenCalledTimes(2);
    toggle.onclick();
    expect(start).toHaveBeenCalledTimes(3);
  });
});
