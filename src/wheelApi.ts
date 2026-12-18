import { createHmac, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";
import { bridgeAuthorization } from "./wheelBridge";
import type { Api } from "grammy";
import * as db from "./database";
import { getGroupManagementAccess } from "./access";
import {
  cancelWheel,
  commitSpin,
  prepareRespin,
  respinEntries,
  respinPool,
  shuffleOrder,
  shuffleWheel,
  wheelById,
  wheelView,
  WheelError,
  type Wheel,
  type Slice,
} from "./liveWheel";
import { findMembers, stopSearch, type Match } from "./wheelMembers";
import { closeInvitation, hasMembership, postInvitation } from "./wheelTelegram";
import { parsePrizes } from "./types";

const rejected = () => new WheelError("Reopen the wheel from Telegram to continue.", 401);

export function telegramUser(token: string, raw: string, now = Date.now()) {
  if (typeof raw !== "string" || raw.length > 16384) throw rejected();
  const params = new URLSearchParams(raw);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash) || new Set(params.keys()).size !== params.size) throw rejected();
  params.delete("hash");
  params.sort();
  const body = Array.from(params, ([key, value]) => key + "=" + value).join("\n");
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const signature = createHmac("sha256", key).update(body).digest();
  const age = now / 1000 - Number(params.get("auth_date"));
  if (
    !timingSafeEqual(signature, Buffer.from(hash, "hex")) ||
    !Number.isFinite(age) ||
    age < -60 ||
    age > 14400
  )
    throw rejected();
  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    throw rejected();
  }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.is_bot) throw rejected();
  return user.id as number;
}

function cleanName(name: unknown): string {
  if (typeof name !== "string") throw new WheelError("Enter a name.");
  const trimmed = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
  if (!trimmed || Array.from(trimmed).length > 128)
    throw new WheelError("Use names between 1 and 128 characters.");
  return trimmed;
}

function optionalField(value: unknown, label: string, max: number) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.trim().length > max)
    throw new WheelError("Use up to " + max + " characters for the " + label + ".");
  return value.trim() ? cleanName(value) : "";
}

async function verifyRoster(api: Api, chatId: number, entries: Slice[]) {
  for (let i = 0; i < entries.length; i += 6) {
    await Promise.all(
      entries.slice(i, i + 6).map(async (e) => {
        if (!e.userId) throw new WheelError("Link each name to a group member first.");
        const member = await api.getChatMember(chatId, e.userId).catch(() => null);
        if (!member || !hasMembership(member))
          throw new WheelError("Couldn't verify " + e.name + ". Check their membership.");
      }),
    );
  }
}

type SubmittedEntry = { name: string; ticket?: string };
type ShufflePreview = { order: number[]; count: number; proof: string };
type WheelRequest = {
  id: string;
  initData: string;
  action: string;
  title?: string;
  prize?: string;
  query?: string;
  sources?: number[];
  pin?: boolean;
  notify?: boolean;
  entries?: SubmittedEntry[];
  additions?: SubmittedEntry[];
  excludeWinners?: boolean;
  preview?: ShufflePreview;
  shuffles?: number;
  watching?: boolean;
  tag?: boolean;
  verify?: boolean;
};

