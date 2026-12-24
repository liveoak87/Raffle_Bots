"use strict";
const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
let id, initData;
const input = $("#input");
const addTyped = $("#addTyped");
const maxNames = 500;
const canvas = $("#wheel");
const action = $("#action");
const results = $("#results");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const wheelSound = createWheelSound($("#sound"), $("#unlock"));
const pointer = $(".pointer");
let pegs = [],
  lastPeg = 0,
  lastFlick = 0;
const colors = ["#2048bc", "#8721b6", "#037b87", "#bd2548", "#c66a0e", "#3634bb", "#087966", "#ad2579"];
const initials = (name) => Array.from(name)[0]?.toUpperCase() || "·";
const editing = () => state?.phase === "draft" && !state.raffle;
const entries = () => (editing() ? draft : state?.entries || []);
let roundSetup;
const carried = () => roundSetup?.pool.filter((e) => !$("#excludeWinners").checked || !e.won) ?? [];
const listElement = () => $(roundSetup ? "#extraList" : "#list");
const destination = () => [state.group, state.topic].filter(Boolean).join(" · ");
const shuffleLabel = (count) => count + (count === 1 ? " shuffle" : " shuffles");
const haptic = () => {
  const tg = window.Telegram?.WebApp;
  if (tg?.isVersionAtLeast("6.1")) tg.HapticFeedback.selectionChanged();
};
let draft = [],
  removed,
  linking,
  state,
  paused = false;
let clockOffset = 0,
  replay,
  frame,
  timer,
  queryTimer,
  revision = 0,
  pending = false;
let rosterKey,
  centers = [],
  selected = null;
let currentPhase,
  lastVersion = 0;

function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function button(text, className, handler) {
  const btn = node("button", className, text);
  btn.onclick = handler;
  return btn;
}
function note(message = "") {
  const box = $(roundSetup ? "#roundError" : "#error");
  box.textContent = message;
  box.hidden = !message;
}
function caption(title, detail = "") {
  $("#headline").textContent = title;
  $("#detail").textContent = detail;
}

async function request(action, body = {}) {
  const started = performance.now();
  const response = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, id, initData, ...body }),
    signal: window.AbortSignal?.timeout?.(29000),
  });
  const data = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(data.error || "Couldn't update the wheel."), { status: response.status });
  if (data.now && data.now >= lastVersion) {
    // Keep the animation independent of the viewer's local wall clock.
    clockOffset = data.now - (started + performance.now()) / 2;
    lastVersion = data.now;
  }
  return data;
}

