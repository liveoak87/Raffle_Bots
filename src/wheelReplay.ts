import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputFile, type Api } from "grammy";
import * as db from "./database";
import { escapeHtml } from "./helpers";
import { roster, wheelById, type Wheel } from "./liveWheel";

export interface ReplayScene {
  title: string;
  round: number;
  entries: { name: string; weight: number }[];
  anonymous: boolean;
  index: number;
  prize: string;
  winnerCount: number;
  spinMs: number;
}

// Only display data goes to the renderer. Never draw again or look up a
// mutable roster, even when a job is retried after another round has begun.
export function replayScene(w: Wheel): ReplayScene {
  if (!w.start_ms || !w.reveal_ms || !w.outcomes || w.cancelled_ms)
    throw new Error("Missing saved wheel result");
  const results = JSON.parse(w.outcomes);
  const first = results[0];
  const entries = roster(w).map(({ name, weight }) => ({ name, weight }));
  if (!entries[first.index]) throw new Error("Missing saved winner");
  return {
    title: w.title || "Wheel draw",
    round: w.round,
    entries,
    anonymous: !!(w.raffle_id && db.getRaffleById(w.raffle_id)?.anonymous),
    index: first.index,
    prize: first.prize || w.prize,
    winnerCount: results.length,
    spinMs: w.reveal_ms - w.start_ms,
  };
}

export async function renderVideo(scene: ReplayScene) {
  const dir = await mkdtemp(join(tmpdir(), "wheel-replay-"));
  try {
    // Separate process keeps drawing, font loading and encoding off the bot's
    // event loop. The temporary files are private and never served by URL.
    await new Promise<void>((resolve, reject) => {
      const worker = execFile(
        process.execPath,
        [join(__dirname, "replayRenderer.js"), dir],
        {
          timeout: 60000,
          env: { PATH: process.env.PATH, FFMPEG_PATH: process.env.FFMPEG_PATH },
        },
        (err, _out, stderr) => {
          if (err) {
            console.warn("Wheel video renderer failed", stderr.slice(-350));
            reject(new Error("Wheel replay render failed"));
          } else resolve();
        },
      );
      worker.stdin!.on("error", () => {}).end(JSON.stringify(scene));
    });
    return await readFile(join(dir, "replay.mp4"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Prepare during the live countdown and spin. The durable delivery job can
// always recreate a missed or expired render after a restart.
const prepared = new Map<string, Promise<Buffer>>();
let rendering = Promise.resolve();
function videoFor(w: Wheel) {
  const cached = prepared.get(w.id);
  if (cached) return cached;
  const scene = replayScene(w);
  const task = rendering.then(() => renderVideo(scene));
  rendering = task.then(
    () => {},
    () => {
      prepared.delete(w.id);
    },
  );
  prepared.set(w.id, task);
  const forget = () => {
    if (prepared.get(w.id) === task) prepared.delete(w.id);
  };
  setTimeout(forget, 120000).unref();
  return task;
}

export function prepareWheelVideo(id: string) {
  const w = wheelById(id);
  if (!w || !w.start_ms || w.cancelled_ms || w.replay_message_id || w.posted) return;
  void videoFor(w);
}

export async function postWheelVideo(api: Api, id: string, replyTo?: number, video = videoFor) {
  const w = wheelById(id);
  if (!w || w.replay_message_id || w.cancelled_ms || !w.reveal_ms) return;
  if (!w.posted || Date.now() < w.reveal_ms) throw new Error("Waiting for winner announcement");
  const bytes = await video(w);
  const title = escapeHtml(
    Array.from(w.title || "Wheel draw")
      .slice(0, 80)
      .join(""),
  ).replaceAll("@", "@\u200b");
  const caption = "🎬 <b>Draw replay</b> · " + title + (w.round > 1 ? " · Round " + w.round : "");
  const send = (thread: number | null, reply?: number) =>
    api.sendVideo(w.chat_id, new InputFile(bytes, "wheel-round-" + w.round + ".mp4"), {
      caption,
      parse_mode: "HTML",
      supports_streaming: true,
      disable_notification: true,
      ...(thread ? { message_thread_id: thread } : {}),
      ...(reply ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}),
    });
  let msg;
  try {
    msg = await send(w.thread_id, replyTo);
  } catch (e) {
    if (!w.thread_id || !(e as { description?: string }).description?.includes("TOPIC_CLOSED")) throw e;
    msg = await send(null);
  }
  db.getDb().prepare("UPDATE live_wheels SET replay_message_id=? WHERE id=?").run(msg.message_id, id);
  prepared.delete(w.id);
}
