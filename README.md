# Telegram Raffle Bot

A Telegram bot for running raffles and giveaways in groups and broadcast channels. Features inline buttons for easy entry, multiple prizes per raffle, automatic draws with timed raffles, group membership requirements, participant export, and re-run capability.

## Features

- **Create raffles** with customizable prizes, entry limits, and deadlines
- **Multiple prizes** - assign different prizes per winner position (1st, 2nd, 3rd...)
- **One-tap entry** via inline keyboard buttons
- **Automatic draws** when a raffle timer expires
- **Manual draws** triggered by group admins
- **Multiple winners** support (up to 50)
- **Entry limits** to cap the number of participants
- **Group membership requirement** - require entrants to be members of another group
- **Export participants** - copy the full participant list for backup
- **Re-run raffles** - create a new raffle with the same participants from a previous one
- **Live updates** - the raffle post updates in real-time as people enter
- **Fair selection** using cryptographically secure randomness
- **Raffle history** to review past raffles and winners
- **Admin-only controls** - only group admins can create, draw, and cancel raffles

Raffle setup messages in the bot's private chat are removed after a raffle is
successfully posted or a new draft replaces the old one. Idle drafts expire after
30 minutes; a sweep removes their setup messages within the next 30 seconds.
The admin menu, your replies, the posted raffle, and its completion confirmation
are preserved. Failed posting attempts keep their setup controls for retrying.
If Telegram refuses deletion, the bot attempts to remove the old buttons instead.
Setup tracking is in memory, so cleanup applies to messages tracked during the
current bot run; it cannot recover setup message IDs from before an update or restart.

Only one input workflow is active per user: raffle creation, editing, template
creation, or a bug report. Starting another workflow replaces the previous one
after access checks and successful delivery of the opening prompt. In private
chat, `/cancel` stops the active setup; it never cancels a published raffle.
Main Menu, Switch Chat, `/start` without a deep link, and `/manage` exit the setup.
Viewing history preserves it. All workflows expire after 30 minutes without input
to that workflow; looking up state or pressing an old button does not extend it.
Buttons belong to the specific session and prompt that displayed them. After a
delivery interruption, follow the restored prompt before continuing; the bot
does not consume further input while that prompt still cannot be delivered.

## Setup

### 1. Create a Bot

