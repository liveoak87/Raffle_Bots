import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Api } from "grammy";
import type { TelegramClient } from "@mtcute/node";
import { getDb } from "./database";
import { hasMembership } from "./wheelTelegram";

export interface Match {
  userId: number;
  name: string;
  username: string;
}
let connection: Promise<TelegramClient> | undefined;

async function connect() {
  const { TelegramClient, MemoryStorage } = await import("@mtcute/node");
  const client = new TelegramClient({
    apiId: Number(process.env.TELEGRAM_API_ID),
    apiHash: process.env.TELEGRAM_API_HASH!,
    storage: new MemoryStorage(),
    disableUpdates: true,
    logLevel: 0,
  });
  try {
    const file = process.env.WHEEL_SESSION_FILE;
    const session = file && existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
    const me = await client.start({ botToken: process.env.BOT_TOKEN!, session });
    if (!me.isBot || String(me.id) !== process.env.BOT_TOKEN!.split(":")[0])
      throw new Error("Wrong bot session");
    if (file && !session) writeFileSync(file, await client.exportSession(), { mode: 0o600 });
    return client;
  } catch (error) {
    await client.destroy().catch(() => {});
    throw error;
  }
}

export async function stopSearch() {
  if (connection) await connection.then((c) => c.destroy()).catch(() => {});
  connection = undefined;
}

export async function searchTelegram(chatId: number, query: string): Promise<Match[]> {
  connection ??= connect().catch((e) => {
    connection = undefined;
    throw e;
  });
  const client = await connection;
  const basicGroup = chatId > -1000000000000;
  const results = await client.getChatMembers(chatId, { type: "all", query, limit: basicGroup ? 200 : 12 });
  return results
    .filter((m) => !["left", "banned"].includes(m.status) && !m.user.isDeleted && !m.user.isBot)
    .map((m) => ({ userId: m.user.id, name: m.user.displayName, username: m.user.username || "" }))
    .filter((m) => !basicGroup || (m.name + " " + m.username).toLowerCase().includes(query.toLowerCase()))
    .slice(0, 10);
}

export async function findMembers(api: Api, chatId: number, query: string) {
  if (process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH) {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const matches = await Promise.race([
        searchTelegram(chatId, query),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Search timeout")), 6500);
        }),
      ]);
      if (matches.length) return { matches, scope: "Group members" };
    } catch {
      console.warn("Wheel member search unavailable. Using this group's raffle entries.");
    } finally {
      clearTimeout(timeout);
    }
  }
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT e.user_id FROM raffle_entries e
    JOIN raffles r ON r.id=e.raffle_id WHERE r.chat_id=? AND r.anonymous=0
    AND instr(lower(e.user_display_name || ' ' || e.user_name),lower(?))>0 LIMIT 8`,
    )
    .all(chatId, query) as { user_id: number }[];
  const matches: Match[] = [];
  for (const row of rows) {
    const m = await api.getChatMember(chatId, row.user_id).catch(() => null);
    if (!m || !hasMembership(m)) continue;
    const name = [m.user.first_name, m.user.last_name].filter(Boolean).join(" ");
    const username = m.user.username || "";
    if ((name + " " + username).toLowerCase().includes(query.toLowerCase()))
      matches.push({ userId: m.user.id, name, username });
  }
  return { matches, scope: "Known raffle participants" };
}