export function createWheelApi(api: Api, botName: string, token: string) {
  const issuing = new Set<string>();
  const members = new Map<string, number>();
  const lastQuery = new Map<number, number>();
  // The foreground Mini App already polls state. Count each authenticated
  // audience member once per live round and never send the audience list.
  const audience = new Map<string, Map<number, number>>();
  let nextSweep = 0;
  function watching(w: Wheel, userId: number, visible: boolean, now: number) {
    if (now >= nextSweep) {
      for (const [key, viewers] of audience) {
        for (const [id, expires] of viewers) if (expires <= now) viewers.delete(id);
        if (!viewers.size) audience.delete(key);
      }
      nextSweep = now + 1000;
    }
    if (!w.message_id || w.cancelled_ms || (w.reveal_ms && now >= w.reveal_ms)) {
      audience.delete(w.id);
      return undefined;
    }
    if (visible && w.host_id !== userId) {
      const viewers = audience.get(w.id) ?? new Map<number, number>();
      viewers.set(userId, now + 7000);
      audience.set(w.id, viewers);
    }
    return audience.get(w.id)?.size ?? 0;
  }
  const candidates = new Map<string, { wheel: string; match: Match; until: number }>();
  const proof = (w: Wheel, userId: number) =>
    createHmac("sha256", token)
      .update("wheel-member:" + w.id + ":" + userId)
      .digest("base64url");

  async function canView(w: Wheel, id: number) {
    const key = w.chat_id + ":" + id;
    if ((members.get(key) || 0) > Date.now()) return true;
    const member = await api.getChatMember(w.chat_id, id).catch(() => null);
    if (!member || !hasMembership(member)) return false;
    if (members.size > 5000) members.clear();
    members.set(key, Date.now() + 60000);
    return true;
  }

  function linkAccounts(w: Wheel, matches: Match[]) {
    for (const [key, value] of candidates) if (value.until < Date.now()) candidates.delete(key);
    return matches.map((match) => {
      const ticket = proof(w, match.userId);
      candidates.set(ticket, { wheel: w.id, match, until: Date.now() + 3600000 });
      return { ticket, name: match.name, username: match.username };
    });
  }

  function checkEditor(w: Wheel) {
    if (w.raffle_id || (w.message_id && (!w.posted || !w.reveal_ms || w.reveal_ms > Date.now())))
      throw new WheelError("This list is locked.");
  }

  function parseEntries(w: Wheel, entries: SubmittedEntry[], min: number): Slice[] {
    if (!Array.isArray(entries) || entries.length < min || entries.length > 500)
      throw new WheelError(min ? "Add 2 to 500 names." : "Use up to 500 names per wheel.");
    const ids = new Set<number>();
    return entries.map((item) => {
      const name = cleanName(item?.name);
      if (!item.ticket) return { name, weight: 1 };
      const c = candidates.get(item.ticket);
      if (!c || c.wheel !== w.id || c.until < Date.now())
        throw new WheelError("Please link " + name + " again.");
      if (ids.has(c.match.userId)) throw new WheelError(name + " is already on this wheel.");
      ids.add(c.match.userId);
      return { name, userId: c.match.userId, weight: 1 };
    });
  }

  function importEntries(w: Wheel, ids?: number[]) {
    checkEditor(w);
    const sources = db.getWheelImportSources(w.chat_id);
    if (ids === undefined) return { sources };
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 5 ||
      !ids.every((id) => sources.some((source) => source.id === id))
    ) {
      throw new WheelError("Choose from the latest raffles in this group.");
    }
    const unique = new Map<number, Match>();
    for (const source of sources) {
      if (!ids.includes(source.id)) continue;
      for (const row of db.getEntriesForRaffle(source.id)) {
        // Most recent display name wins. Referral bonuses belong to the original draw.
        if (unique.has(row.user_id)) continue;
        if (unique.size >= 500) throw new WheelError("Over 500 people. Select fewer raffles.");
        unique.set(row.user_id, {
          userId: row.user_id,
          name: cleanName(row.user_display_name),
          username: row.user_name,
        });
      }
    }
    return { matches: linkAccounts(w, [...unique.values()]) };
  }

  async function search(w: Wheel, userId: number, query: string) {
    const q = query.trim().replace(/^@/, "").trim();
    if (q.length < 2 || q.length > 80) throw new WheelError("Type at least two letters.");
    if ((lastQuery.get(userId) || 0) + 280 > Date.now()) throw new WheelError("Type a little slower.", 429);
    lastQuery.set(userId, Date.now());
    const { matches, scope } = await findMembers(api, w.chat_id, q);
    return { scope, matches: linkAccounts(w, matches) };
  }

  async function invite(w: Wheel, req: WheelRequest, hostId: number) {
    if (wheelById(w.id)?.message_id) return;
    if (issuing.has(w.id)) throw new WheelError("Invitation in progress.", 409);
    issuing.add(w.id);
    try {
      // This profile is covered by the Telegram signature verified in handle().
      const profile = JSON.parse(new URLSearchParams(req.initData).get("user")!);
      w.host_name = [profile.first_name, profile.last_name].filter(Boolean).join(" ").trim();
      if (w.raffle_id) {
        const raffle = db.getRaffleById(w.raffle_id);
        if (raffle?.status !== "open" || raffle.chat_id !== w.chat_id)
          throw new WheelError("This raffle is closed.");
        if (!db.getEntryCount(raffle.id)) throw new WheelError("Wait for the first raffle entry.");
        w.title = raffle.title;
        w.prize = parsePrizes(raffle).join(" · ");
      } else if (w.previous_id) {
        if (w.verify) await verifyRoster(api, w.chat_id, JSON.parse(w.roster));
      } else {
        w.title = optionalField(req.title, "title", 80);
        w.prize = optionalField(req.prize, "prize", 128);
        const rows = parseEntries(w, req.entries ?? [], 2);
        w.tag = Number(req.tag !== false);
        w.verify = Number(req.verify === true);
        if (w.verify) await verifyRoster(api, w.chat_id, rows);
        w.roster = JSON.stringify(rows);
      }
      let messageId;
      const pin = req.pin === true;
      const notify = req.notify !== false;
      try {
        messageId = await postInvitation(api, botName, w, pin || !notify);
      } catch {
        throw new WheelError("Couldn't post to this topic. Check the bot's permissions and try again.", 502);
      }
      db.getDb()
        .prepare(
          "UPDATE live_wheels SET message_id=?,roster=?,tag=?,verify=?,host_id=?,host_name=?,title=?,prize=?,shuffle_count=? WHERE id=?",
        )
        .run(messageId, w.roster, w.tag, w.verify, hostId, w.host_name, w.title, w.prize, w.shuffle_count, w.id);
      // Save the invitation before pinning. Retrying a failed pin must never
      // send a second message. Only the pin requests an alert when enabled.
      if (pin) {
        try {
          await api.pinChatMessage(w.chat_id, messageId, { disable_notification: !notify });
          db.getDb().prepare("UPDATE live_wheels SET pinned=1 WHERE id=?").run(w.id);
        } catch {
          return "Invitation posted quietly. Couldn’t pin it. Check the bot’s Pin Messages permission.";
        }
      }
    } finally {
      issuing.delete(w.id);
    }
  }

  return async function handle(req: WheelRequest) {
    try {
      const userId = telegramUser(token, req?.initData);
      if (typeof req.id !== "string" || !/^[a-zA-Z0-9_-]{24}$/.test(req.id)) throw rejected();
      let w = wheelById(req.id);
      if (!w) throw new WheelError("This wheel has expired.", 404);
      const owner = userId === w.host_id;
      const mutation = req.action !== "state";
      let host = false;
      if (owner || (w.raffle_id && !w.message_id)) {
        if (!mutation && w.message_id) host = owner;
        else host = (await getGroupManagementAccess(api, w.chat_id, userId)).allowed;
      }
      if (
        (!host && (mutation || !w.message_id)) ||
        (!mutation && w.message_id && !(await canView(w, userId)))
      )
        throw new WheelError("You don't have access to this wheel.", 403);

      // Management checks are asynchronous. Re-read before acting on a draft
      // that another session may already have invited, spun or cancelled.
      w = wheelById(req.id);
      if (!w) throw new WheelError("This wheel has expired.", 404);
      if (mutation && w.host_id !== userId && !(w.raffle_id && !w.message_id))
        throw new WheelError("Only the host can manage this wheel.", 403);
      if (w.cancelled_ms && mutation && req.action !== "cancel")
        throw new WheelError("This wheel was cancelled.", 410);
      let notice;
      switch (req.action) {
        case "state":
          break;
        case "import":
          return importEntries(w, req.sources);
        case "search":
          checkEditor(w);
          if (typeof req.query !== "string") throw new WheelError("Enter a name.");
          return await search(w, userId, req.query);
        case "invite":
          notice = await invite(w, req, userId);
          break;
        case "cancel":
          if (issuing.has(w.id)) throw new WheelError("Wait for the invitation to finish.", 409);
          if (!w.cancelled_ms) notice = await closeInvitation(api, botName, cancelWheel(w.id));
          break;
        case "respinOptions": {
          const source = w;
          const { all, won } = respinPool(source);
          return {
            verify: !!source.verify,
            pool: all.map((entry) => ({
              name: entry.name,
              ticket: entry.userId ? proof(source, entry.userId) : undefined,
              won: won(entry),
            })),
          };
        }
        case "shuffleRespin":
        case "respin": {
          const rows = respinEntries(w, req.excludeWinners !== false, parseEntries(w, req.additions ?? [], 0));
          // Bind a private preview to this exact pool, including linked accounts.
          // Going back leaves no draft or changes to the finished wheel.
          const sign = (order: number[], count: number) =>
            createHmac("sha256", token)
              .update(JSON.stringify(["wheel-shuffle", req.id, rows, order, count]))
              .digest("base64url");
          const { preview } = req;
          if (preview && (!Array.isArray(preview.order) || preview.order.length !== rows.length ||
              preview.proof !== sign(preview.order, preview.count)))
            throw new WheelError("The names changed. Shuffle again.", 409);
          const count = preview?.count ?? 0;
          if (req.action === "shuffleRespin") {
            const order = shuffleOrder(rows, preview?.order);
            return { order, count: count + 1, proof: sign(order, count + 1) };
          }
          w = prepareRespin(w, preview ? preview.order.map((i) => rows[i]) : rows, count);
          notice = await invite(w, req, userId);
          break;
        }
        case "shuffle":
          if (req.shuffles !== undefined && req.shuffles !== w.shuffle_count)
            throw new WheelError("The order changed. Check the wheel and try again.", 409);
          shuffleWheel(w);
          break;
        case "spin":
          if (!w.start_ms && w.verify) await verifyRoster(api, w.chat_id, JSON.parse(w.roster));
          commitSpin(w.id, Date.now(), req.shuffles ?? w.shuffle_count);
          break;
        default:
          throw new WheelError("Unknown action.");
      }
      const saved = wheelById(w.id)!;
      const view = wheelView(saved, host);
      const viewers = watching(saved, userId, req.action === "state" && req.watching !== false, view.now);
      return { ...view, viewers, notice };
    } catch (err) {
      if (err instanceof WheelError) return { status: err.status, error: err.message };
      console.error("Wheel operation failed", (err as Error).name);
      return { status: 500, error: "Couldn’t update the wheel. Try again." };
    }
  };
}

