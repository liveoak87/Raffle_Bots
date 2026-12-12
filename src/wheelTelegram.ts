import { InlineKeyboard, type Api, type Context } from "grammy";
import * as db from "./database";
import { getGroupManagementAccess } from "./access";
import { escapeHtml, formatWinnersMessage } from "./helpers";
import { sendWinnerPost, withBanner } from "./banners";
import { parsePrizes } from "./types";
import { enqueueOnce } from "./jobs";
import { newWheel, roster, wheelById, WheelError, type Wheel } from "./liveWheel";

export function wheelEnabled() {
  return !!process.env.WHEEL_ORIGIN && !!(process.env.WHEEL_BRIDGE_KEY_FILE || process.env.WHEEL_BRIDGE_SECRET);
}

export function hasMembership(member: Awaited<ReturnType<Api["getChatMember"]>>) {
  return (
    !member.user.is_bot &&
    (member.status === "member" ||
      member.status === "administrator" ||
      member.status === "creator" ||
      (member.status === "restricted" && member.is_member))
  );
}

export function watchUrl(botName: string, id: string) {
  return (
    "https://t.me/" +
    botName +
    (process.env.WHEEL_MAIN_APP === "1" ? "?startapp=" : "?start=") +
    "wheel_" +
    id
  );
}

function launchKeyboard(w: Wheel, text: string) {
  return new InlineKeyboard().webApp(text, process.env.WHEEL_ORIGIN + "/?wheel=" + w.id);
}

export async function wheelLaunch(ctx: Context, chatId: number, threadId: number | null, raffleId?: number) {
  if (!ctx.from || !ctx.chat || !wheelEnabled()) return;
  if (!(await getGroupManagementAccess(ctx.api, chatId, ctx.from.id)).allowed) {
    await ctx.reply("Only authorized group admins can start a wheel.");
    return;
  }
  let w: Wheel;
  try {
    w = newWheel(chatId, threadId, ctx.from.id, raffleId);
  } catch (err) {
    if (err instanceof WheelError) {
      await ctx.reply(err.message);
      return;
    }
    throw err;
  }
  const text =
    "🎡 " +
    (db.getBotGroup(chatId)?.title || "Group") +
    " · " +
    (raffleId ? "Live raffle draw" : "Add names and invite your group.");
  try {
    await ctx.api.sendMessage(ctx.from.id, text, { reply_markup: launchKeyboard(w, "🎡 Open wheel") });
  } catch {
    if (ctx.chat.type === "private") {
      await ctx.reply("Couldn't open the wheel. Please try again.");
      return;
    }
    await ctx.reply("Open the bot privately to set up your wheel.", {
      ...(threadId ? { message_thread_id: threadId } : {}),
      reply_markup: new InlineKeyboard().url(
        "Open bot",
        "https://t.me/" + ctx.me.username + "?start=wheel_" + w.id,
      ),
    });
  }
}

export async function wheelStart(ctx: Context, id: string) {
  const w = wheelById(id);
  if (
    !wheelEnabled() ||
    !w ||
    !ctx.from ||
    ctx.chat?.type !== "private" ||
    (!w.message_id && ctx.from.id !== w.host_id && !w.raffle_id)
  ) {
    await ctx.reply("This wheel is unavailable.");
    return;
  }
  await ctx.reply(w.message_id ? "🎡 Open the wheel to follow the draw." : "🎡 Set up your wheel.", {
    reply_markup: launchKeyboard(
      w,
      w.start_ms ? "Watch draw" : w.message_id ? "Watch live draw" : "Open wheel",
    ),
  });
}

function plain(value: string, limit: number) {
  const chars = Array.from(value);
  const text = chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : value;
  return escapeHtml(text).replaceAll("@", "@\u200b");
}

function caption(w: Wheel, winner?: string) {
  const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : undefined;
  const prize = raffle ? parsePrizes(raffle).join(" · ") : w.prize;
  const count = raffle?.max_winners ?? 1;
  const lines = ["🎡 <b>" + plain(raffle?.title || w.title || "Live wheel draw", 80) + "</b>"];
  if (w.round > 1) lines.push("↻ Respin · Round " + w.round);
  lines.push("");
  if (prize)
    lines.push(
      "🎁 <b>Prize" +
        (raffle?.prizes && parsePrizes(raffle).length > 1 ? "s" : "") +
        "</b> · " +
        plain(prize, 128),
    );
  if (winner) {
    lines.push("🏆 <b>Winner</b> · " + winner, "", "🎉 Congratulations!");
  } else if (w.cancelled_ms) {
    lines.push("This wheel was cancelled. No winner was drawn.");
  } else {
    lines.push(
      "👥 <b>Participants</b> · " + (raffle && !w.start_ms ? db.getEntryCount(raffle.id) : roster(w).length),
      "🏆 <b>Winners</b> · " + count,
    );
    if (w.host_name) lines.push("", "<i>Hosted by " + plain(w.host_name, 60) + "</i>");
    lines.push(
      "",
      w.start_ms ? "🎉 Draw complete." : "Tap below to watch the draw live.",
    );
  }
  return lines.join("\n");
}