function paintWheel(rows) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const items = rows.length ? rows : Array(12).fill({ name: "", weight: 1 });
  const total = items.reduce((n, e) => n + (e.weight || 1), 0);
  const count = items.length;
  centers = [];
  pegs = [];
  ctx.setTransform(1, 0, 0, 1, 540, 540);
  ctx.clearRect(-540, -540, 1080, 1080);
  let angle = (-Math.PI * (items[0].weight || 1)) / total;
  items.forEach((e, i) => {
    const delta = (2 * Math.PI * (e.weight || 1)) / total;
    pegs.push((1 - angle / (2 * Math.PI)) % 1);
    centers.push((angle + delta / 2) / (2 * Math.PI));
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, 540, angle, angle + delta);
    ctx.closePath();
    ctx.fillStyle = colors[i % colors.length];
    ctx.fill();
    ctx.lineWidth = count > 80 ? 1 : 4;
    ctx.strokeStyle = "#ffe199bc";
    ctx.stroke();
    ctx.save();
    ctx.rotate(angle + delta / 2);
    if (count <= 48) {
      ctx.fillStyle = "#ffe3a6";
      ctx.beginPath();
      ctx.arc(508, 0, count > 24 ? 5 : 8, 0, 2 * Math.PI);
      ctx.fill();
    }
    const size = Math.min(57, delta * 240);
    if (e.name && size >= 17) {
      ctx.font = "bold " + size + "px system-ui,sans-serif";
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowBlur = 6;
      ctx.shadowColor = "#0c13244a";
      let label = count > 12 ? String(i + 1) : e.name;
      const chars = Array.from(label);
      while (ctx.measureText(label).width > 305 && chars.length > 1) {
        chars.pop();
        label = chars.join("") + "…";
      }
      ctx.fillText(label, 314, 0, 308);
    }
    ctx.restore();
    angle += delta;
  });
  pegs.sort((a, b) => a - b);
  const shade = ctx.createRadialGradient(0, 0, 90, 0, 0, 540);
  shade.addColorStop(0, "#0c183466");
  shade.addColorStop(0.6, "#ffffff05");
  shade.addColorStop(1, "#07143138");
  ctx.fillStyle = shade;
  ctx.beginPath();
  ctx.arc(0, 0, 540, 0, 2 * Math.PI);
  ctx.fill();
}
function renderList() {
  const rows = roundSetup ? draft : entries();
  const key = JSON.stringify([!!roundSetup, editing(), rows, selected]);
  if (key === rosterKey) return;
  rosterKey = key;
  if (!roundSetup) {
    paintWheel(rows);
    $("#count").textContent = editing() ? rows.length + " / " + maxNames : rows.length;
    const linked = rows.filter((x) => x.ticket).length;
    const tickets = rows.reduce((n, x) => n + (x.weight || 1), 0);
    $("#stat").textContent = editing()
      ? linked + " linked"
      : tickets > rows.length
        ? tickets + " chances"
        : "";
  }
  const list = listElement();
  list.replaceChildren();
  rows.forEach((entry, i) => {
    const row = node("div", "row");
    const avatar = node("div", "avatar", rows.length > 12 ? i + 1 : initials(entry.name));
    avatar.style.setProperty("--slice", colors[i % colors.length]);
    const label = node("div", "name", entry.name);
    if (entry.username || entry.accountName)
      label.append(node("span", "", entry.username ? "@" + entry.username : entry.accountName));
    row.append(avatar, label);
    if (editing() || roundSetup) {
      if (entry.ticket) row.append(node("span", "linked", "✓ Linked"));
      else {
        const link = button("Link", "link", () => {
          linking = entry;
          input.value = entry.name;
          input.focus();
          input.select();
          runSearch();
        });
        link.setAttribute("aria-label", "Link " + entry.name);
        row.append(link);
      }
      const del = button("×", "remove", () => {
        clearImportUndo();
        removed = { entry, i };
        draft.splice(i, 1);
        $("#removed span").textContent = "Removed " + entry.name;
        $("#removed").hidden = false;
        resetSearch();
        renderList();
        controls();
      });
      del.setAttribute("aria-label", "Remove " + entry.name);
      row.append(del);
    } else {
      if (entry.weight > 1) row.append(node("span", "", entry.weight + "×"));
      if (selected?.some(({ index }) => index === i)) row.append(node("span", "linked", "Winner"));
    }
    list.append(row);
  });
}

function resetSearch() {
  ++revision;
  clearTimeout(queryTimer);
  input.value = "";
  input.style.height = "auto";
  input.placeholder = "Search or paste names";
  linking = null;
  $("#clear").hidden = results.hidden = addTyped.hidden = true;
  results.replaceChildren();
  note();
  controls();
}

function focusNameField() {
  if (document.activeElement !== input) input.focus({ preventScroll: true });
}

function add(rows) {
  if (pending || (!editing() && !roundSetup)) return;
  if (carried().length + draft.length + rows.length - (linking ? 1 : 0) > maxNames) {
    results.replaceChildren(node("p", "", "Add up to 500 names per wheel."));
    return;
  }
  const wasLinking = Boolean(linking);
  clearImportUndo();
  if (linking) {
    // Keep the host's label and attach the chosen Telegram account.
    Object.assign(linking, rows[0], { name: linking.name, accountName: rows[0].name });
  } else draft.push(...rows);
  haptic();
  resetSearch();
  renderList();
  controls();
  if (!wasLinking) listElement().scrollTop = listElement().scrollHeight;
  focusNameField();
}

function typedNames() {
  return input.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}
function addAsWritten() {
  if (linking || addTyped.hidden || addTyped.disabled) return;
  const names = typedNames();
  if (names.length && names.every((name) => Array.from(name).length <= 128))
    add(names.map((name) => ({ name })));
}
addTyped.onclick = addAsWritten;
bindNameEntry($("#editor"), input, addAsWritten);

