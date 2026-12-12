import { randomBytes, randomInt } from "node:crypto";
import * as db from "./database";
import { enqueueOnce } from "./jobs";
import { parsePrizes, type Raffle } from "./types";

export interface Slice {
  name: string;
  userId?: number;
  weight: number;
}
export interface Wheel {
  id: string;
  chat_id: number;
  thread_id: number | null;
  host_id: number;
  host_name: string;
  title: string;
  prize: string;
  pinned: number;
  cancelled_ms: number | null;
  previous_id: string | null;
  round: number;
  raffle_id: number | null;
  roster: string;
  tag: number;
  verify: number;
  message_id: number | null;
  start_ms: number | null;
  reveal_ms: number | null;
  outcomes: string | null;
  posted: number;
}

export class WheelError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export function wheelById(id: string) {
  return db.getDb().prepare("SELECT * FROM live_wheels WHERE id = ?").get(id) as Wheel | undefined;
}

export function raffleWheel(raffleId: number) {
  return db.getDb().prepare("SELECT * FROM live_wheels WHERE raffle_id = ?").get(raffleId) as
    | Wheel
    | undefined;
}

export function newWheel(chatId: number, threadId: number | null, hostId: number, raffleId?: number) {
  if (raffleId) {
    const raffle = db.getRaffleById(raffleId);
    if (!raffle || raffle.chat_id !== chatId || raffle.status !== "open")
      throw new WheelError("This raffle is closed.");
    const existing = raffleWheel(raffleId);
    if (existing) return existing;
    threadId = raffle.thread_id;
  }
  const id = randomBytes(18).toString("base64url");
  db.getDb()
    .prepare(
      `INSERT INTO live_wheels(id,chat_id,thread_id,host_id,raffle_id,created_ms)
    VALUES(?,?,?,?,?,?)`,
    )
    .run(id, chatId, threadId, hostId, raffleId ?? null, Date.now());
  return wheelById(id)!;
}

export function roster(w: Wheel, raffle?: Raffle): Slice[] {
  if (!raffle || w.start_ms) return JSON.parse(w.roster);
  return db.getEntriesWithBonusForRaffle(raffle.id).map((e) => ({
    name: e.user_display_name,
    userId: e.user_id,
    weight: raffle.referral_enabled ? Math.max(1, 1 + e.bonus_entries) : 1,
  }));
}

function remaining(w: Wheel) {
  const entries = roster(w);
  const winner = entries[JSON.parse(w.outcomes!)[0].index];
  // Linked people can share a display name. A pasted name has no other identity.
  return entries.filter((entry) =>
    winner.userId && entry.userId
      ? entry.userId !== winner.userId
      : entry.name.toLowerCase() !== winner.name.toLowerCase(),
  );
}

function followup(id: string) {
  return db
    .getDb()
    .prepare("SELECT * FROM live_wheels WHERE previous_id=? AND cancelled_ms IS NULL")
    .get(id) as Wheel | undefined;
}

