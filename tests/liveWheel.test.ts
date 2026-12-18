import { createHmac } from "node:crypto";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { Api, Context } from "grammy";
import * as db from "../src/database";
import { newWheel, commitSpin, wheelView, wheelById, spinInvitedRaffle, pruneWheels } from "../src/liveWheel";
import { createWheelApi, telegramUser } from "../src/wheelApi";
import { announceWheel, wheelLaunch, wheelStart, watchUrl } from "../src/wheelTelegram";
import { sendWinnerPost } from "../src/banners";
import { postWheelVideo, replayScene } from "../src/wheelReplay";
import { wheelLayout } from "../src/replayRenderer";

vi.mock("../src/banners", async (original) => ({
  ...(await original<typeof import("../src/banners")>()),
  sendWinnerPost: vi.fn(),
}));

const chat = -1000000000222;
const token = "mock-token";
function sign(userId: number, now = Date.now()) {
  const date = Math.floor(now / 1000);
  const user = JSON.stringify({ id: userId, first_name: "Test & example" });
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", key)
    .update("auth_date=" + date + "\nquery_id=xyz\nuser=" + user)
    .digest("hex");
  return new URLSearchParams({ user, hash, auth_date: String(date), query_id: "xyz" }).toString();
}

const send = vi.fn(async (..._args: unknown[]) => ({ message_id: 123 }));
const pinMessage = vi.fn(async (..._args: unknown[]) => true);
const status = new Map<number, string>();
const api = {
  getChatMember: vi.fn(async (_chat: number, id: number) => ({
    status: status.get(id) || "member",
    user: { id, first_name: "Member " + id, username: "person" + id, is_bot: false },
  })),
  sendMessage: send,
  sendVideo: vi.fn(async () => ({ message_id: 345 })),
  sendPhoto: vi.fn(async (chat: number, _image: unknown, opts: { caption: string }) =>
    send(chat, opts.caption, opts),
  ),
  editMessageMedia: vi.fn(async () => true),
  unpinChatMessage: vi.fn(async () => true),
  pinChatMessage: pinMessage,
  editMessageReplyMarkup: vi.fn(async () => true),
} as unknown as Api;
let handle: ReturnType<typeof createWheelApi>;
const call = (id: string, action: string, userId = 1, extra = {}) =>
  handle({ id, action, initData: sign(userId), ...extra });
function raffle(overrides = {}) {
  const r = db.createRaffle({
    chat_id: chat,
    thread_id: 22,
    creator_id: 1,
    creator_name: "Owner",
    title: "Books",
    description: "",
    prize: "Book",
    prizes: JSON.stringify(["A", "B"]),
    max_entries: null,
    max_winners: 2,
    ends_at: null,
    starts_at: null,
    display_timezone: null,
    required_chat_id: null,
    required_chat_title: null,
    sponsor_name: null,
    anonymous: 0,
    image_file_id: null,
    auto_pin: 0,
    min_account_age_days: 0,
    require_username: 0,
    winner_cooldown: 0,
    show_animation: 1,
    referral_enabled: 0,
    max_referral_entries: 0,
    revoke_referral_links: 0,
    ...overrides,
  });
  for (const id of [2, 3]) db.addEntry(r.id, id, "person" + id, "Member " + id);
  return r;
}
const names = [{ name: "A" }, { name: "B" }];