function runSearch() {
  if (!editing() && !roundSetup) return;
  clearTimeout(queryTimer);
  const seq = ++revision;
  note();
  const names = typedNames();
  const tooLong = names.some((name) => Array.from(name).length > 128);
  addTyped.hidden = !names.length || !!linking || tooLong;
  addTyped.textContent = names.length > 1 ? "Add " + names.length : "Add";
  addTyped.setAttribute(
    "aria-label",
    names.length > 1 ? "Add " + names.length + " names" : "Add name as written",
  );
  $("#clear").hidden = results.hidden = !names.length && !linking;
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
  results.replaceChildren();
  controls();
  if (linking) {
    input.placeholder = "Find a group member";
    results.append(node("p", "", "Link “" + linking.name + "” to a group member"));
  }
  if (!names.length) return;
  if (tooLong) {
    results.append(node("p", "", "Use up to 128 characters per name."));
    return;
  }
  if (names.length > 1 && linking) {
    results.append(node("p", "", "Search for one person to link."));
    return;
  }
  if (names.length !== 1 || names[0].replace(/^@/, "").length < 2 || names[0].length > 80) return;
  const search = node("div", "");
  results.append(search);
  search.append(node("p", "", "Searching group…"));
  queryTimer = setTimeout(async () => {
    try {
      const { scope, matches } = await request("search", { query: names[0] });
      if (seq !== revision) return;
      search.replaceChildren(node("p", "", matches.length ? scope : "No matches in " + scope.toLowerCase()));
      for (const match of matches) {
        const prior = roundSetup?.pool.find((e) => e.ticket === match.ticket);
        const exists = !!prior || draft.some((e) => e.ticket === match.ticket);
        const choice = button("", "row", () => add([match]));
        const name = node("div", "name", match.name);
        if (match.username) name.append(node("span", "", "@" + match.username));
        choice.append(
          name,
          node(
            "span",
            "",
            prior?.won && $("#excludeWinners").checked
              ? "Past winner"
              : exists
                ? "Added"
                : linking
                  ? "Link"
                  : "Add",
          ),
        );
        choice.disabled = exists;
        search.append(choice);
      }
    } catch (e) {
      if (seq === revision)
        search.replaceChildren(node("p", "", e.status ? e.message : "Can't search right now."));
    }
  }, 350);
}

const picker = $("#picker");
const sources = $("#sources");
const selectAll = $("#selectAll");
const confirmImport = $("#confirmImport");
const importStatus = $("#importStatus");
let imported = [],
  pickerVersion = 0;

