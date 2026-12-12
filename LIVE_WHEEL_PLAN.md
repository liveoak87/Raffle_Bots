# Live wheel draw

The group owner or an [authorized admin](src/access.ts) sends `/wheel` in the current group or topic. The bot sends the private setup button. Alternatively, open [the dev Admin Center](https://t.me/rafflebetabot?start=manage), choose a group and tap **Wheel draw** to use its default topic. The host can run a draw without opening settings.

## 1. Add people

Custom draws can include a **Prize** (128 characters) and **Title** (80 characters). Both are optional. Inviting the group locks the prize, title and list. Draws launched from an existing raffle keep that raffle’s own title and prizes.

- **Search or paste names.** Type a name or @username to see group matches. Tap a member to add them and link their Telegram account. Keep the field ready for the next person.
- **Add names as written.** Type a name and tap **Add** beside the field or press Return. Continue typing with the keyboard open. Paste a list with one name per line or use Shift+Enter for a line break. The button shows the number of names in a batch. Tap **Link** beside a name to pick a member later. The counter shows the 500-name limit.
- **Import from recent raffles.** Choose any of the five newest open or drawn raffles with visible entries from this group. Select several or tap **Select all**. Each Telegram account gets a single linked spot on the custom wheel. The newest display name wins. Already linked accounts are skipped. Pasted names stay independent until linked. **Undo** removes only the last import.
- **Use an existing raffle.** Choose **Draw**, select the open raffle and tap **Draw live**. The bot reuses the entries, account links, odds and prizes. After the invitation goes out, the timer, the last available entry or a manual draw can also start the spin. The wheel lands on the first winner and lists any remaining prize winners at the reveal.

## 2. Preview and invite

Update the wheel and participant count with every edit. Show who can be tagged and make removal easy to undo. Keep the preview readable on a phone. For long lists, use numbered slices with the full names in the list.

For custom wheels, keep **Draw options** collapsed. Suggest **Tag linked winners** on and **Require verified members** off. The owner or admin can change either for this draw. If verification is enabled, show **Link** on unmatched rows and preserve the list.

**Invite group** posts a **Watch live draw** button in the selected topic. The host can see exactly where the invitation will go. Viewers see the wheel and a waiting message. They never see editing controls.

Under **Draw options**, **Auto-pin invitation** defaults off and **Notify members** defaults on. Both custom and existing raffle draws support these switches. When pinning, the bot posts quietly and requests the notification on the pin. Turning notifications off makes the invitation quiet and suppresses any pin alert. A pin failure leaves the invitation usable and shows a warning to the host.

## 3. Spin and announce

The host taps **Spin**. Everyone watching sees the same countdown, spin and winner. Show the winning name clearly, then post the result in the topic. Mention linked winners when enabled. Display unlinked names as plain text. **Replay** shows the same result.

Each live round also gets a playable MP4 in the group immediately after the winner announcement. The video is sent quietly, with sound available in Telegram’s player. The Mini App remains available for interactive replay and host controls. The video uses the saved slice weights, motion, title, prize and winner, including respins. For a multi-winner raffle the spin lands on the first winner and the announcement lists all winners. Anonymous raffles use numbered slices.

The bot prepares the MP4 during the draw in a separate process. A durable upload job runs only after the winner post succeeds. The video can be regenerated after a restart. The Docker image includes FFmpeg and fonts. Local rendering requires a compiled build and FFmpeg with H.264 and AAC available on the path or via `FFMPEG_PATH`.

The wheel starts at about 5.8 turns per second and slows continuously to the selected slice. The pointer clicks as boundaries pass it. The speaker button remembers the device's mute preference. Viewers can tap **Tap for sound** to enable audio on phones that require a gesture.

Everyone on the live wheel sees the number watching while waiting, counting down and spinning. The count includes each active Telegram audience account once per round and excludes the host. The Mini App pauses updates in the background. A viewer drops off the count about 7–10 seconds after their last update. The bot keeps this count in memory and shares no viewer list.

## 4. Manage the wheel

- **Cancel wheel** asks for confirmation before discarding a draft or closing a waiting invitation. It is available until the countdown starts. Cancelling the live presentation of a regular raffle leaves the raffle open.
- **Respin** becomes available to the authorized host after a custom wheel posts its winner. **Exclude previous winners** starts on. Turn it off to bring back winners from earlier rounds of this wheel. Linked accounts are distinguished by Telegram ID. Matching unlinked names are treated together, ignoring case.
- **Add more names** opens search, paste, linking and recent raffle imports. The total updates as the host changes the list. Each respin keeps the same prize, topic, tagging and verification settings. Even after everyone has won, the host can include previous winners or add names to continue. Choose whether to pin or notify again, then tap **Invite group** and **Spin** when ready. Regular raffles retain their original results.
- Each round has its own **Replay**. People watching the previous result can also open the next round. Only the host can start it.
- The [wheel banners](wheel/ARTWORK.md) show the live, closed and winner states. When a round finishes or is cancelled, the bot updates its invitation in place and removes its own automatic pin.

## Behind the scenes

- [Group search](https://core.telegram.org/method/channels.getParticipants) uses the dev bot's own Telegram session. If no group matches are available, the bot checks non-anonymous raffle entrants from that group against current membership and labels these results separately.
- The custom editor accepts 2–500 entries. Before inviting, edits live in the open Mini App. Inviting locks the custom list. Reopening the invitation restores the saved wheel.
- In dev, the host opens setup privately. The group watch and replay buttons open the Main Mini App directly. See [deployment notes](DEPLOY.md#deploy-to-dev).
- Validate the [Mini App session](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) and enforce group permissions on the server. Preserve existing raffle privacy and eligibility rules.
- Save one outcome and a shared timeline for the [live session](https://core.telegram.org/bots/webapps#direct-link-mini-apps). Reconnects and replays reuse it. Hold posts and DMs until the reveal. Use [account IDs](src/helpers.ts#L136) for mentions.

## Usability check

On a phone, try adding three people by search, pasting a list, fixing one name and inviting the group without opening settings. Check that a viewer can join mid-spin, identify the winner and replay the draw.