// The socket is outbound only. No admin routes, filesystem access or raw Telegram API
// are available to the relay. Telegram authentication runs inside the bot process.
export function connectWheel(api: Api, name: string, token: string) {
  const origin = new URL(process.env.WHEEL_ORIGIN!);
  if (origin.protocol !== "https:" || origin.username || origin.password)
    throw new Error("Use an HTTPS wheel origin.");
  const handle = createWheelApi(api, name, token);
  const authorize = bridgeAuthorization(origin.host, process.env.WHEEL_BRIDGE_KEY_FILE, process.env.WHEEL_BRIDGE_SECRET);
  let socket: WebSocket,
    stopped = false,
    delay = 1000;
  let retry: NodeJS.Timeout;
  function connect() {
    const ws = (socket = new WebSocket("wss://" + origin.host + "/bridge", {
      headers: { Authorization: authorize() },
      handshakeTimeout: 12000,
      maxPayload: 800000,
    }));
    let pong = true;
    const heartbeat = setInterval(() => {
      if (!pong) {
        ws.terminate();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        pong = false;
        ws.ping();
      }
    }, 25000);
    ws.on("pong", () => {
      pong = true;
    });
    ws.on("open", () => {
      delay = 1000;
      console.log("Wheel relay connected");
    });
    ws.on("message", async (raw) => {
      try {
        const { id, payload } = JSON.parse(raw.toString());
        const reply = await handle(payload);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, reply }));
      } catch {
        console.error("Invalid wheel request");
      }
    });
    ws.on("error", () => {
      console.warn("Wheel relay unavailable");
    });
    ws.on("close", () => {
      clearInterval(heartbeat);
      if (!stopped) retry = setTimeout(connect, delay);
      delay = Math.min(30000, delay * 2);
    });
  }
  connect();
  return async () => {
    stopped = true;
    clearTimeout(retry);
    socket.terminate();
    await stopSearch();
  };
}
