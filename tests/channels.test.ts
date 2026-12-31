import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiResponse, ChatMember } from "grammy/types";
import * as db from "../src/database";
import { canManageGroup } from "../src/access";
import { refreshBotGroup, templateDestination } from "../src/botGroups";
import { handleDrawCallback, handleEnterCallback, handleLeaveCallback } from "../src/commands";
import { getActiveWizard, cancelWizard } from "../src/wizard";
import { GROUP, USER, workflowHarness } from "./workflowHarness";

const CHANNEL = -1007712345678;
const INBOX = -2077712345678;
const channel = { type: "channel" as const, id: CHANNEL, title: "News & Events" };
const discussion = { type: "supergroup" as const, id: GROUP, title: "News Chat", linked_chat_id: CHANNEL };
const owner = { id: USER, first_name: "Owner", is_bot: false };
const botUser = { id: 1234, first_name: "Raffle", is_bot: true };
const publisher = { status: "administrator", can_post_messages: true, user: botUser } as ChatMember;

describe("broadcast channel raffles", () => {
  let h: ReturnType<typeof workflowHarness>;
  let channelUser: ChatMember;
  let botMember: ChatMember;
  let unreachable: boolean;

  beforeEach(() => {
    db.initDatabase(":memory:");
    h = workflowHarness();
    channelUser = { status: "creator", user: owner, is_anonymous: false };
    botMember = publisher;
    unreachable = false;
    h.bot.api.config.use(async (prev, method, payload, signal): Promise<ApiResponse<any>> => {
      const p = payload as Record<string, unknown>;
      if (method === "getChat" && p.chat_id === GROUP) return { ok: true, result: discussion };
      if (method === "getChatMember" && p.chat_id === GROUP && p.user_id === botUser.id) {
        return { ok: true, result: { status: "administrator", user: botUser } };
      }
      if (method === "getChat" && p.chat_id === INBOX) {
        return { ok: true, result: { type: "supergroup", id: INBOX, title: channel.title, is_direct_messages: true, parent_chat: channel } };
      }
      if (p.chat_id === CHANNEL) {
        if (unreachable) return { ok: false, error_code: 403, description: "Inaccessible" };
        if (method === "getChat") return { ok: true, result: { ...channel, linked_chat_id: GROUP } };
        if (method === "getChatMember") return { ok: true, result: p.user_id === botUser.id ? botMember : channelUser };
        if (method === "getChatAdministrators") return { ok: true, result: [channelUser] };
      }
      return prev(method, payload, signal);
    });
    h.bot.callbackQuery(/^enter_/, handleEnterCallback);
    h.bot.callbackQuery(/^leave_/, handleLeaveCallback);
    h.bot.callbackQuery(/^draw_/, handleDrawCallback);
  });

  afterEach(async () => {
    await cancelWizard(USER);
    db.getDb().close();
    vi.useRealTimers();
  });

  function picker() {
    return h.calls.at(-1)?.payload.reply_markup.inline_keyboard.flat();
  }

  async function membership(member: ChatMember) {
    const before = botMember;
    botMember = member;
    await h.bot.handleUpdate({
      update_id: 12,
      my_chat_member: { chat: channel, from: owner, date: 1, old_chat_member: before, new_chat_member: member },
    });
  }

  it("upgrades a pre-channel database without changing existing groups, roles or defaults", () => {
    const directory = mkdtempSync(join(tmpdir(), "raffle-channel-"));
    const filename = join(directory, "before.db");
    db.getDb().close();
    try {
      db.initDatabase(filename);
      db.upsertBotGroup(GROUP, discussion.title, "administrator");
      db.setChatTimezone(GROUP, "America/New_York");
      db.setGroupAccessMode(GROUP, "owner_only");
      db.rememberUserAdminGroup(USER, GROUP, "creator");
      db.upsertGroupDefaults(GROUP, { thread_id: 123, thread_name: "Events" });
      db.getDb().exec("ALTER TABLE bot_groups DROP COLUMN chat_type; ALTER TABLE bot_groups DROP COLUMN channel_can_post");
      db.getDb().close();
      db.initDatabase(filename);
      expect(db.getUserAdminGroups(USER)).toMatchObject([{
        chat_id: GROUP, chat_type: "group", title: discussion.title, admin_role: "creator", timezone: "America/New_York",
      }]);
      expect(db.getGroupAccessMode(GROUP)).toBe("owner_only");
      expect(templateDestination(GROUP, null)).toMatchObject({ threadId: 123, label: "Events" });
    } finally {
      db.getDb().close();
      rmSync(directory, { recursive: true, force: true });
      db.initDatabase(":memory:");
    }
  });

  it("lets an admin privately identify a quiet channel without publishing or trusting the shared title", async () => {
    await h.rawClick("admin_find_channel", 1);
    const request = h.calls.at(-1)?.payload.reply_markup.keyboard[0][0].request_chat;
    expect(request).toMatchObject({ chat_is_channel: true, bot_is_member: true });
    await h.bot.handleUpdate({ update_id: 33, message: {
      chat: { id: USER, type: "private", first_name: "Owner" }, from: owner, message_id: 22, date: 1,
      chat_shared: { chat_id: CHANNEL, request_id: request.request_id, title: "Stale name" },
    } });
    expect(h.calls.at(-1)?.payload.text).toContain("News &amp; Events Admin Center");
    expect(picker()).toContainEqual(expect.objectContaining({ callback_data: `admin_do_create_${CHANNEL}` }));
    expect(h.calls.filter(c => c.method === "sendMessage").every(c => c.payload.chat_id === USER)).toBe(true);
  });

  it("checks the sender's live role even when Telegram shares a real channel", async () => {
    channelUser = { user: owner, status: "member" };
    await h.bot.handleUpdate({ update_id: 34, message: {
      chat: { id: USER, type: "private", first_name: "Owner" }, from: owner, message_id: 23, date: 1,
      chat_shared: { chat_id: CHANNEL, request_id: 1 },
    } });
    expect(h.calls.at(-1)?.payload.text).toContain("need admin access");
    expect(db.getUserAdminGroups(USER)).toEqual([]);
  });

  it("ignores old topic IDs for previews and posts from a channel template", async () => {
    await membership(publisher);
    db.upsertGroupDefaults(CHANNEL, { thread_id: 123, thread_name: "Old topic" });
    const template = db.createTemplate({
      chat_id: CHANNEL, thread_id: 456, creator_id: USER, name: "Weekly", title: "Weekly giveaway",
      prize: "Prize", prizes: null, max_entries: null, max_winners: 1, duration_minutes: 60,
      sponsor_name: null, anonymous: 0, recurring_interval_minutes: 1440,
    });
    expect(templateDestination(CHANNEL, template.thread_id)).toMatchObject({ threadId: null, isChannel: true });
    await h.rawClick(`tmpl_pick_${template.id}`, 1);
    expect(h.calls.at(-1)?.payload.text).toContain("News &amp; Events (Channel)");
    await h.rawClick(`tmpl_use_confirm_${template.id}`, 1);
    expect(db.getOpenRafflesForChat(CHANNEL)[0]).toMatchObject({ thread_id: null, title: template.title });
    expect(h.calls.find(c => c.method === "sendPhoto")?.payload).not.toHaveProperty("message_thread_id");
  });

  it("recovers the linked channel for an owner who already has a populated group picker", async () => {
    db.upsertBotGroup(GROUP, discussion.title, "administrator");
    db.rememberUserAdminGroup(USER, GROUP, "creator");
    await refreshBotGroup(h.bot.api, botUser.id, GROUP, "");
    await h.text("/manage");
    expect(picker()).toContainEqual({ text: "📣 News & Events (Channel)", callback_data: `admin_group_menu_${CHANNEL}` });
    expect(picker()).toContainEqual({ text: "News Chat", callback_data: `admin_group_menu_${GROUP}` });
    expect(h.calls.some(call => call.method === "editMessageText")).toBe(false);
  });

  it("recovers a linked channel on Refresh before startup finishes and preserves the chosen action", async () => {
    db.upsertBotGroup(GROUP, discussion.title, "administrator");
    await h.rawClick("admin_refresh_create", 1);
    expect(picker()).toContainEqual(expect.objectContaining({ callback_data: `admin_group_create_${CHANNEL}` }));
    expect(db.getUserAdminGroups(USER)).toHaveLength(2);
  });

  it("replaces a legacy channel inbox with its actual parent and ignores inbox messages", async () => {
    db.upsertBotGroup(INBOX, channel.title, "member");
    await refreshBotGroup(h.bot.api, botUser.id, INBOX, "");
    await h.bot.handleUpdate({ update_id: 2, message: {
      chat: { id: INBOX, title: channel.title, type: "supergroup", is_direct_messages: true },
      date: 1, message_id: 1, from: owner, text: "/newraffle",
      entities: [{ type: "bot_command", offset: 0, length: 10 }],
    } });
    expect(db.getActiveBotGroups().map(row => row.chat_id)).toEqual([CHANNEL]);
    expect(h.calls).toEqual([]);
  });

  it("recognizes an existing standalone channel from a post without acting on its text", async () => {
    await h.bot.handleUpdate({ update_id: 1, channel_post: {
      date: 1, message_id: 2, chat: channel, text: "/newraffle",
      entities: [{ type: "bot_command", offset: 0, length: 10 }],
    } });
    expect(db.getBotGroup(CHANNEL)).toMatchObject({ chat_type: "channel", channel_can_post: 1 });
    expect(h.calls).toEqual([]);
    expect(getActiveWizard(USER)).toBeUndefined();
  });

  it("never infers access from a linked group or overrides channel owner restrictions", async () => {
    db.upsertBotGroup(GROUP, discussion.title, "administrator");
    channelUser = { ...publisher, user: owner, can_post_messages: false } as ChatMember;
    await h.rawClick("admin_refresh_menu", 1);
    expect(db.getUserAdminGroups(USER).map(row => row.chat_id)).toEqual([GROUP]);
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(false);
    channelUser = { ...publisher, user: owner };
    db.setGroupAccessMode(CHANNEL, "owner_only");
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(false);
    db.setGroupAccessMode(CHANNEL, "selected_admins");
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(false);
    db.setSelectedGroupAdmin(CHANNEL, USER, true, 100);
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(true);
    expect(db.getUserAdminGroups(USER)).toHaveLength(2);
  });

  it("requires the bot's posting permission, handles demotion and removal, and rejects stale buttons", async () => {
    await membership(publisher);
    await h.text("/manage");
    expect(db.getUserAdminGroups(USER)).toHaveLength(1);
    await membership({ ...publisher, can_post_messages: false } as ChatMember);
    expect(db.getUserAdminGroups(USER)).toHaveLength(0);
    await h.rawClick(`admin_do_create_${CHANNEL}`, 1);
    expect(getActiveWizard(USER)).toBeUndefined();
    await membership(publisher);
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(true);
    await membership({ status: "left", user: botUser });
    expect(db.getBotGroup(CHANNEL)).toBeUndefined();
    expect(await canManageGroup(h.bot.api, CHANNEL, USER)).toBe(false);
  });

  it("rechecks publishing rights before a draft goes live, even without a membership update", async () => {
    await membership(publisher);
    await h.rawClick(`admin_do_create_${CHANNEL}`, 1);
    await h.text("Draft");
    await h.text("Prize");
    await h.click("wiz_winners_1");
    await h.click("wiz_time_none");
    channelUser = { ...publisher, user: owner, can_post_messages: false } as ChatMember;
    await h.click("wiz_opt_create");
    expect(db.getOpenRafflesForChat(CHANNEL)).toEqual([]);
    expect(db.getUserAdminGroups(USER)).toEqual([]);
    expect(h.calls.some(call => call.payload.chat_id === CHANNEL)).toBe(false);
  });

  it("removes the channel from a demoted admin's picker without changing their discussion access", async () => {
    db.upsertBotGroup(GROUP, discussion.title, "administrator");
    db.rememberUserAdminGroup(USER, GROUP, "creator");
    await membership(publisher);
    expect(db.getUserAdminGroups(USER)).toHaveLength(2);
    await h.bot.handleUpdate({ update_id: 45, chat_member: {
      date: 1, from: owner, chat: channel, old_chat_member: channelUser,
      new_chat_member: { status: "member", user: owner },
    } });
    expect(db.getUserAdminGroups(USER).map(row => row.chat_id)).toEqual([GROUP]);
  });

  it("keeps the discussion available on a linked channel error and retains known channels on transient errors", async () => {
    db.upsertBotGroup(GROUP, discussion.title, "administrator");
    unreachable = true;
    await h.rawClick("admin_refresh_menu", 1);
    expect(db.getUserAdminGroups(USER).map(row => row.chat_id)).toEqual([GROUP]);
    expect(db.getBotGroup(CHANNEL)).toBeUndefined();
    db.upsertBotGroup(CHANNEL, channel.title, "administrator", "channel", true);
    expect(await refreshBotGroup(h.bot.api, botUser.id, CHANNEL, "")).toBe("skipped");
    expect(db.getBotGroup(CHANNEL)?.channel_can_post).toBe(1);
  });

  it("publishes, accepts channel button entries and announces the draw in the channel only", async () => {
    vi.useFakeTimers();
    await membership(publisher);
    db.upsertGroupDefaults(CHANNEL, { thread_id: 777, thread_name: "Stale", show_animation: 0 });
    await h.rawClick(`admin_group_menu_${CHANNEL}`, 1);
    expect(h.calls.at(-1)?.payload.text).toContain("News &amp; Events");
    await h.rawClick(`admin_do_create_${CHANNEL}`, 2);
    expect(getActiveWizard(USER)).toMatchObject({ targetChatId: CHANNEL, targetThreadId: null, isChannel: true });
    await h.text("Channel giveaway");
    await h.text("Prize");
    await h.click("wiz_winners_1");
    await h.click("wiz_time_none");
    expect(() => h.button("wiz_opt_destination")).toThrow();
    await h.click("wiz_opt_create");
    const [raffle] = db.getOpenRafflesForChat(CHANNEL);
    expect(raffle).toMatchObject({ thread_id: null, title: "Channel giveaway" });
    const post = h.calls.find(call => call.method === "sendPhoto")!;
    expect(post.payload.reply_markup.inline_keyboard.flat()).toContainEqual(expect.objectContaining({ callback_data: `enter_${raffle.id}` }));
    expect(post.payload).not.toHaveProperty("message_thread_id");
    expect(h.calls.some(call => call.payload.text?.includes("in General"))).toBe(false);

    const entrant = { id: 4433, is_bot: false, first_name: "Reader" };
    async function press(action: string) {
      await h.bot.handleUpdate({ update_id: 42, callback_query: {
        from: entrant, id: "entry", data: `${action}_${raffle.id}`, chat_instance: "example",
        message: { message_id: post.messageId!, date: 1, chat: channel },
      } });
      await vi.advanceTimersByTimeAsync(2600);
    }
    await press("enter");
    expect(db.getEntryCount(raffle.id)).toBe(1);
    await press("leave");
    expect(db.getEntryCount(raffle.id)).toBe(0);
    await press("enter");
    await h.rawClick(`draw_confirm_${CHANNEL}_${raffle.id}`, 33);
    expect(db.getWinnersForRaffle(raffle.id)[0].user_id).toBe(entrant.id);
    const publicPosts = h.calls.filter(call => call.payload.chat_id < 0);
    expect(publicPosts.every(call => call.payload.chat_id === CHANNEL && !call.payload.message_thread_id)).toBe(true);
    expect(publicPosts.filter(call => call.method === "sendPhoto")).toHaveLength(2);
    expect(publicPosts.some(call => call.method === "editMessageCaption")).toBe(true);
    expect(publicPosts.some(call => call.method === "editMessageMedia")).toBe(true);
    expect(db.getRaffleById(raffle.id)).toMatchObject({ status: "drawn", announced: 1 });
  });
});
