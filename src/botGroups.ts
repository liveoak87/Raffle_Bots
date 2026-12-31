import type { Api, Context, NextFunction } from "grammy";
import type { Chat, ChatFullInfo, ChatMember } from "grammy/types";
import { canPublishRaffles } from "./access";
import { resolveTemplateThreadId } from "./forumTopics";
import * as db from "./database";

function syncChannelAdmin(channelId: number, member: ChatMember): void {
  if (member.user.is_bot) return;
  if (canPublishRaffles(member, "channel")) {
    // Supplement a populated picker. First-time users still need the full scan.
    if (db.getUserAdminGroups(member.user.id).length) {
      db.rememberUserAdminGroup(member.user.id, channelId, member.status === "creator" ? "creator" : "administrator");
    }
  } else {
    db.forgetUserAdminGroup(member.user.id, channelId);
  }
}

export async function trackChannel(
  api: Api,
  botId: number,
  channel: Chat.ChannelChat,
  membership?: ChatMember
): Promise<boolean> {
  const member = membership ?? await api.getChatMember(channel.id, botId);
  if (member.status !== "administrator" && member.status !== "member") {
    db.removeBotGroup(channel.id);
    return false;
  }

  const previous = db.getBotGroup(channel.id);
  const canPost = canPublishRaffles(member, "channel");
  db.upsertBotGroup(channel.id, channel.title, member.status, "channel", canPost);
  if (canPost && !previous?.channel_can_post) {
    // A discussion admin has no implied access to the broadcast channel.
    // If Telegram can't list admins, the private refresh still checks each user.
    const admins = await api.getChatAdministrators(channel.id).catch(() => []);
    for (const admin of admins) syncChannelAdmin(channel.id, admin);
  }
  return canPost;
}

/** Consume channel posts as discovery signals only. Never run their text as commands. */
export async function channelUpdates(ctx: Context, next: NextFunction): Promise<void> {
  const chat = ctx.chat;
  if (chat?.is_direct_messages) return;
  if (chat?.type !== "channel") return next();

  if (ctx.myChatMember) {
    await trackChannel(ctx.api, ctx.me.id, chat, ctx.myChatMember.new_chat_member);
    return;
  }
  if (ctx.channelPost) {
    const existing = db.getBotGroup(chat.id);
    if (existing?.chat_type !== "channel" || existing.title !== chat.title) {
      await trackChannel(ctx.api, ctx.me.id, chat);
    }
    return;
  }
  if (ctx.chatMember) {
    const { old_chat_member: before, new_chat_member: after } = ctx.chatMember;
    if (canPublishRaffles(before, "channel") || canPublishRaffles(after, "channel")) {
      syncChannelAdmin(chat.id, after);
    }
  }
  // Entry buttons and referral joins use the same handlers as group raffles.
  await next();
}

/** Recover channels added before the bot began handling channel membership. */
export async function recoverLinkedChannel(
  api: Api,
  botId: number,
  chat: ChatFullInfo
): Promise<number | undefined> {
  if (chat.type !== "supergroup") return;
  const id = chat.is_direct_messages ? chat.parent_chat?.id : chat.linked_chat_id;
  if (!id || id === chat.id) return;
  if (db.getBotGroup(id)?.chat_type === "channel") return id;

  // Only follow the link from a supergroup to a channel, never the reverse.
  const channel = chat.parent_chat ?? await api.getChat(id);
  if (channel.type !== "channel") return;
  return await trackChannel(api, botId, channel) ? id : undefined;
}

/** Refresh one existing destination without losing its record on a Telegram failure. */
export async function refreshBotGroup(
  api: Api,
  botId: number,
  chatId: number,
  title: string
): Promise<"refreshed" | "skipped"> {
  try {
    const chat = await api.getChat(chatId);
    if (chat.type === "private") return "skipped";
    if (chat.type === "channel") {
      return await trackChannel(api, botId, chat) ? "refreshed" : "skipped";
    }
    if (chat.is_direct_messages) {
      // Older versions tracked a channel's inbox as a regular supergroup.
      db.removeBotGroup(chatId);
      await recoverLinkedChannel(api, botId, chat);
      return "skipped";
    }

    const member = await api.getChatMember(chatId, botId);
    if (member.status !== "administrator" && member.status !== "member") return "skipped";
    db.upsertBotGroup(chatId, chat.title || title, member.status, chat.type);
    await recoverLinkedChannel(api, botId, chat).catch(() => undefined);
    return "refreshed";
  } catch {
    return "skipped";
  }
}

/** Previews, manual sends and recurring posts must use the same destination. */
export function templateDestination(chatId: number, templateThreadId: number | null) {
  const chat = db.getBotGroup(chatId);
  if (chat?.chat_type === "channel") {
    return { threadId: null, label: `📣 ${chat.title} (Channel)`, isChannel: true };
  }
  const defaults = db.getGroupDefaults(chatId);
  const threadId = resolveTemplateThreadId(templateThreadId, defaults?.thread_id);
  const label = threadId
    ? db.getForumTopicName(chatId, threadId) ||
      (defaults?.thread_id === threadId ? defaults.thread_name : null) ||
      "Saved raffle topic"
    : "General";
  return { threadId, label, isChannel: false };
}