function clearImportUndo() {
  imported = [];
  $("#imported").hidden = true;
}
function addBatch(batch, label) {
  draft.push(...batch);
  imported = batch;
  removed = null;
  resetSearch();
  renderList();
  $("#imported span").textContent = "Added " + batch.length + " " + label;
  $("#imported").hidden = false;
  haptic();
}
bindBulkNames(() => {
  if (!state?.host || pending || linking || (!editing() && !roundSetup)) return;
  return {
    existing: [...carried(), ...draft].map(row => row.name),
    excluded: roundSetup && $("#excludeWinners").checked
      ? roundSetup.pool.filter(row => row.won).map(row => row.name) : [],
    verify: roundSetup ? roundSetup.verify : $("#verify").checked,
    limit: maxNames,
  };
}, names => addBatch(names.map(name => ({ name })), names.length === 1 ? "name" : "names"));
$("#undoImport").onclick = () => {
  const batch = new Set(imported);
  draft = draft.filter((row) => !batch.has(row));
  clearImportUndo();
  renderList();
  controls();
};
function updateSelection() {
  const checked = sources.querySelectorAll(":checked").length;
  selectAll.textContent = checked === sources.children.length ? "Clear selection" : "Select all";
  confirmImport.disabled = !checked;
  importStatus.textContent = "";
}
selectAll.onclick = () => {
  const select = !!sources.querySelector("input:not(:checked)");
  for (const box of sources.querySelectorAll("input")) box.checked = select;
  updateSelection();
};
sources.onchange = updateSelection;
$("#cancelImport").onclick = () => picker.close();
picker.onclose = () => {
  ++pickerVersion;
};
$("#import").onclick = async () => {
  const version = ++pickerVersion;
  selectAll.disabled = sources.inert = false;
  selectAll.hidden = true;
  confirmImport.disabled = true;
  confirmImport.textContent = "Import participants";
  sources.replaceChildren();
  importStatus.textContent = "Loading recent raffles…";
  picker.showModal();
  try {
    const data = await request("import");
    if (version !== pickerVersion) return;
    if (!data.sources.length) {
      importStatus.textContent = "No raffles with visible entries in this group yet.";
      return;
    }
    for (const item of data.sources) {
      const label = node("label", "source");
      const check = node("input", "");
      check.type = "checkbox";
      check.value = item.id;
      const title = node("span", "name", item.title);
      const date = new Date(item.created.replace(" ", "T") + "Z").toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      title.append(
        node(
          "span",
          "",
          date + " · " + item.participants + (item.participants === 1 ? " person" : " people"),
        ),
      );
      label.append(check, title);
      sources.append(label);
    }
    selectAll.hidden = data.sources.length < 2;
    updateSelection();
  } catch (err) {
    if (version === pickerVersion)
      importStatus.textContent = err.status ? err.message : "Couldn’t load these raffles.";
  }
};
confirmImport.onclick = async () => {
  const version = pickerVersion;
  const ids = [...sources.querySelectorAll(":checked")].map((box) => Number(box.value));
  confirmImport.disabled = selectAll.disabled = true;
  sources.inert = true;
  confirmImport.textContent = "Importing…";
  try {
    const { matches } = await request("import", { sources: ids });
    if (version !== pickerVersion || !picker.open) return;
    const existing = new Set(
      [...draft, ...(roundSetup?.pool ?? [])].map((entry) => entry.ticket).filter(Boolean),
    );
    const batch = matches.filter((match) => !existing.has(match.ticket));
    if (!batch.length) {
      importStatus.textContent = roundSetup
        ? "No new participants in this selection."
        : "Everyone from this selection is already on the wheel.";
      return;
    }
    if (batch.length + draft.length + carried().length > maxNames) {
      importStatus.textContent = "This would exceed 500 names. Choose fewer raffles.";
      return;
    }
    picker.close();
    addBatch(batch, batch.length === 1 ? "linked member" : "linked members");
  } catch (err) {
    if (version === pickerVersion)
      importStatus.textContent = err.status ? err.message : "Import failed. Try again.";
  } finally {
    if (version === pickerVersion) {
      confirmImport.disabled = selectAll.disabled = false;
      sources.inert = false;
      confirmImport.textContent = "Import participants";
    }
  }
};
$("#clear").onclick = () => {
  resetSearch();
  focusNameField();
};
input.oninput = runSearch;
input.onkeydown = (e) => {
  if (e.key === "Escape") resetSearch();
};
$("#undo").onclick = () => {
  if (!removed || draft.length + carried().length >= maxNames) return;
  if (!removed.entry.ticket || !draft.some((e) => e.ticket === removed.entry.ticket))
    draft.splice(removed.i, 0, removed.entry);
  removed = null;
  $("#removed").hidden = true;
  resetSearch();
  renderList();
  controls();
};
$("#verify").onchange = () => {
  note();
  controls();
};
$("#tag").onchange = controls;
$("#pin").onchange = $("#notify").onchange = controls;
$("#drawTitle").oninput = () => {
  $("#title").textContent = $("#drawTitle").value.trim() || "Wheel draw";
};
function controls() {
  if (roundSetup) return roundControls();
  const rows = entries();
  const mode = state?.phase;
  const invite = mode === "draft";
  const ready = mode === "waiting";
  const canShuffle = ready && state.host && !state.raffle && rows.length > 1;
  $("#shuffle").hidden = !canShuffle;
  $("#shuffle").disabled = !!pending;
  $("#shuffle").setAttribute("aria-busy", String(pending === "shuffle"));
  const reset = mode === "done" && !replay;
  const edit = editing();
  $("#setup").hidden = $("#editor").hidden = $("#customOptions").hidden = !edit;
  $("#award").hidden = !state?.prize || reset || mode === "cancelled";
  $("#cancelWheel").hidden = !(state?.host && (invite || ready));
  $("#cancelWheel").disabled = pending;
  const again = $("#respin");
  again.hidden = !reset || !(state.nextId || (state.host && !state.raffle));
  again.disabled = pending || (!state.nextId && !state.posted);
  again.textContent =
    pending === "options" ? "Loading…" : state?.nextId ? "Open round " + (state.round + 1) : "Respin";
  action.classList.toggle("secondary", !again.hidden);
  $("details").hidden = !(state?.host && invite);
  $("#nameSources").hidden = !results.hidden;
  $("#notificationHint").textContent = !$("#notify").checked
    ? "Post the invitation quietly."
    : $("#pin").checked
      ? "Telegram will send a pin notification to the group."
      : "Use a normal group notification.";
  wheelSound.show(!state?.host && ["waiting", "spinning"].includes(mode) && !replay);
  $("#removed").hidden = !edit || !removed;
  $("#actions").hidden = !(reset || (state?.host && (invite || ready)));
  const missing = edit && $("#verify").checked ? rows.filter((e) => !e.ticket).length : 0;
  const typing = edit && (!results.hidden || !!linking);
  action.disabled = pending || !!missing || typing || (mode !== "done" && rows.length < (edit ? 2 : 1));
  action.textContent =
    pending && pending !== "shuffle" && !reset
      ? pending === "cancel"
        ? "Cancelling…"
        : invite
          ? "Inviting…"
          : "Starting…"
      : reset
        ? "↻  Replay"
        : invite
          ? "Invite group"
          : "Spin";
  $("#hint").textContent = reset
    ? state.host && !state.raffle && !state.nextId
      ? !state.posted
        ? "Posting the winner…"
        : "Replay this result or set up another round."
      : ""
    : ready
      ? "Everyone watching will see the same spin."
      : typing
        ? "Finish adding names or clear the search."
        : missing
          ? "Link " + missing + " more " + (missing === 1 ? "name" : "names") + " to continue."
          : edit && rows.length < 2
            ? "Add at least two names to invite your group."
            : !rows.length
              ? "Waiting for the first entry."
              : "Invitation goes to " + destination() + ".";
  for (const control of document.querySelectorAll(
    "#setup input,#editor button,textarea,#list button,details input,#undo",
  ))
    control.disabled = !!pending;
}

