import { InlineKeyboard, type Api, type Context } from "grammy";
import * as db from "./database";
import { getGroupManagementAccess } from "./access";
import { escapeHtml, formatWinnersMessage } from "./helpers";
import { sendWinnerPost } from "./banners";
import { enqueueOnce } from "./jobs";
import { newWheel, roster, wheelById, WheelError, type Wheel } from "./liveWheel";

export function wheelEnabled() {
  return !!process.env.WHEEL_ORIGIN && !!process.env.WHEEL_BRIDGE_SECRET;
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

export async function postInvitation(api: Api, botName: string, w: Wheel, silent = false) {
  const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : null;
  const title = raffle ? escapeHtml(raffle.title) : "Live wheel draw";
  const subtitle = raffle ? "Watch the raffle draw live." : roster(w).length + " names on the wheel.";
  const msg = await api.sendMessage(
    w.chat_id,
    "🎡 <b>" + title + "</b>\n\n" + subtitle + " Tap below to join the audience.",
    {
      parse_mode: "HTML",
      disable_notification: silent,
      ...(w.thread_id ? { message_thread_id: w.thread_id } : {}),
      reply_markup: new InlineKeyboard().url("🎡 Watch live draw", watchUrl(botName, w.id)),
    },
  );
  return msg.message_id;
}

export async function announceWheel(api: Api, botName: string, id: string) {
  const w = wheelById(id);
  if (!w || w.posted || !w.reveal_ms) return;
  if (Date.now() < w.reveal_ms) throw new Error("Waiting for the reveal");
  const raffle = w.raffle_id ? db.getRaffleById(w.raffle_id) : undefined;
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
    enqueueOnce("notify_winners", { raffleId: raffle.id });
  } else {
    const winner = roster(w)[JSON.parse(w.outcomes!)[0].index];
    const label = escapeHtml(winner.name).replaceAll("@", "@\u200b");
    const mention =
      w.tag && winner.userId ? '<a href="tg://user?id=' + winner.userId + '">' + label + "</a>" : label;
    const send = (thread: number | null) =>
      api.sendMessage(w.chat_id, "🏆 <b>Wheel winner</b>\n\n🎉 " + mention, {
        parse_mode: "HTML",
        ...(thread ? { message_thread_id: thread } : {}),
        link_preview_options: { is_disabled: true },
        reply_markup: new InlineKeyboard().url("Replay draw", watchUrl(botName, id)),
      });
    try {
      await send(w.thread_id);
    } catch (e) {
      if (!w.thread_id || !(e as { description?: string }).description?.includes("TOPIC_CLOSED")) throw e;
      await send(null);
    }
  }
  db.getDb().prepare("UPDATE live_wheels SET posted=1 WHERE id=?").run(id);
  if (w.message_id)
    await api
      .editMessageReplyMarkup(w.chat_id, w.message_id, {
        reply_markup: new InlineKeyboard().url("🎡 Replay draw", watchUrl(botName, id)),
      })
      .catch(() => {});
}
