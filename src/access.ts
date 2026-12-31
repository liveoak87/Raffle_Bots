import type { Context } from "grammy";
import type { ChatMember } from "grammy/types";
import * as db from "./database";

export interface GroupManagementAccess {
  allowed: boolean;
  isAdmin: boolean;
  isOwner: boolean;
}

// Channel moderators don't necessarily have the right to publish.
export function canPublishRaffles(member: ChatMember, chatType: db.BotGroup["chat_type"]): boolean {
  return member.status === "creator" ||
    (member.status === "administrator" && (chatType !== "channel" || member.can_post_messages === true));
}

export async function getGroupManagementAccess(
  api: Context["api"],
  chatId: number,
  userId: number
): Promise<GroupManagementAccess> {
  try {
    const member = await api.getChatMember(chatId, userId);
    const isOwner = member.status === "creator";
    const isAdmin = isOwner || member.status === "administrator";

    if (!isAdmin) {
      db.forgetUserAdminGroup(userId, chatId);
      return { allowed: false, isAdmin: false, isOwner: false };
    }

    const group = db.getBotGroup(chatId);
    // Deep links can name an untracked chat. Never treat an unknown channel
    // as a group or allow a channel inbox to become a destination.
    if (!group) {
      const chat = await api.getChat(chatId);
      if (chat.type === "private" || chat.type === "channel" || chat.is_direct_messages) {
        return { allowed: false, isAdmin, isOwner: false };
      }
    } else if (!canPublishRaffles(member, group.chat_type) ||
        (group.chat_type === "channel" && (!group.channel_can_post || group.bot_status !== "administrator"))) {
      db.forgetUserAdminGroup(userId, chatId);
      return { allowed: false, isAdmin, isOwner: false };
    }

    db.rememberUserAdminGroup(
      userId,
      chatId,
      isOwner ? "creator" : "administrator"
    );

    if (isOwner) return { allowed: true, isAdmin: true, isOwner: true };

    const mode = db.getGroupAccessMode(chatId);
    const allowed =
      mode === "all_admins" ||
      (mode === "selected_admins" && db.isSelectedGroupAdmin(chatId, userId));
    return { allowed, isAdmin: true, isOwner: false };
  } catch {
    return { allowed: false, isAdmin: false, isOwner: false };
  }
}

export async function canManageGroup(
  api: Context["api"],
  chatId: number,
  userId: number
): Promise<boolean> {
  return (await getGroupManagementAccess(api, chatId, userId)).allowed;
}

export async function isGroupOwner(
  api: Context["api"],
  chatId: number,
  userId: number
): Promise<boolean> {
  return (await getGroupManagementAccess(api, chatId, userId)).isOwner;
}