function view(next) {
  if (next.now < lastVersion || (next.id === state?.id && next.shuffles < state.shuffles)) return;
  const shuffled = next.id === state?.id && next.phase === "waiting" && next.shuffles > state.shuffles;
  wheelLaunch.finish();
  if (next.id && next.id !== id) {
    id = next.id;
    currentPhase = null;
    $(".stage").classList.remove("won");
    $("#prizes").hidden = true;
    rotate(0);
  }
  state = next;
  $("#title").textContent = state.title;
  $("#place").textContent = destination() + (state.round > 1 ? " · Round " + state.round : "");
  $("#award span").textContent = state.prize || "";
  $("#audience").hidden = state.viewers == null;
  $("#audience span").textContent = state.viewers == null ? "" : state.viewers + " watching";
  $("#shuffleCount").hidden = !state.shuffles;
  if (state.shuffles && $("#shuffleCount").textContent !== shuffleLabel(state.shuffles))
    $("#shuffleCount").textContent = shuffleLabel(state.shuffles);
  $(".panel").hidden = state.phase === "cancelled";
  $("#connection").hidden = true;
  $("#phase").hidden = false;
  if (currentPhase !== state.phase) {
    currentPhase = state.phase;
    note(state.notice);
    selected = null;
    $("#confirm").close();
    $("#phase").textContent = {
      draft: "Preview",
      waiting: "Live",
      spinning: "Live",
      done: "Result",
      cancelled: "Closed",
    }[state.phase];
    $("#phase").classList.toggle("live", ["spinning", "waiting"].includes(state.phase));
    if (state.phase === "waiting" || state.phase === "spinning") {
      $("#list").scrollTop = 0;
      window.scrollTo({ top: 0, behavior: "instant" });
    }
    if (state.phase === "cancelled") {
      window.scrollTo({ top: 0, behavior: "instant" });
      caption("Wheel cancelled", state.notice || "No winner was drawn. You can close this window.");
    } else if (state.phase === "draft" && !state.raffle) {
      caption("Set up your draw", "Choose a prize or just draw a name.");
    } else if (state.phase === "waiting" || state.phase === "draft") {
      let time = state.endsAt
        ? " Draws at " +
          new Date(state.endsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) +
          "."
        : "";
      const info = state.raffle
        ? state.count +
          (state.count === 1 ? " winner" : " winners") +
          " · Entries stay open until the spin." +
          time
        : "Keep this screen open for the countdown.";
      caption(
        state.phase === "draft" ? "Raffle preview" : state.host ? "Group invited" : "Waiting for the host",
        info,
      );
    }
  }
  if (state.phase === "done" && !replay) reveal();
  else {
    renderList();
    controls();
    if (shuffled && !reduced.matches) {
      $(".rotor").animate?.(
        [{ transform: "rotate(-24deg) scale(.95)", opacity: 0.55 }, { transform: "none", opacity: 1 }],
        { duration: 320, easing: "ease-out" },
      );
    }
    if (state.phase === "spinning" && !frame) animate();
  }
}