describe("live Telegram wheels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("TELEGRAM_API_ID", "");
    vi.stubEnv("WHEEL_ORIGIN", "https://wheel.example.org");
    vi.stubEnv("WHEEL_BRIDGE_SECRET", "test");
    vi.stubEnv("WHEEL_MAIN_APP", "");
    db.initDatabase(":memory:");
    db.upsertBotGroup(chat, "Friday Club", "administrator");
    status.clear();
    status.set(1, "creator");
    handle = createWheelApi(api, "testbot", token);
  });
  afterEach(() => {
    db.getDb().close();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("accepts Telegram-signed users and rejects changed, duplicate, stale and future sessions", () => {
    const raw = sign(2);
    expect(telegramUser(token, raw)).toBe(2);
    for (const bad of [
      raw.replace("xyz", "abc"),
      raw + "&auth_date=1",
      "",
      sign(2, Date.now() - 14401000),
      sign(2, Date.now() + 62000),
    ])
      expect(() => telegramUser(token, bad)).toThrow();
    expect(() => telegramUser("other bot", raw)).toThrow();
  });

  it("sends the private button, preserves the topic and supports both Telegram launch paths", async () => {
    const reply = vi.fn();
    const ctx = { api, from: { id: 1 }, chat: { type: "supergroup", id: chat }, reply } as unknown as Context;
    await wheelLaunch(ctx, chat, 55);
    const { id } = db.getDb().prepare("SELECT id FROM live_wheels").get() as { id: string };
    expect(send).toHaveBeenCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({
        reply_markup: expect.objectContaining({
          inline_keyboard: [
            [expect.objectContaining({ web_app: { url: "https://wheel.example.org/?wheel=" + id } })],
          ],
        }),
      }),
    );
    expect(watchUrl("testbot", id)).toBe("https://t.me/testbot?start=wheel_" + id);
    vi.stubEnv("WHEEL_MAIN_APP", "1");
    expect(watchUrl("testbot", id)).toContain("?startapp=wheel_");
    await call(id, "invite", 1, { entries: names });
    expect(send).toHaveBeenLastCalledWith(
      chat,
      expect.any(String),
      expect.objectContaining({ message_thread_id: 55 }),
    );
    await wheelStart({ ...ctx, chat: { type: "private" }, from: { id: 2 } } as Context, id);
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("follow"), expect.anything());
  });

  it("limits drafts and controls to authorized hosts and viewing to the group", async () => {
    const { id } = newWheel(chat, null, 1);
    for (const action of ["state", "search", "import", "invite", "spin", "cancel", "respin", "respinOptions"])
      expect(await call(id, action, 2)).toMatchObject({ status: 403 });
    expect(await call(id, "invite", 1, { entries: names })).toMatchObject({ phase: "waiting" });
    expect(await call(id, "state", 2)).toMatchObject({ host: false, phase: "waiting" });
    expect(await call(id, "spin", 2)).toMatchObject({ status: 403 });
    status.set(3, "left");
    expect(await call(id, "state", 3)).toMatchObject({ status: 403 });
    status.set(1, "member");
    expect(await call(id, "spin")).toMatchObject({ status: 403 });
    expect(wheelById(id)?.start_ms).toBeNull();
  });

  it("accepts 500 custom names and blocks an oversized list before posting", async () => {
    const { id } = newWheel(chat, null, 1);
    const entries = Array.from({ length: 500 }, (_, i) => ({ name: "Member " + (i + 1) }));
    expect(await call(id, "invite", 1, { entries: [...entries, { name: "Extra" }] })).toMatchObject({
      status: 400,
    });
    expect(send).not.toHaveBeenCalled();
    const invite = await call(id, "invite", 1, { entries });
    if (!("entries" in invite)) throw Error("missing wheel");
    expect(invite.entries).toHaveLength(500);
    expect(send).toHaveBeenCalledOnce();
  });

  it("honors the group's selected-admin policy", async () => {
    status.set(2, "administrator");
    db.setGroupAccessMode(chat, "selected_admins");
    const { id } = newWheel(chat, null, 2);
    expect(await call(id, "state", 2)).toMatchObject({ status: 403 });
    db.setGroupAccessMode(chat, "all_admins");
    expect(await call(id, "state", 2)).toMatchObject({ host: true });
  });

  it("prepares one replay, then sends an inline silent video only after a successful winner post", async () => {
    const { id } = newWheel(chat, 42, 1);
    const video = vi.fn(async () => Buffer.from("encoded"));
    const jobs = (type: string) => db.getDb().prepare("SELECT payload FROM jobs WHERE type=?").all(type);
    await call(id, "invite", 1, { title: "Prize <night>", prize: "Dinner", entries: names });
    await postWheelVideo(api, id, undefined, video);
    const spin = commitSpin(id);
    commitSpin(id);
    expect(jobs("prepare_wheel_video")).toHaveLength(1);
    expect(jobs("post_wheel_video")).toHaveLength(0);
    await expect(postWheelVideo(api, id, undefined, video)).rejects.toThrow("Waiting");
    expect(video).not.toHaveBeenCalled();
    vi.setSystemTime(spin.reveal_ms!);
    send.mockRejectedValueOnce(new Error("temporary send failure"));
    await expect(announceWheel(api, "testbot", id)).rejects.toThrow();
    expect(jobs("post_wheel_video")).toHaveLength(0);
    await announceWheel(api, "testbot", id);
    await announceWheel(api, "testbot", id);
    expect(jobs("post_wheel_video")).toEqual([{ payload: JSON.stringify({ id, replyTo: 123 }) }]);
    const saved = replayScene(wheelById(id)!);
    expect(saved.index).toBe(wheelView(spin, true).target);
    expect(saved.prize).toBe("Dinner");
    expect(saved.spinMs).toBe(6500);
    vi.mocked(api.sendVideo).mockRejectedValueOnce(new Error("network error"));
    await expect(postWheelVideo(api, id, 123, video)).rejects.toThrow("network error");
    expect(wheelById(id)?.replay_message_id).toBeNull();
    await postWheelVideo(api, id, 123, video);
    await postWheelVideo(api, id, 123, video);
    expect(api.sendVideo).toHaveBeenCalledTimes(2);
    expect(api.sendVideo).toHaveBeenLastCalledWith(
      chat,
      expect.anything(),
      expect.objectContaining({
        caption: expect.stringContaining("Prize &lt;night&gt;"),
        disable_notification: true,
        supports_streaming: true,
        message_thread_id: 42,
        reply_parameters: { message_id: 123, allow_sending_without_reply: true },
      }),
    );
    expect(wheelById(id)?.replay_message_id).toBe(345);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("sends each respin as a separate video, and falls back to General if the topic closed", async () => {
    const { id } = newWheel(chat, 22, 1);
    await call(id, "invite", 1, { entries: names });
    const first = commitSpin(id);
    vi.setSystemTime(first.reveal_ms!);
    await announceWheel(api, "testbot", id);
    const second = await call(id, "respin");
    if (!("id" in second)) throw Error("missing second round");
    const spin = commitSpin(second.id);
    vi.setSystemTime(spin.reveal_ms!);
    await announceWheel(api, "testbot", spin.id);
    const video = vi.fn(async () => Buffer.from("encoded"));
    await postWheelVideo(api, id, 123, video);
    vi.mocked(api.sendVideo).mockRejectedValueOnce({ description: "TOPIC_CLOSED" });
    await postWheelVideo(api, spin.id, 123, video);
    expect(api.sendVideo).toHaveBeenCalledTimes(3);
    const last = vi.mocked(api.sendVideo).mock.calls.at(-1)?.[2];
    expect(last?.caption).toContain("Round 2");
    expect(last).not.toHaveProperty("message_thread_id");
    expect(last).not.toHaveProperty("reply_parameters");
    expect(replayScene(spin).entries[0].name).not.toEqual(
      replayScene(first).entries[replayScene(first).index].name,
    );
  });

  it("shares only the live count, scoped to the round, without the host, repeats or stale viewers", async () => {
    const { id } = newWheel(chat, 22, 1);
    const other = newWheel(chat, 22, 1);
    expect(await call(id, "state")).not.toHaveProperty("viewers", expect.any(Number));
    expect(await call(id, "invite", 1, { entries: names })).toMatchObject({ viewers: 0 });
    expect(await call(id, "state")).toMatchObject({ viewers: 0 });
    status.set(4, "left");
    expect(await call(id, "state", 4)).toMatchObject({ status: 403 });
    expect(await call(id, "state", 2, { watching: false })).toMatchObject({ viewers: 0 });
    expect(await call(id, "state", 2)).toMatchObject({ viewers: 1, host: false });
    expect(await call(id, "state", 2)).toMatchObject({ viewers: 1 });
    expect(await call(id, "state", 3)).toMatchObject({ viewers: 2 });
    expect(await call(id, "state")).toMatchObject({ viewers: 2, host: true });
    expect(await call(other.id, "invite", 1, { entries: names })).toMatchObject({ viewers: 0 });
    expect(await call(other.id, "state", 2)).toMatchObject({ viewers: 1 });
    vi.setSystemTime(Date.now() + 4500);
    await call(id, "state", 2);
    vi.setSystemTime(Date.now() + 3600);
    expect(await call(id, "spin")).toMatchObject({ viewers: 1, phase: "spinning" });
    expect(await call(id, "state", 3)).toMatchObject({ viewers: 2 });
    expect(await call(other.id, "state")).toMatchObject({ viewers: 0 });
    expect(await call(other.id, "cancel")).not.toHaveProperty("viewers", expect.any(Number));
    vi.setSystemTime(wheelById(id)!.reveal_ms!);
    expect(await call(id, "state", 3)).not.toHaveProperty("viewers", expect.any(Number));
  });

  it("lets the host shuffle three times before spinning and keeps the same order in the replay", async () => {
    const r = raffle();
    const { id } = newWheel(chat, 22, 1);
    expect(await call(id, "shuffle")).toMatchObject({ status: 409 });
    const imports = await call(id, "import", 1, { sources: [r.id] });
    if (!("matches" in imports)) throw Error("missing participants");
    const first = await call(id, "invite", 1, { entries: imports.matches, verify: true });
    if (!("entries" in first)) throw Error("missing invitation");
    const original = JSON.parse(wheelById(id)!.roster);
    for (let i = 0; i < 3; i++) {
      const order = i % 2 ? first.entries : first.entries.slice().reverse();
      const expected = { phase: "waiting", entries: order, shuffles: i + 1 };
      expect(await call(id, "shuffle", 1, { shuffles: i })).toMatchObject(expected);
      expect(await call(id, "state", 2)).toMatchObject({ ...expected, host: false });
      expect(wheelById(id)!.outcomes).toBeNull();
    }
    expect(JSON.parse(wheelById(id)!.roster)).toEqual(original.reverse());
    expect(send).toHaveBeenCalledTimes(1);
    expect(await call(id, "shuffle", 1, { shuffles: 2 })).toMatchObject({ status: 409 });
    expect(await call(id, "spin", 1, { shuffles: 2 })).toMatchObject({ status: 409 });
    expect(await call(id, "spin", 1, { shuffles: 3 })).toMatchObject({ phase: "spinning" });
    const saved = wheelById(id)!;
    expect(await call(id, "shuffle")).toMatchObject({ status: 409 });
    const scene = replayScene(saved);
    expect(scene.entries).toEqual(first.entries.slice().reverse());
    vi.setSystemTime(saved.reveal_ms!);
    await announceWheel(api, "testbot", id);
    expect(send.mock.calls.at(-1)?.[1]).toContain("tg://user?id=" + original[scene.index].userId);
    expect(await call(id, "shuffle")).toMatchObject({ status: 409 });
    expect(replayScene(wheelById(id)!)).toEqual(scene);
  });

  it("previews shuffled respins privately, preserves additions and restarts each round's count", async () => {
    const { id } = newWheel(chat, null, 1);
    await call(id, "invite", 1, { entries: names });
    const spin = commitSpin(id);
    vi.setSystemTime(spin.reveal_ms!);
    await announceWheel(api, "testbot", id);
    const previous = wheelById(id)!;
    const remaining = names[1 - replayScene(previous).index];
    expect(await call(id, "shuffleRespin")).toMatchObject({ status: 400 });
    const additions = [{ name: "Chris" }, { name: "Jay" }];
    expect(await call(id, "shuffleRespin", 2, { additions })).toMatchObject({ status: 403 });
    const eligible = [remaining, ...additions];
    let preview;
    let order = [0, 1, 2];
    for (let count = 1; count <= 3; count++) {
      const result = await call(id, "shuffleRespin", 1, { additions, preview });
      if (!("order" in result)) throw Error("missing preview");
      expect(result.count).toBe(count);
      expect(result.order).not.toEqual(order);
      expect(result.order.slice().sort()).toEqual([0, 1, 2]);
      order = result.order;
      preview = result;
    }
    expect(wheelById(id)).toEqual(previous);
    expect(db.getDb().prepare("SELECT count(*) n FROM live_wheels").get()).toEqual({ n: 1 });
    expect(await call(id, "respin", 1, { additions, preview: { ...preview, count: 12 } })).toMatchObject({ status: 409 });
    expect(await call(id, "respin", 1, { additions, preview: { ...preview, order: [0, 0, 0] } })).toMatchObject({ status: 409 });
    expect(await call(id, "respin", 1, { additions, preview, excludeWinners: false })).toMatchObject({ status: 409 });
    expect(await call(id, "respin", 1, { additions: [{ name: "Charlie" }, additions[1]], preview }))
      .toMatchObject({ status: 409 });
    expect(send).toHaveBeenCalledTimes(2);
    const next = await call(id, "respin", 1, { additions, preview });
    if (!("entries" in next)) throw Error("missing next round");
    const entries = order.map((i) => ({ ...eligible[i], weight: 1 }));
    expect(await call(next.id, "state", 2)).toMatchObject({ round: 2, entries, shuffles: 3 });
    const mixed = await call(next.id, "shuffle", 1, { shuffles: 3 });
    if (!("entries" in mixed)) throw Error("missing shuffle");
    expect(mixed.shuffles).toBe(4);
    expect(mixed.entries).not.toEqual(entries);
    const second = commitSpin(next.id);
    expect(replayScene(second).entries).toEqual(mixed.entries);
    vi.setSystemTime(second.reveal_ms!);
    await announceWheel(api, "testbot", second.id);
    expect(await call(second.id, "respin", 1, { excludeWinners: false })).toMatchObject({ round: 3, shuffles: 0 });
    expect(wheelById(id)).toEqual(previous);
  });

  it("rejects spectators, other admins, revoked hosts, cancellations and live raffle lists", async () => {
    const { id } = newWheel(chat, 22, 1);
    await call(id, "invite", 1, { entries: names });
    status.set(3, "administrator");
    for (const user of [2, 3]) expect(await call(id, "shuffle", user)).toMatchObject({ status: 403 });
    status.set(1, "member");
    expect(await call(id, "shuffle")).toMatchObject({ status: 403 });
    status.set(1, "creator");
    expect(wheelById(id)!.shuffle_count).toBe(0);
    await call(id, "cancel");
    expect(await call(id, "shuffle")).toMatchObject({ status: 410 });
    const linked = newWheel(chat, 22, 1, raffle().id);
    await call(linked.id, "invite");
    expect(await call(linked.id, "shuffle")).toMatchObject({ status: 409 });
  });

  it("brings back earlier winners on request, accepts new names and excludes every winner again", async () => {
    const { id } = newWheel(chat, 22, 1);
    await call(id, "invite", 1, { entries: names, prize: "Book" });
    const finish = async (key: string) => {
      const spin = commitSpin(key);
      vi.setSystemTime(spin.reveal_ms!);
      await announceWheel(api, "testbot", key);
      return JSON.parse(spin.roster)[JSON.parse(spin.outcomes!)[0].index].name;
    };
    const winner = await finish(id);
    for (const action of ["respinOptions", "respin", "import", "search"])
      expect(await call(id, action, 2)).toMatchObject({ status: 403 });
    expect(await call(id, "respin", 1, { additions: [{ name: winner.toLowerCase() }] })).toMatchObject({
      status: 400,
    });
    expect(await call(id, "respin", 1, { additions: Array(500).fill({ name: "C" }) })).toMatchObject({
      status: 400,
    });
    const second = await call(id, "respin");
    if (!("id" in second)) throw Error("missing second round");
    expect(await finish(second.id)).not.toBe(winner);
    const options = await call(second.id, "respinOptions");
    if (!("pool" in options)) throw Error("missing choices");
    expect(options.pool.map((e) => e.won)).toEqual([true, true]);
    const third = await call(second.id, "respin", 1, { excludeWinners: false, additions: [{ name: "C" }] });
    if (!("id" in third)) throw Error("missing third round");
    expect(third.entries.map((e) => e.name).sort()).toEqual(["A", "B", "C"]);
    expect(third.prize).toBe("Book");
    const nextWinner = await finish(third.id);
    const fourth = await call(third.id, "respin", 1, { excludeWinners: true, additions: [{ name: "D" }] });
    if (!("id" in fourth)) throw Error("missing fourth round");
    expect(fourth.entries.map((e) => e.name)).toEqual(nextWinner === "C" ? ["D"] : ["C", "D"]);
    expect(await call(id, "state")).toMatchObject({ entries: names.map((n) => ({ ...n, weight: 1 })) });
  });

  it("links additions to verified accounts without duplicating the existing roster", async () => {
    const r = raffle();
    const { id } = newWheel(chat, null, 1);
    const imported = await call(id, "import", 1, { sources: [r.id] });
    if (!("matches" in imported)) throw Error("missing import");
    await call(id, "invite", 1, { entries: imported.matches, verify: true });
    const spin = commitSpin(id);
    vi.setSystemTime(spin.reveal_ms!);
    await announceWheel(api, "testbot", id);
    db.addEntry(r.id, 4, "person4", "Member 4");
    const options = await call(id, "respinOptions");
    expect(JSON.stringify(options)).not.toContain("userId");
    const all = await call(id, "import", 1, { sources: [r.id] });
    if (!("matches" in all) || !all.matches) throw Error("missing import");
    for (const addition of all.matches.filter((e) => e.name !== "Member 4"))
      expect(await call(id, "respin", 1, { additions: [addition] })).toMatchObject({ status: 400 });
    expect(await call(id, "respin", 1, { additions: [{ name: "Guest" }] })).toMatchObject({ status: 400 });
    const search = await call(id, "search", 1, { query: "person4" });
    if (!("matches" in search)) throw Error("missing search");
    expect(search.matches).toHaveLength(1);
    const next = await call(id, "respin", 1, { additions: search.matches });
    if (!("id" in next)) throw Error("missing respin");
    expect(next.entries).toHaveLength(2);
    expect(JSON.parse(wheelById(next.id)!.roster)).toContainEqual({ name: "Member 4", weight: 1, userId: 4 });
  });

  it("saves the prize, captions the photos and preserves each result across respins", async () => {
    const { id } = newWheel(chat, 22, 1);
    const prize = "Tea & <coffee>";
    const title = "Friday @club";
    expect(await call(id, "invite", 1, { entries: names, prize: "x".repeat(129) })).toMatchObject({
      status: 400,
    });
    expect(await call(id, "invite", 1, { entries: names, prize, title })).toMatchObject({ prize, title });
    expect(await call(id, "state", 2)).toMatchObject({ prize, title });
    expect(api.sendPhoto).toHaveBeenCalledOnce();
    const text = send.mock.calls[0][1];
    expect(text).toContain("Tea &amp; &lt;coffee&gt;");
    expect(text).toContain("Hosted by Test &amp; example");
    expect(text).not.toContain("@club");
    expect(await call(id, "respin")).toMatchObject({ status: 400 });
    const first = commitSpin(id);
    expect(await call(id, "cancel")).toMatchObject({ status: 409 });
    vi.setSystemTime(first.reveal_ms!);
    await announceWheel(api, "testbot", id);
    expect(send.mock.calls[1][1]).toContain("Tea &amp; &lt;coffee&gt;");
    expect(api.editMessageMedia).toHaveBeenCalledWith(
      chat,
      123,
      expect.objectContaining({
        type: "photo",
        caption: expect.stringContaining("Draw complete"),
      }),
      expect.objectContaining({
        reply_markup: expect.objectContaining({
          inline_keyboard: [[expect.objectContaining({ url: watchUrl("testbot", id) })]],
        }),
      }),
    );
    const result = wheelView(first, true);
    expect(result.winners![0].prize).toBe(prize);
    expect(await call(id, "respin", 2)).toMatchObject({ status: 403 });
    status.set(1, "member");
    expect(await call(id, "respin")).toMatchObject({ status: 403 });
    status.set(1, "creator");
    await Promise.all([call(id, "respin"), call(id, "respin")]);
    const second = await call(id, "respin", 1, { entries: names, prize: "changed" });
    if (!("id" in second)) throw Error("missing respin");
    expect(second).toMatchObject({ phase: "waiting", round: 2, title, prize, topic: "Topic 22" });
    expect(second.id).not.toBe(id);
    expect(second.entries).toEqual([names[1 - result.target!]].map((e) => ({ ...e, weight: 1 })));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][1]).toContain("Round 2");
    const last = commitSpin(second.id);
    vi.setSystemTime(last.reveal_ms!);
    await announceWheel(api, "testbot", last.id);
    expect(await call(last.id, "respin")).toMatchObject({ status: 400 });
    expect(await call(id, "state", 2)).toMatchObject({
      nextId: last.id,
      winners: result.winners,
      entries: result.entries,
    });
  });

  it("holds the original linked roster across failed, cancelled and successive respins", async () => {
    const r = raffle();
    db.addEntry(r.id, 4, "person4", "Member 4");
    const { id } = newWheel(chat, null, 1);
    const imported = await call(id, "import", 1, { sources: [r.id] });
    if (!("matches" in imported) || !imported.matches) throw Error("missing participants");
    const entries = imported.matches.map(({ ticket }) => ({ ticket, name: "Sam" }));
    await call(id, "invite", 1, { entries, verify: true, tag: false });
    const drawAndPublish = async (wheel: string) => {
      const result = commitSpin(wheel);
      vi.setSystemTime(result.reveal_ms!);
      await announceWheel(api, "testbot", wheel);
      return JSON.parse(result.roster)[JSON.parse(result.outcomes!)[0].index].userId;
    };
    const first = await drawAndPublish(id);
    send.mockRejectedValueOnce(new Error("unavailable"));
    expect(await call(id, "respin")).toMatchObject({ status: 502 });
    const openRound = async (previous: string) => {
      const next = await call(previous, "respin", 1, { entries: names, tag: true, verify: false });
      if (!("id" in next)) throw Error("missing respin");
      const wheel = wheelById(next.id)!;
      expect(wheel).toMatchObject({ verify: 1, tag: 0, previous_id: previous });
      return next;
    };
    const cancelled = await openRound(id);
    await call(cancelled.id, "cancel");
    const second = await openRound(id);
    expect(second.id).not.toBe(cancelled.id);
    expect(second.entries).toHaveLength(2);
    const another = await drawAndPublish(second.id);
    const last = await openRound(second.id);
    expect(last.entries).toHaveLength(1);
    const third = await drawAndPublish(last.id);
    expect([first, another, third].sort()).toEqual([2, 3, 4]);
    expect(await call(last.id, "respin")).toMatchObject({ status: 400 });
  });

  it("cancels a draft or a pinned wheel without a winner and cannot restart a cancelled link", async () => {
    const draft = newWheel(chat, null, 1);
    expect(await call(draft.id, "cancel")).toMatchObject({ phase: "cancelled" });
    expect(await call(draft.id, "invite", 1, { entries: names })).toMatchObject({ status: 410 });
    expect(send).not.toHaveBeenCalled();
    const { id } = newWheel(chat, null, 1);
    await call(id, "invite", 1, { entries: names, pin: true });
    expect(await call(id, "cancel", 2)).toMatchObject({ status: 403 });
    expect(await call(id, "cancel")).toMatchObject({ phase: "cancelled" });
    expect(await call(id, "cancel")).toMatchObject({ phase: "cancelled" });
    expect(await call(id, "state", 2)).toMatchObject({ phase: "cancelled", entries: [] });
    expect(api.unpinChatMessage).toHaveBeenCalledExactlyOnceWith(chat, 123);
    expect(api.editMessageMedia).toHaveBeenCalledWith(
      chat,
      123,
      expect.objectContaining({
        caption: expect.stringContaining("cancelled"),
      }),
      expect.objectContaining({ reply_markup: expect.objectContaining({ inline_keyboard: [] }) }),
    );
    expect(() => commitSpin(id)).toThrow("cancelled");
    expect(await call(id, "spin")).toMatchObject({ status: 410 });
    expect(send).toHaveBeenCalledOnce();
  });

  it("cancelling a live presentation leaves the linked raffle open", async () => {
    const r = raffle();
    const { id } = newWheel(chat, null, 1, r.id);
    expect(await call(id, "invite", 1, { prize: "changed" })).toMatchObject({ prize: "A · B" });
    await call(id, "cancel");
    expect(spinInvitedRaffle(r.id)).toBe(false);
    expect(db.getRaffleById(r.id)?.status).toBe("open");
    expect(db.getEntryCount(r.id)).toBe(2);
    expect(newWheel(chat, null, 1, r.id).id).not.toBe(id);
  });

  it("imports only the five newest eligible lists in this group and preserves linked accounts", async () => {
    const first = raffle();
    const recent = Array.from({ length: 5 }, (_, index) =>
      raffle({ title: "Draw " + index, thread_id: 100 + index }),
    );
    const hidden = raffle({ anonymous: 1 });
    const other = raffle({ chat_id: chat - 1 });
    const newest = recent[4];
    db.addEntry(newest.id, 4, "person4", "Member 4");
    db.getDb()
      .prepare("UPDATE raffle_entries SET user_display_name='New Name' WHERE raffle_id=? AND user_id=2")
      .run(newest.id);
    db.markRaffleDrawn(newest.id);
    const { id } = newWheel(chat, null, 1);
    const list = await call(id, "import");
    if (!("sources" in list) || !list.sources) throw Error("missing sources");
    const ids = list.sources.map((r) => r.id);
    expect(ids).toEqual(recent.map((r) => r.id).reverse());
    expect(list.sources[0].participants).toBe(3);
    for (const bad of [other.id, hidden.id, first.id]) {
      expect(await call(id, "import", 1, { sources: [newest.id, bad] })).toMatchObject({ status: 400 });
    }
    const imported = await call(id, "import", 1, { sources: ids.reverse() });
    if (!("matches" in imported) || !imported.matches) throw Error("missing participants");
    expect(imported.matches).toHaveLength(3);
    expect(imported.matches).toContainEqual({
      name: "New Name",
      username: "person2",
      ticket: expect.any(String),
    });
    expect(JSON.stringify(imported)).not.toContain("userId");
    expect(send).not.toHaveBeenCalled();
    const search = await call(id, "search", 1, { query: "person2" });
    if (!("matches" in search)) throw Error("missing search result");
    expect(search.matches[0].ticket).toBe(imported.matches.find((m) => m.username === "person2")!.ticket);
    const next = await call(id, "invite", 1, { entries: imported.matches, verify: true });
    expect(next).toMatchObject({ phase: "waiting" });
    expect(JSON.parse(wheelById(id)!.roster)).toContainEqual({ userId: 2, name: "New Name", weight: 1 });
    expect(await call(id, "import")).toMatchObject({ status: 400 });
    expect(await call(newWheel(chat, null, 1, recent[0].id).id, "import")).toMatchObject({ status: 400 });
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("applies pin=%s and notify=%s to the invitation once", async (pin, notify) => {
    const { id } = newWheel(chat, 42, 1);
    const options = { entries: names, pin, notify };
    await call(id, "invite", 1, options);
    await call(id, "invite", 1, options);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][2]).toMatchObject({
      message_thread_id: 42,
      disable_notification: pin || !notify,
    });
    expect(pinMessage).toHaveBeenCalledTimes(pin ? 1 : 0);
    if (pin) expect(pinMessage).toHaveBeenCalledWith(chat, 123, { disable_notification: !notify });
  });

  it("reports pin failure without losing the existing raffle invitation or sending duplicates", async () => {
    const { id } = newWheel(chat, null, 1, raffle().id);
    pinMessage.mockRejectedValueOnce(new Error("permission denied"));
    const response = await call(id, "invite", 1, { pin: true });
    expect(response).toMatchObject({ phase: "waiting", notice: expect.stringContaining("Couldn’t pin") });
    expect(await call(id, "invite", 1, { pin: true })).toMatchObject({ phase: "waiting" });
    expect(send).toHaveBeenCalledOnce();
    expect(pinMessage).toHaveBeenCalledOnce();
    expect(await call(id, "spin")).toMatchObject({ phase: "spinning" });
  });

  it("only offers known members from this group and binds links to their wheel", async () => {
    raffle();
    const { id } = newWheel(chat, null, 1);
    const second = newWheel(chat, null, 1);
    const found = await call(id, "search", 1, { query: "@person" });
    if (!("matches" in found)) throw Error("missing matches");
    expect(found.scope).toBe("Known raffle participants");
    expect(found.matches).toHaveLength(2);
    expect(JSON.stringify(found)).not.toContain("userId");
    const entries = found.matches.map((m, i) => ({ name: "Name " + i, ticket: m.ticket }));
    expect(await call(second.id, "invite", 1, { entries })).toMatchObject({ status: 400 });
    expect(await call(id, "invite", 1, { entries: names, verify: true })).toMatchObject({ status: 400 });
    expect(await call(id, "invite", 1, { entries: [entries[0], entries[0]] })).toMatchObject({ status: 400 });
    expect(send).not.toHaveBeenCalled();
    await call(id, "invite", 1, { entries, verify: true });
    status.set(2, "left");
    expect(await call(id, "spin")).toMatchObject({ status: 400 });
    status.set(2, "member");
    expect(await call(id, "spin")).toMatchObject({ phase: "spinning" });
    const w = wheelById(id)!;
    vi.setSystemTime(w.reveal_ms!);
    await announceWheel(api, "testbot", id);
    expect(send.mock.calls.at(-1)?.[1]).toMatch(/tg:\/\/user\?id=[23]/);
    expect(JSON.stringify(await call(id, "state", 3))).not.toContain("ticket");
  });

  it("lets the host turn off winner mentions even when every account is linked", async () => {
    raffle();
    const { id } = newWheel(chat, null, 1);
    const found = await call(id, "search", 1, { query: "Member" });
    if (!("matches" in found)) throw Error("missing matches");
    const entries = found.matches.map(({ ticket, name }) => ({ ticket, name }));
    expect(await call(id, "invite", 1, { entries, tag: false, verify: true })).toMatchObject({
      phase: "waiting",
    });
    const draw = commitSpin(id);
    vi.setSystemTime(draw.reveal_ms!);
    await announceWheel(api, "testbot", id);
    const text = send.mock.calls.at(-1)?.[1];
    expect(text).toContain("Member");
    expect(text).not.toContain("tg://");
  });

  it("handles repeated invite and spin requests once, delays delivery and reuses the saved winner", async () => {
    const { id } = newWheel(chat, 44, 1);
    const entries = [{ name: "<A> @fake" }, { name: "<B> @fake" }];
    await Promise.all([call(id, "invite", 1, { entries }), call(id, "invite", 1, { entries })]);
    expect(send).toHaveBeenCalledTimes(1);
    const [a, b] = await Promise.all([call(id, "spin"), call(id, "spin")]);
    expect(a).toEqual(b);
    const wheel = wheelById(id)!;
    const start = wheel.start_ms!,
      end = wheel.reveal_ms!;
    expect(wheelView(wheel, false, start + 100).target).toBeUndefined();
    expect(wheelView(wheel, false, end - 1).winners).toBeUndefined();
    const done = wheelView(wheel, false, end);
    expect(wheelView(wheel, false, start + 3500).target).toEqual(done.winners![0].index);
    expect(commitSpin(id, end + 1).outcomes).toBe(wheel.outcomes);
    await expect(announceWheel(api, "testbot", id)).rejects.toThrow("reveal");
    const jobs = db.getDb().prepare("select * from jobs where type='announce_wheel'").all() as {
      run_after: string;
    }[];
    expect(jobs.length).toBe(1);
    expect(Date.parse(jobs[0].run_after + "Z")).toBeGreaterThanOrEqual(end);
    vi.setSystemTime(end + 200);
    await announceWheel(api, "testbot", id);
    await announceWheel(api, "testbot", id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatch(/&lt;[AB]&gt; @\u200b/);
    expect(send.mock.calls[1][1]).not.toContain("tg://");
    expect(await call(id, "state", 2)).toMatchObject({ winners: done.winners, posted: true });
  });

  it("keeps referral weights, prizes, anonymity and a single draw across automatic and manual starts", async () => {
    const r = raffle({ anonymous: 1, referral_enabled: 1 });
    db.createReferralLink(r.id, 2, "Member 2", chat, "link");
    db.getDb().prepare("UPDATE referral_links SET bonus_entries=3").run();
    const w = newWheel(chat, null, 1, r.id);
    expect(spinInvitedRaffle(r.id)).toBe(false);
    expect(w.thread_id).toBe(22);
    expect(await call(w.id, "invite")).toMatchObject({
      entries: [
        { name: "#1", weight: 4 },
        { name: "#2", weight: 1 },
      ],
    });
    db.addEntry(r.id, 4, "person4", "Member 4");
    expect(spinInvitedRaffle(r.id)).toBe(true);
    expect(spinInvitedRaffle(r.id)).toBe(false);
    const committed = commitSpin(w.id);
    const scene = replayScene(committed);
    expect(scene).toMatchObject({ anonymous: true, winnerCount: 2, prize: "A" });
    expect(JSON.stringify(scene)).not.toContain("userId");
    const layout = wheelLayout(scene);
    expect(layout.segments.map((s) => s.length)).toEqual([4 / 6, 1 / 6, 1 / 6]);
    expect(layout.center).toBeCloseTo([0, 5 / 12, 7 / 12][scene.index]);
    const before = wheelView(committed, false, committed.reveal_ms! - 1);
    expect(JSON.stringify(before)).not.toContain("Member");
    expect(before.entries).toHaveLength(3);
    expect(db.getUnannouncedDrawnRaffles()).toHaveLength(0);
    expect(db.getGroupStats(chat).topWinners).toHaveLength(0);
    const winners = db.getWinnersForRaffle(r.id);
    expect(winners).toHaveLength(2);
    expect(db.getDb().prepare("select * from jobs where type='notify_winners'").all()).toHaveLength(0);
    vi.setSystemTime(committed.reveal_ms!);
    const result = wheelView(committed, false);
    expect(result.winners!.map((o) => result.entries[o.index].name)).toEqual(
      winners.map((w) => w.user_display_name),
    );
    expect(result.winners!.map((o) => o.prize)).toEqual(["A", "B"]);
    await announceWheel(api, "testbot", w.id);
    expect(sendWinnerPost).toHaveBeenCalledOnce();
    expect(db.getDb().prepare("select * from jobs where type='post_wheel_video'").all()).toHaveLength(1);
    expect(db.getDb().prepare("select * from jobs where type='notify_winners'").all()).toHaveLength(1);
    expect(db.getRaffleById(r.id)?.announced).toBe(1);
  });

  it("expires abandoned lists and never spins a cancelled raffle", async () => {
    const r = raffle();
    const { id } = newWheel(chat, null, 1, r.id);
    await call(id, "invite");
    db.getDb().prepare("UPDATE raffles SET status='closed' WHERE id=?").run(r.id);
    expect(await call(id, "spin")).toMatchObject({ status: 400 });
    const draft = newWheel(chat, null, 1);
    vi.setSystemTime(Date.now() + 86401000);
    pruneWheels(720);
    expect(wheelById(draft.id)).toBeUndefined();
    expect(wheelById(id)).toBeUndefined();
  });
});