1. Message [@BotFather](https://t.me/BotFather) on Telegram
2. Send `/newbot` and follow the prompts
3. Copy the bot token

### 2a. Run with Docker (Recommended for Unraid / Servers)

For updates to the existing Unraid dev and production bots, follow [the deployment guide](DEPLOY.md#container-lifecycle). The deployment commands check the replacement and remove the stopped container automatically. The setup below is for a new installation.

```bash
git clone https://github.com/liveoak87/Raffle_Bots.git
cd Raffle_Bots

# Create your .env file
cp .env.example .env
# Edit .env and set BOT_TOKEN=your_token_here

# Start the bot
docker compose up -d --build
```

To view logs: `docker compose logs -f`
To stop: `docker compose down`
To restart after updates: `docker compose up -d --build`

#### Unraid Setup (via terminal)

1. Open the Unraid terminal (top-right corner of the Unraid web UI)
2. Run the commands above
3. The database is stored in the `./data/` folder — set `DATA_RETENTION_HOURS=24` in `.env` to auto-purge

#### Unraid Setup (via Docker UI)

1. Open the Unraid terminal and build the image:
   ```bash
   cd /mnt/user/appdata
   git clone https://github.com/liveoak87/Raffle_Bots.git raffle-bot
   cd raffle-bot
   docker build -t raffle-bot .
   ```
2. In the Unraid web UI, go to **Docker** → **Add Container**
3. Fill in:
   - **Name:** `raffle-bot`
   - **Repository:** `raffle-bot`
   - **Add variable** `BOT_TOKEN` → your token from BotFather
   - **Add variable** `DATA_RETENTION_HOURS` → `24`
   - **Add path** Container: `/data` → Host: `/mnt/user/appdata/raffle-bot/data`
4. Click **Apply**

### 2b. Run without Docker

```bash
# Install dependencies
npm install

# Copy the example env file and add your bot token
cp .env.example .env
# Edit .env and set BOT_TOKEN=your_token_here

# Production
npm run build
npm start
```

### 3. Add to a Group

1. Add the bot to your Telegram group
2. Make the bot an admin (so it can read messages and manage posts)
3. If using the group membership requirement feature, add the bot as admin to the required group too
4. Start creating raffles!

**Why does the bot need admin permissions?**
- The bot batches entry-count edits as participants enter and leave. Telegram displays the countdown locally using date-time entities (Bot API 9.5 or newer).
- When the membership gate feature is used, the bot needs to verify whether a user is a member of a specific group before allowing them to enter.

### Run a raffle in a channel

1. Add the bot as a channel administrator and enable **Post Messages**. Enable **Edit Messages** for pinning and **Invite Users** for referral links if needed.
2. Open the bot privately and send `/manage`. Select the channel marked 📣. A linked discussion group has its own settings and a separate button.
3. If the channel is missing, tap **Refresh Groups & Channels** or **Find a Channel**. The latter lets you select an existing channel privately, even before its next post.
4. Choose **Create Raffle** and finish setup in the private chat. Verify the channel name before tapping **Create**. Entrants use the buttons on the channel post. Draws and results go to the same channel.

Channel owners and admins with **Post Messages** can manage raffles, subject to the owner's **Admin Access** settings. A role in the discussion group gives no access to the channel. To restrict entries to subscribers, set the channel itself as the required chat in the raffle options.

## Commands

| Command | Description | Who Can Use |
|---------|-------------|-------------|
| `/manage` | Manage groups and channels privately | Authorized admins |
| `/newraffle` | Create a new raffle | Authorized admins |
| `/setraffletopic` | Save the current topic as the Command Central default | Group admins |
| `/raffles` | List open raffles in this chat | Everyone |
| `/draw [id]` | Draw winners for a raffle | Group admins |
| `/cancelraffle [id]` | Cancel a raffle | Group admins |
| `/exportentries [id]` | Export all participants | Group admins |
| `/rerun [id]` | Re-run a raffle with same participants | Group admins |
| `/myentries` | See your active entries | Everyone |
| `/rafflehistory` | View past raffles | Everyone |
| `/help` | Show help message | Everyone |

## Creating a Raffle

### Basic

```
/newraffle Title | Prize
```

### With Options

```
/newraffle Title | Prize | winners:3 | max:100 | ends:2h
```

### Multiple Prizes

Assign a different prize to each winner position. The number of winners is automatically set to match the number of prizes:

```
/newraffle Holiday Giveaway | prizes: $100 Gift Card, $50 Gift Card, $25 Gift Card | ends:1d
```

This creates a raffle with 3 winners where 1st place gets $100, 2nd gets $50, and 3rd gets $25.

### Require Group Membership

Require entrants to be members of another Telegram group. You need the chat ID of the required group (the bot must also be an admin in that group):

```
/newraffle VIP Giveaway | $500 Prize | require:-1001234567890 VIP Members Club | ends:2h
```

Users who try to enter without being a member of "VIP Members Club" will be rejected.

### All Options

| Option | Description | Example |
|--------|-------------|---------|
| `winners:N` | Number of winners (default: 1, max: 50) | `winners:3` |
| `max:N` | Maximum entries allowed | `max:100` |
| `ends:TIME` | Auto-close and draw after this time | `ends:2h` |
| `prizes: A, B, C` | Comma-separated prizes per position | `prizes: $100, $50, $25` |
| `require:CHAT_ID Name` | Require membership in another group | `require:-100123 VIP` |

### Time Formats

- `30m` - 30 minutes
- `2h` - 2 hours
- `1d` - 1 day
- `2025-12-31 23:59` - Specific date/time (UTC)

### Examples

```
/newraffle Holiday Giveaway | $50 Amazon Gift Card
/newraffle Movie Night | 2 Movie Tickets | winners:2 | ends:1d
/newraffle VIP Access | prizes: Lifetime Sub, 1-Year Sub, 6-Month Sub | ends:2h
/newraffle Members Only | $100 | require:-1001234567890 Premium Group | ends:1d
```

## Exporting Participants

Use `/exportentries` to get a full list of all participants in a raffle. This works on open, closed, and drawn raffles.

The export includes:
- Display names and usernames
- User IDs
- Entry timestamps
- A CSV file attachment for large participant lists

This is useful for:
- **Backup** - Save participant data before drawing
- **Re-running** - If something goes wrong, you have the data to start over
- **Verification** - Confirm who entered

## Re-running a Raffle

If a raffle needs to be re-done (technical issue, rule change, etc.), use `/rerun [id]`:

1. The bot creates a new raffle with the same title, prizes, and settings
2. All participants from the original raffle are automatically copied in
3. New participants can still join the re-run
4. An admin draws when ready

```
/rerun 5
```

This copies all entries from raffle #5 into a new raffle that's ready to draw.

## Data Retention / Auto-Purge

By default the bot keeps all raffle data forever. If you don't want participant data sitting on your server, set `DATA_RETENTION_HOURS` in your `.env` file:

```env
# Delete participant entries from completed raffles after 24 hours
DATA_RETENTION_HOURS=24
```

Once a raffle is **drawn** or **cancelled**, the clock starts. After the configured number of hours, participant entry rows (including participant usernames and IDs) are permanently deleted. The raffle record and winner records remain available for history and winner-cooldown features.

| Value | Meaning |
|-------|---------|
| `0` | Keep everything forever (default) |
| `24` | Delete 24 hours after completion |
| `72` | Delete 3 days after completion |
| `168` | Delete 1 week after completion |

The purge runs once at startup and then every hour. Open raffles are never touched; only participant rows belonging to drawn or cancelled raffles are removed.

## How It Works

1. An admin creates a raffle with `/newraffle`
2. The bot posts a raffle message with **Enter** and **Leave** buttons
3. Users tap **Enter** to join - the entry count updates live
4. If a group membership requirement is set, the bot verifies membership before allowing entry
5. When ready, an admin uses `/draw` to pick winners (or they're auto-picked when the timer expires)
6. Each winner is assigned their specific prize (if multiple prizes are configured)
7. Winners are announced in the chat and mentioned by name

## Tech Stack

- **Runtime:** Node.js
- **Language:** TypeScript
- **Bot Framework:** [grammY](https://grammy.dev/)
- **Database:** SQLite via better-sqlite3
- **Randomness:** Node.js `crypto.randomBytes` for fair winner selection