const rotate = (turn) => {
  canvas.style.transform = "rotate(" + turn + "turn)";
};
function reveal() {
  if (state.phase !== "done") return;
  cancelAnimationFrame(frame);
  frame = null;
  lastPeg = 0;
  selected = state.winners;
  replay = null;
  $(".hub strong").hidden = true;
  $(".hub svg").hidden = false;
  $(".stage").classList.add("won");
  $("#phase").textContent = "Result";
  const first = selected[0];
  const name = entries()[first.index].name;
  const detail = [selected.length > 1 ? "First prize" : "Winner", first.prize].filter(Boolean).join(" · ");
  caption(name, detail);
  const more = $("#prizes");
  more.replaceChildren();
  more.hidden = selected.length <= 1;
  more.start = 2;
  for (const { index, prize } of selected.slice(1))
    more.append(node("li", "", [entries()[index].name, prize].filter(Boolean).join(" — ")));
  renderList();
  rotate(-centers[first.index]);
  controls();
}

function animate() {
  const run = replay || state;
  const now = performance.now() + clockOffset;
  const elapsed = now - run.start;
  const counter = $(".hub strong");
  counter.hidden = elapsed >= 0;
  $(".hub svg").hidden = !counter.hidden;
  if (elapsed < 0) {
    const number = String(Math.min(3, Math.ceil(-elapsed / 1000)));
    if (number !== counter.textContent || $("#headline").textContent !== "Get ready") {
      caption("Get ready", replay ? "Replaying the saved result" : "The draw is starting.");
      counter.textContent = number;
      haptic();
    }
  } else if (now >= run.reveal && (replay || state.phase === "done")) {
    haptic();
    reveal();
    return;
  } else {
    const title = now >= run.reveal ? "Getting the result…" : "Spinning…";
    if ($("#headline").textContent !== title) caption(title, replay ? "Replaying the saved result" : "");
    const turn = spinTurns(elapsed / (run.reveal - run.start), centers[run.target]);
    const peg = passedPegs(turn, pegs);
    if (peg > lastPeg) {
      lastPeg = peg;
      wheelSound.click();
      if (!reduced.matches && now - lastFlick > 65) {
        lastFlick = now;
        pointer.animate?.([{ transform: "rotate(-11deg)" }, { transform: "rotate(0deg)" }], {
          duration: 65,
          easing: "ease-out",
        });
      }
    }
    if (!reduced.matches) rotate(turn);
  }
  frame = requestAnimationFrame(animate);
}

function playAgain() {
  const start = performance.now() + clockOffset + 1000;
  replay = { start, reveal: start + (state.reveal - state.start), target: state.target };
  selected = null;
  $(".stage").classList.remove("won");
  $("#prizes").hidden = true;
  $("#phase").textContent = "Replay";
  window.scrollTo({ top: 0, behavior: "instant" });
  renderList();
  controls();
  rotate(0);
  animate();
}