export async function postInvitation(api: Api, botName: string, w: Wheel, silent = false) {
  const msg = await withBanner("wheel_open", (photo) =>
    api.sendPhoto(w.chat_id, photo, {
      caption: caption(w),
      parse_mode: "HTML",
      disable_notification: silent,
      ...(w.thread_id ? { message_thread_id: w.thread_id } : {}),
      reply_markup: new InlineKeyboard().url("🎡 Watch live draw", watchUrl(botName, w.id)),
    }),
  );
  return msg.message_id;
}

export async function closeInvitation(api: Api, botName: string, w: Wheel) {
  const messageId = w.message_id;
  if (!messageId) return;
  const markup = {
    reply_markup: w.cancelled_ms
      ? { inline_keyboard: [] }
      : new InlineKeyboard().url("🎡 Replay in Mini App", watchUrl(botName, w.id)),
  };
  let notice;
  try {
    await withBanner("wheel_closed", (media) =>
      api.editMessageMedia(
        w.chat_id,
        messageId,
        {
          type: "photo",
          media,
          caption: caption(w),
          parse_mode: "HTML",
        },
        markup,
      ),
    );
  } catch {
    // Preserve replay access even if Telegram no longer permits replacing this photo.
    await api.editMessageReplyMarkup(w.chat_id, messageId, markup).catch(() => {});
    notice = "Couldn’t update the group banner.";
  }
  if (w.pinned) {
    try {
      await api.unpinChatMessage(w.chat_id, messageId);
      db.getDb().prepare("UPDATE live_wheels SET pinned=0 WHERE id=?").run(w.id);
    } catch {
      notice = "Couldn’t unpin the invitation.";
    }
  }
  return notice;
}

export async function announceWheel(api: Api, botName: string, id: string) {
  const w = wheelById(id);
  if (!w || w.posted || !w.reveal_ms) return;
  if (Date.now() < w.reveal_ms) throw new Error("Waiting for the reveal");
  const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : undefined;
  let replyTo: number | undefined;
  if (raffle) {
    if (!raffle.announced) {
      const winners = db.getWinnersForRaffle(raffle.id);
      db.recordAnnounceAttempt(raffle.id);
      await sendWinnerPost(
        api,
        w.chat_id,
        formatWinnersMessage(raffle, winners, db.getChatLanguage(w.chat_id)),
        w.thread_id,
      );
      db.markRaffleAnnounced(raffle.id);
    }
  } else {
    const winner = roster(w)[JSON.parse(w.outcomes!)[0].index];
    const label = plain(winner.name, 128);
    const mention =
      w.tag && winner.userId ? '<a href="tg://user?id=' + winner.userId + '">' + label + "</a>" : label;
    const send = (thread: number | null) =>
      withBanner("wheel_drawn", (photo) =>
        api.sendPhoto(w.chat_id, photo, {
          caption: caption(w, mention),
          parse_mode: "HTML",
          ...(thread ? { message_thread_id: thread } : {}),
          reply_markup: new InlineKeyboard().url("🎡 Open wheel", watchUrl(botName, id)),
        }),
      );
    try {
      replyTo = (await send(w.thread_id)).message_id;
    } catch (e) {
      if (!w.thread_id || !(e as { description?: string }).description?.includes("TOPIC_CLOSED")) throw e;
      await send(null);
    }
  }
  db.getDb().transaction(() => {
    db.getDb().prepare("UPDATE live_wheels SET posted=1 WHERE id=?").run(id);
    enqueueOnce("post_wheel_video", { id, replyTo }, { maxAttempts: 3 });
    if (raffle) enqueueOnce("notify_winners", { raffleId: raffle.id });
  })();
  const notice = await closeInvitation(api, botName, w);
  if (notice) console.warn(notice);
}