export function prepareRespin(w: Wheel) {
  if (w.raffle_id) throw new WheelError("This draw belongs to a raffle.");
  if (!w.reveal_ms || Date.now() < w.reveal_ms || !w.posted)
    throw new WheelError("Wait for the winner announcement.");
  const existing = followup(w.id);
  if (existing) return existing;
  const rows = remaining(w);
  if (!rows.length) throw new WheelError("Everyone has already won.");
  const id = randomBytes(18).toString("base64url");
  db.getDb()
    .prepare(
      `INSERT INTO live_wheels
    (id,chat_id,thread_id,host_id,host_name,title,prize,roster,tag,verify,previous_id,round,created_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      w.chat_id,
      w.thread_id,
      w.host_id,
      w.host_name,
      w.title,
      w.prize,
      JSON.stringify(rows),
      w.tag,
      w.verify,
      w.id,
      w.round + 1,
      Date.now(),
    );
  return wheelById(id)!;
}

export function cancelWheel(id: string) {
  const w = wheelById(id);
  if (!w || w.start_ms) throw new WheelError("The draw has already started.", 409);
  if (w.cancelled_ms) return w;
  // Release the raffle for standard draws without changing its deadlines or entries.
  db.getDb()
    .prepare("UPDATE live_wheels SET cancelled_ms=?,raffle_id=NULL,roster='[]' WHERE id=?")
    .run(Date.now(), id);
  return wheelById(id)!;
}

// The expiry worker, manual draw and Mini App all enter here. Never await between
// checking eligibility, saving the only outcome and scheduling its announcement.
export function commitSpin(id: string, now = Date.now()): Wheel {
  return db.getDb().transaction(() => {
    const w = wheelById(id);
    if (w?.cancelled_ms) throw new WheelError("This wheel was cancelled.", 410);
    if (!w?.message_id) throw new WheelError("Invite the group first.");
    if (w.start_ms) return w;
    const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : undefined;
    if (w.raffle_id && raffle?.status !== "open") throw new WheelError("This raffle is closed.");
    const entries = roster(w, raffle);
    if (!entries.length) throw new WheelError("There are no participants yet.");
    const start = now + 3500;
    const reveal = start + 6500;
    const outcomes = raffle
      ? db.selectWinners(raffle.id).map((winner) => ({
          index: entries.findIndex((e) => e.userId === winner.user_id),
          prize: winner.prize,
        }))
      : [{ index: randomInt(entries.length), prize: w.prize }];
    if (!outcomes.length || outcomes.some((o) => o.index < 0))
      throw new WheelError("Check the raffle entries and try again.");
    db.getDb()
      .prepare(`UPDATE live_wheels SET roster=?, start_ms=?, reveal_ms=?, outcomes=? WHERE id=?`)
      .run(JSON.stringify(entries), start, reveal, JSON.stringify(outcomes), id);
    // Jobs store times at second precision. Round up so a notification cannot
    // beat the reveal even if the next queue tick is just before the deadline.
    const runAfter = new Date(Math.ceil(reveal / 1000) * 1000);
    if (raffle) {
      db.markRaffleDrawn(raffle.id);
      enqueueOnce("revoke_referrals", { raffleId: raffle.id });
    }
    enqueueOnce("announce_wheel", { id }, { runAfter, maxAttempts: 10 });
    return wheelById(id)!;
  })();
}

export function spinInvitedRaffle(raffleId: number) {
  const wheel = raffleWheel(raffleId);
  if (!wheel?.message_id || wheel.start_ms || !db.getEntryCount(raffleId)) return false;
  commitSpin(wheel.id);
  return true;
}

export function wheelView(w: Wheel, host: boolean, now = Date.now()) {
  const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : undefined;
  if (w.raffle_id && !w.start_ms && raffle?.status !== "open")
    throw new WheelError("This raffle is closed.", 410);
  const entries = roster(w, raffle);
  const results = JSON.parse(w.outcomes || "[]") as { index: number; prize: string }[];
  const done = !!w.reveal_ms && now >= w.reveal_ms;
  const hidden = raffle?.anonymous && !done;
  const next = done && !raffle ? followup(w.id) : undefined;
  return {
    id: w.id,
    host,
    now,
    title: raffle?.title || w.title || "Wheel draw",
    prize: raffle ? parsePrizes(raffle).join(" · ") : w.prize,
    round: w.round,
    nextId: next?.message_id ? next.id : undefined,
    remaining: host && done && !raffle ? remaining(w).length : undefined,
    raffle: !!raffle,
    group: db.getBotGroup(w.chat_id)?.title || "Your group",
    topic: w.thread_id ? db.getForumTopicName(w.chat_id, w.thread_id) || "Topic " + w.thread_id : null,
    phase: w.cancelled_ms
      ? "cancelled"
      : done
        ? "done"
        : w.start_ms
          ? "spinning"
          : w.message_id
            ? "waiting"
            : "draft",
    entries: entries.map((e, i) => ({ name: hidden ? "#" + (i + 1) : e.name, weight: e.weight })),
    start: w.start_ms,
    reveal: w.reveal_ms,
    // Everyone can animate the first turns without knowing the winner.
    target: w.start_ms && now >= w.start_ms + 2900 ? results[0].index : undefined,
    winners: done ? results : undefined,
    posted: !!w.posted,
    count: raffle?.max_winners ?? 1,
    endsAt: raffle?.ends_at ? Date.parse(raffle.ends_at + "Z") : null,
  };
}

export function pruneWheels(retentionHours: number) {
  const now = Date.now();
  const keep = retentionHours > 0 ? retentionHours : 24 * 30;
  db.getDb()
    .prepare(
      `DELETE FROM live_wheels WHERE
    (message_id IS NULL AND created_ms < ?) OR
    (raffle_id IS NULL AND start_ms IS NULL AND created_ms < ?) OR
    (start_ms IS NULL AND raffle_id IN (SELECT id FROM raffles WHERE status != 'open')) OR
    (posted=1 AND reveal_ms < ?)`,
    )
    .run(now - 86400000, now - 7 * 86400000, now - keep * 3600000);
}