function finished() {
  if (state?.phase === "cancelled") return true;
  if (state?.phase !== "done") return false;
  // Let live spectators join a follow-up from the result, preserving the original replay.
  return state.raffle || !!state.nextId || performance.now() + clockOffset > state.reveal + 180000;
}
const foreground = () => !document.hidden && window.Telegram?.WebApp?.isActive !== false;
function schedule(delay) {
  clearTimeout(timer);
  if (paused || roundSetup || !foreground() || finished() || (state?.phase === "draft" && !state.raffle))
    return;
  let ms = state?.phase === "done" && state.posted ? 7000 : 1350;
  if (state?.phase === "spinning") {
    const now = performance.now() + clockOffset;
    const due = state.target == null ? state.start + 2900 : state.reveal;
    ms = Math.min(1800, Math.max(250, due - now + 20));
  }
  timer = setTimeout(refresh, delay ?? ms);
}
function fail(message) {
  wheelLaunch.finish();
  paused = true;
  clearTimeout(timer);
  cancelAnimationFrame(frame);
  $(".panel").hidden = $("#phase").hidden = true;
  $("#telegram").hidden = false;
  caption("Open in Telegram", message);
}
async function refresh() {
  if (pending || paused || finished() || roundSetup || (state && !foreground())) return;
  const requestedId = id;
  try {
    const next = await request("state", { watching: foreground() });
    if (pending || roundSetup || requestedId !== id) return;
    if (!replay) view(next);
    schedule();
  } catch (e) {
    if (pending || roundSetup || requestedId !== id) return;
    if ([401, 403, 404, 410].includes(e.status)) return fail(e.message);
    $("#connection").textContent = "Reconnecting…";
    $("#connection").hidden = false;
    schedule(2200);
  }
}
const confirmation = $("#confirm");
function roundOrder(rows) {
  // Editing the pool starts a fresh order. Pin and notification changes keep it.
  const key = JSON.stringify(rows);
  if (roundSetup.key !== key) {
    roundSetup.key = key;
    roundSetup.preview = null;
  }
  const preview = roundSetup.preview;
  const list = $("#roundOrder");
  $("#orderPreview").hidden = rows.length < 2 || !$("#extras").hidden;
  if ($("#orderPreview").hidden || roundSetup.rendered === (preview || key)) return;
  roundSetup.rendered = preview || key;
  $("#orderLabel").textContent = preview ? "Wheel order · " + shuffleLabel(preview.count) : "Wheel order";
  list.replaceChildren();
  const order = preview?.order ?? rows.map((_, i) => i);
  order.forEach((index, position) => {
    const item = node("li", "");
    const number = node("span", "avatar", position + 1);
    number.style.setProperty("--slice", colors[position % colors.length]);
    item.append(number, node("span", "name", rows[index].name));
    list.append(item);
  });
  list.scrollLeft = 0;
  if (preview && !reduced.matches)
    list.animate?.([{ opacity: 0.35, transform: "translateX(12px)" }, { opacity: 1, transform: "none" }],
      { duration: 220, easing: "ease-out" });
}
function roundControls() {
  const rows = [...carried(), ...draft];
  const total = rows.length;
  const missing = roundSetup.verify && draft.some((entry) => !entry.ticket);
  const typing = !results.hidden || !!linking;
  $("#confirmBody").textContent =
    "Round " + (state.round + 1) + " · " + total + (total === 1 ? " name" : " names") + " · " + destination();
  $("#roundHint").textContent = typing
    ? "Add the names or clear the search."
    : missing
      ? "Link each new name to a group member."
      : !total
        ? "Add a name or include previous winners."
        : total > maxNames
          ? "Use up to 500 names per wheel."
          : "Tap Spin when everyone’s ready.";
  $("#proceed").disabled = !!pending || typing || missing || !total || total > maxNames;
  $("#proceed").textContent = pending === "respin" ? "Inviting…" : "Invite group";
  $("#roundShuffle").disabled = $("#proceed").disabled || total < 2;
  $("#roundShuffle").setAttribute("aria-busy", String(pending === "shuffleRespin"));
  roundOrder(rows);
  $("#back").disabled = $("#roundOptions").inert = !!pending;
  $("#nameSources").hidden = !results.hidden;
  $("#removed").hidden = !removed;
  $("#addNames").textContent = $("#extras").hidden
    ? draft.length
      ? "Edit names (" + draft.length + ")"
      : "+ Add names"
    : "Done adding";
}
function showExtras(show) {
  $("#extras").hidden = !show;
  $("#addNames").setAttribute("aria-expanded", String(show));
  roundControls();
}
$("#addNames").onclick = () => {
  if (!$("#extras").hidden && (!results.hidden || linking)) return input.focus();
  showExtras($("#extras").hidden);
  if (!$("#extras").hidden) input.focus();
};
$("#excludeWinners").onchange = () => {
  note();
  if (!results.hidden) runSearch();
  roundControls();
};
function finishRoundSetup() {
  if (!roundSetup) return;
  roundSetup = null;
  draft = [];
  removed = null;
  clearImportUndo();
  $("#list").before($("#editor"));
  $("#list").after($("#removed"));
  $("#extraList").replaceChildren();
  $("#roundOptions").inert = $("#back").disabled = false;
  resetSearch();
  if (!pending) schedule();
}
confirmation.oncancel = (event) => {
  if (pending) event.preventDefault();
};
confirmation.onclose = finishRoundSetup;
async function confirmChange(kind) {
  if (pending || !state?.host) return;
  const cancel = kind === "cancel";
  $("#confirmTitle").textContent = cancel ? "Cancel this wheel?" : "Set up a respin";
  $("#roundOptions").hidden = cancel;
  $("#proceed").classList.toggle("danger", cancel);
  if (cancel) {
    $("#confirmBody").textContent =
      (state.phase === "draft"
        ? "This draft will be discarded."
        : "The group invitation will close without a winner.") +
      (state.raffle ? " The raffle will stay open." : "");
    $("#proceed").textContent = "Cancel wheel";
    $("#proceed").disabled = false;
  } else {
    clearTimeout(timer);
    pending = "options";
    note();
    controls();
    try {
      roundSetup = await request("respinOptions");
    } catch (e) {
      note(e.status ? e.message : "Couldn’t load this round. Try again.");
      return;
    } finally {
      pending = false;
      if (!roundSetup) {
        controls();
        schedule();
      }
    }
    // Reuse the same search, account linking and import tools as initial setup.
    // The original round remains unchanged behind the dialog.
    draft = [];
    removed = null;
    clearImportUndo();
    $("#excludeWinners").checked = true;
    $("#extraList").before($("#editor"));
    $("#extraList").after($("#removed"));
    $("#editor").hidden = false;
    for (const control of document.querySelectorAll("#editor button,textarea,#undo"))
      control.disabled = false;
    resetSearch();
    showExtras(false);
    renderList();
  }
  $("#proceed").onclick = () => {
    if (cancel) confirmation.close();
    submitChange(kind);
  };
  confirmation.showModal();
}
$("#back").onclick = () => confirmation.close();
$("#cancelWheel").onclick = () => confirmChange("cancel");
$("#respin").onclick = () => (state.nextId ? submitChange("state") : confirmChange("respin"));
$("#shuffle").onclick = () => submitChange("shuffle");
$("#roundShuffle").onclick = () => {
  showExtras(false);
  submitChange("shuffleRespin");
};
action.onclick = () => {
  if (pending || !state) return;
  wheelSound.enable();
  if (state.phase === "done") return playAgain();
  submitChange(state.phase === "draft" ? "invite" : "spin");
};
async function submitChange(kind) {
  if (pending) return;
  pending = kind;
  clearTimeout(timer);
  note();
  controls();
  try {
    const body =
      kind === "invite" && editing()
        ? {
            title: $("#drawTitle").value.trim(),
            prize: $("#prize").value.trim(),
            entries: draft.map(({ name, ticket }) => ({ name, ticket })),
            tag: $("#tag").checked,
            verify: $("#verify").checked,
          }
        : {};
    if (kind === "invite") {
      body.pin = $("#pin").checked;
      body.notify = $("#notify").checked;
    } else if (kind === "respin" || kind === "shuffleRespin") {
      body.excludeWinners = $("#excludeWinners").checked;
      body.additions = draft.map(({ name, ticket }) => ({ name, ticket }));
      body.preview = roundSetup.preview;
      body.pin = $("#repin").checked;
      body.notify = $("#renotify").checked;
    } else if (kind === "shuffle" || kind === "spin") {
      body.shuffles = state.shuffles;
    } else if (kind === "state") {
      body.id = state.nextId;
    }
    const next = await request(kind, body);
    if (kind === "shuffleRespin") {
      roundSetup.preview = next;
      haptic();
      return;
    }
    if (kind === "respin") {
      finishRoundSetup();
      confirmation.close();
    }
    haptic();
    view(next);
  } catch (e) {
    if (roundSetup && kind !== "shuffleRespin") showExtras(true);
    note(e.status ? e.message : "Connection lost. Try again.");
  } finally {
    pending = false;
    controls();
    schedule();
  }
}

function visibilityChanged() {
  clearTimeout(timer);
  if (foreground() && initData && id && !editing()) refresh();
}
document.addEventListener("visibilitychange", visibilityChanged);
window.addEventListener("wheelvisibility", visibilityChanged);
wheelLaunch.session.then((raw) => {
  // Preserve Telegram's encoded string exactly for server-side HMAC validation.
  initData = raw;
  id = (
    params.get("wheel") ||
    new URLSearchParams(raw || "").get("start_param") ||
    params.get("tgWebAppStartParam") ||
    ""
  ).replace(/^wheel_/, "");
  if (initData && id) refresh();
  else fail("Use /wheel in your group to start a draw, or tap the group’s invitation to watch.");
});
paintWheel([]);
