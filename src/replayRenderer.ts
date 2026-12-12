// This module runs only in a short-lived child process. It receives a
// snapshot via stdin, never a bot token, database or network connection.
import { createCanvas, type SKRSContext2D as Context } from "@napi-rs/canvas";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ReplayScene } from "./wheelReplay";

const { spinTurns, passedPegs } = require("../wheel/public/spin.js") as {
  spinTurns: (progress: number, center: number) => number;
  passedPegs: (turn: number, pegs: number[]) => number;
};

const WIDTH = 720,
  HEIGHT = 900,
  X = 360,
  Y = 433,
  R = 275;
const FPS = 30,
  RATE = 48000,
  LEAD = 1,
  HOLD = 2.5,
  TAU = Math.PI * 2;
const colors = ["#2048bc", "#8721b6", "#037b87", "#bd2548", "#c66a0e", "#3634bb", "#087966", "#ad2579"];
const confetti = ["#ffd166", "#73ebff", "#ff6482", "#fff5ce", "#b185ff"];
const font = '"Noto Sans", "DejaVu Sans", "Arial", sans-serif';

function circle(ctx: Context, x: number, y: number, r: number, fill: Context["fillStyle"]) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fillStyle = fill;
  ctx.fill();
}
function gold(ctx: Context, y: number, h: number) {
  const g = ctx.createLinearGradient(0, y, 0, y + h);
  ["#fff7bd", "#fabb47", "#ba610e", "#f3a728", "#fff1a3"].forEach((c, i) => g.addColorStop(i / 4, c));
  return g;
}
function label(
  ctx: Context,
  value: string,
  x: number,
  y: number,
  size: number,
  width: number,
  color: string,
  min = 20,
) {
  const s = Array.from(value.replace(/[\r\n\t]/g, " ").trim());
  ctx.font = "bold " + size + "px " + font;
  const len = ctx.measureText(s.join("")).width;
  if (len > width) ctx.font = "bold " + Math.max(min, Math.floor((size * width) / len)) + "px " + font;
  let text = s.join("");
  while (s.length > 1 && ctx.measureText(text).width > width) {
    s.pop();
    text = s.join("") + "…";
  }
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = color;
  ctx.fillText(text, x, y, width);
}
function star(ctx: Context, x: number, y: number, r: number, n = 5) {
  ctx.beginPath();
  for (let i = 0; i < n * 2; i++) {
    const a = (Math.PI * i) / n - Math.PI / 2;
    const length = i % 2 === 0 ? r : r * (n === 4 ? 0.22 : 0.48);
    ctx.lineTo(x + length * Math.cos(a), y + length * Math.sin(a));
  }
  ctx.closePath();
  ctx.fill();
}
function stage(scene: ReplayScene) {
  const image = createCanvas(WIDTH, HEIGHT);
  const ctx = image.getContext("2d");
  const bg = ctx.createRadialGradient(X, Y, 0, X, Y, 536);
  bg.addColorStop(0, "#5430ad");
  bg.addColorStop(0.55, "#301773");
  bg.addColorStop(0.82, "#101442");
  bg.addColorStop(1, "#060923");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(X + side * 332, Y + 310);
    ctx.rotate(-side * 0.21);
    const beam = ctx.createLinearGradient(-64, 0, 64, 0);
    beam.addColorStop(0, "#6644ff00");
    beam.addColorStop(0.46, "#548dff31");
    beam.addColorStop(0.5, "#87edff6b");
    beam.addColorStop(0.54, "#548dff31");
    beam.addColorStop(1, "#6644ff00");
    ctx.fillStyle = beam;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-95, -880);
    ctx.lineTo(95, -880);
    ctx.fill();
    ctx.restore();
  }
  for (let i = 0; i < 155; i++) {
    ctx.fillStyle = i % 3 ? "#9bd5ff78" : "#ffe292a0";
    const x = (i * 173) % WIDTH,
      y = 130 + ((i * i * 37) % 620);
    star(ctx, x, y, i % 7 === 0 ? 4 : 1.55, 4);
  }
  label(ctx, scene.title, X, scene.prize ? 50 : 72, 42, 648, "#fffaff", 25);
  if (scene.prize) label(ctx, scene.prize, X, 100, 29, 624, "#ffda81", 22);
  ctx.shadowBlur = 35;
  ctx.shadowColor = "#9253ff";
  circle(ctx, X, Y, R + 25, "#391952");
  ctx.shadowBlur = 0;
  circle(ctx, X, Y, R + 24, gold(ctx, Y - R - 23, 2 * R + 46));
  circle(ctx, X, Y, R + 20, "#a55713");
  circle(ctx, X, Y, R + 6, "#ffdf88");
  circle(ctx, X, Y, R + 2, "#4b210a");
  for (let i = 0; i < 72; i++) {
    const a = (TAU * i) / 72,
      x = X + Math.cos(a) * (R + 13),
      y = Y + Math.sin(a) * (R + 13);
    ctx.shadowBlur = 8;
    ctx.shadowColor = "#fff7bc";
    circle(ctx, x, y, 4.45, "#fff5c2");
    ctx.shadowBlur = 0;
  }
  return image;
}
export function wheelLayout(scene: ReplayScene) {
  const total = scene.entries.reduce((sum, e) => sum + e.weight, 0);
  let angle = -scene.entries[0].weight / (2 * total);
  const segments = scene.entries.map((e) => {
    const start = angle,
      length = e.weight / total;
    angle += length;
    return { start, center: start + length / 2, length };
  });
  const pegs = segments.map((s) => (1 - s.start) % 1).sort((a, b) => a - b);
  return { segments, pegs, center: segments[scene.index].center };
}
function rotor(scene: ReplayScene, layout: ReturnType<typeof wheelLayout>) {
  const image = createCanvas(2 * R, 2 * R);
  const ctx = image.getContext("2d");
  ctx.translate(R, R);
  const n = scene.entries.length;
  layout.segments.forEach(({ start, center, length }, i) => {
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R, start * TAU, (start + length) * TAU);
    ctx.closePath();
    ctx.fillStyle = colors[i % colors.length];
    ctx.fill();
    ctx.lineWidth = n > 80 ? 0.45 : 1.7;
    ctx.strokeStyle = "#ffe398c9";
    ctx.stroke();
    ctx.save();
    ctx.rotate(TAU * center);
    if (n <= 48) circle(ctx, 259, 0, n > 24 ? 2.4 : 3.6, "#fff1ae");
    const size = Math.min(31, Math.floor(length * TAU * 120));
    if (size >= 10) {
      ctx.shadowColor = "#000635b0";
      ctx.shadowBlur = 5;
      const text = scene.anonymous ? "#" + (i + 1) : n > 12 ? String(i + 1) : scene.entries[i].name;
      label(ctx, text, 160, 0, size, 156, "#ffffff", Math.min(size, 21));
    }
    ctx.restore();
  });
  const shade = ctx.createRadialGradient(0, 0, 40, 0, 0, R);
  shade.addColorStop(0, "#06072369");
  shade.addColorStop(0.67, "#ffffff0e");
  shade.addColorStop(1, "#0304263b");
  circle(ctx, 0, 0, R, shade);
  return image;
}
function hardware(ctx: Context, deflection: number) {
  ctx.save();
  ctx.shadowBlur = 10;
  ctx.shadowColor = "#060927b0";
  circle(ctx, X, Y, 56, gold(ctx, Y - 56, 112));
  ctx.shadowBlur = 0;
  circle(ctx, X, Y, 50, "#14193e");
  ctx.fillStyle = gold(ctx, Y - 30, 60);
  star(ctx, X, Y, 33);
  ctx.translate(X + R + 30, Y);
  ctx.rotate(-deflection * 0.18);
  ctx.shadowBlur = 12;
  ctx.shadowColor = "#07050cbd";
  ctx.beginPath();
  ctx.moveTo(-76, 0);
  ctx.lineTo(-6, -31);
  ctx.quadraticCurveTo(15, -31, 15, -13);
  ctx.lineTo(15, 13);
  ctx.quadraticCurveTo(15, 31, -6, 31);
  ctx.closePath();
  ctx.fillStyle = gold(ctx, -31, 62);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = "#fff4be";
  ctx.lineWidth = 2;
  ctx.stroke();
  circle(ctx, 0, 0, 10, "#914711");
  circle(ctx, 0, 0, 7, "#fff1aa");
  ctx.restore();
}
function celebrate(ctx: Context, t: number) {
  for (let i = 0; i < 86; i++) {
    const side = i % 2 ? 1 : -1,
      velocity = 105 + ((i * 83) % 345);
    const x = X + side * (326 - velocity * t) + Math.sin(i + t * 5) * 19;
    const y = 725 - (455 + ((i * 237) % 840)) * t + 642 * t * t;
    if (y > 744 || y < 0 || x < 0 || x > WIDTH) continue;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(i + 4 * t);
    ctx.fillStyle = confetti[i % confetti.length];
    ctx.fillRect(-3, -8, 6 * Math.cos(12 * t + i), 16);
    ctx.restore();
  }
}
function soundtrack(seconds: number, clicks: number[], stop: number) {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (const time of clicks) {
    const offset = Math.round(time * RATE);
    for (let j = 0; j < RATE * 0.034; j++) {
      const t = j / RATE,
        tone = Math.sin(TAU * 1170 * t) + 0.6 * Math.sin(TAU * 2680 * t);
      samples[offset + j] += 0.36 * tone * Math.exp(-180 * t) * Math.min(1, t * 5000);
    }
  }
  for (const [i, hz] of [523.25, 659.25, 783.99, 1046.5].entries()) {
    const offset = Math.round((stop + 0.105 * i) * RATE);
    for (let j = 0; j < RATE * 1.5; j++) {
      const t = j / RATE;
      samples[offset + j] +=
        0.105 *
        (Math.sin(TAU * t * hz) + 0.25 * Math.sin(TAU * t * hz * 2)) *
        Math.exp(-3.4 * t) *
        Math.min(1, 90 * t);
    }
  }
  return Buffer.from(samples.buffer);
}
export async function render(scene: ReplayScene, dir: string) {
  const layout = wheelLayout(scene);
  const duration = scene.spinMs / 1000,
    stop = LEAD + duration,
    seconds = stop + HOLD;
  const position = (time: number) => spinTurns((time - LEAD) / duration, layout.center);
  const clicks: number[] = [];
  let previous = 0;
  for (let ms = 0; ms < scene.spinMs; ms++) {
    const turn = position(LEAD + ms / 1000),
      passed = passedPegs(turn, layout.pegs);
    if (passed > previous && LEAD + ms / 1000 - (clicks.at(-1) ?? 0) >= 0.032) clicks.push(LEAD + ms / 1000);
    previous = passed;
  }
  const sound = join(dir, "sound.f32");
  writeFileSync(sound, soundtrack(seconds, clicks, stop));
  const bg = stage(scene),
    wheel = rotor(scene, layout);
  const canvas = createCanvas(WIDTH, HEIGHT),
    ctx = canvas.getContext("2d");
  const winner = scene.entries[scene.index].name;
  const badge = scene.round > 1 ? "RESPIN   /   ROUND " + scene.round : "DRAW REPLAY";
  const names = scene.entries.length + (scene.entries.length === 1 ? " name" : " names");
  function* frames() {
    let nextClick = 0;
    for (let f = 0; f < Math.round(seconds * FPS); f++) {
      const t = f / FPS,
        turn = position(t);
      ctx.drawImage(bg, 0, 0);
      ctx.save();
      ctx.translate(X, Y);
      ctx.rotate(TAU * turn);
      ctx.drawImage(wheel, -R, -R);
      ctx.restore();
      while (nextClick < clicks.length && clicks[nextClick] <= t) nextClick++;
      const since = t - (clicks[nextClick - 1] ?? -1);
      hardware(ctx, since < 0.067 ? Math.sin((since * Math.PI) / 0.067) : 0);
      if (t >= stop) {
        celebrate(ctx, t - stop);
        label(ctx, scene.winnerCount > 1 ? "FIRST WINNER" : "WINNER", X, 779, 23, 625, "#ffd47a");
        const scale = 1 + 0.085 * Math.sin(Math.min(1, (t - stop) / 0.35) * Math.PI);
        label(ctx, winner, X, 838, Math.round(50 * scale), 655, "#fff8de", 26);
      } else {
        label(ctx, badge, X, 780, 22, 620, "#ffda80");
        label(ctx, t < LEAD ? names : "Spinning…", X, 830, 38, 636, "#fffaff");
      }
      yield Buffer.from(canvas.data());
    }
  }
  const ffmpeg = spawn(
    process.env.FFMPEG_PATH || "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "rawvideo",
      "-pixel_format",
      "rgba",
      "-video_size",
      WIDTH + "x" + HEIGHT,
      "-framerate",
      String(FPS),
      "-i",
      "pipe:0",
      "-f",
      "f32le",
      "-ar",
      String(RATE),
      "-ac",
      "1",
      "-i",
      sound,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-threads",
      "3",
      "-crf",
      "21",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      join(dir, "replay.mp4"),
    ],
    { stdio: ["pipe", "ignore", "inherit"] },
  );
  const finished = new Promise<void>((resolve, reject) => {
    ffmpeg.once("error", reject);
    ffmpeg.once("close", (code) => (code === 0 ? resolve() : reject(new Error("FFmpeg exit " + code))));
  });
  try {
    await Promise.all([pipeline(frames(), ffmpeg.stdin), finished]);
  } catch (err) {
    ffmpeg.kill();
    throw err;
  }
}
if (require.main === module) {
  render(JSON.parse(readFileSync(0, "utf8")), process.argv[2]).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
