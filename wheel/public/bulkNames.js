"use strict";

// Files stay on the device. Only the selected display names become wheel entries.
function nameTable(text, format = "paste") {
  if (text.length > 1024 * 1024) throw Error("Use a list under 1 MB.");
  if (text.includes("\0") || text.includes("\ufffd")) throw Error("Save the list as UTF-8 text or CSV.");
  const lines = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  const first = lines.split("\n", 1)[0];
  const separator = format === "txt" ? "" : format === "tsv" || first.includes("\t") ? "\t"
    : first.includes(";") && !first.includes(",") ? ";" : ",";
  let rows = [];
  if (!separator) {
    rows = lines.split("\n").filter(line => line.trim()).map(line => [line]);
  } else {
    // Quoted CSV fields can contain delimiters, doubled quotes and line breaks.
    let field = "", row = [], quoted = false;
    for (let i = 0; i <= lines.length; i++) {
      const ch = lines[i] ?? "\n";
      if (quoted) {
        if (ch !== '"') field += ch;
        else if (lines[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else if (ch === '"' && !field.trim()) {
        quoted = true;
      } else if (ch === separator || ch === "\n") {
        if (row.length >= 1024) throw Error("Too many columns. Paste just the name column.");
        row.push(field.trim());
        field = "";
        if (ch === "\n") {
          if (row.some(Boolean)) rows.push(row);
          row = [];
        }
      } else field += ch;
    }
    if (quoted) throw Error("Check the quotation marks in your CSV.");
  }

  // Accept a horizontal list copied from a spreadsheet. Keep actual file
  // columns separate so a one-row CSV doesn't add IDs as extra entrants.
  if (format === "paste" && rows.length === 1 && rows[0].length > 1)
    rows = rows[0].map(value => [value]);
  const keys = (rows[0] ?? []).map(s => s.trim().toLowerCase().replace(/[\s_-]/g, ""));
  const preferred = ["displayname", "fullname", "name", "names", "participant", "participantname", "firstname", "username"];
  const match = preferred.map(name => keys.indexOf(name)).find(i => i >= 0);
  const header = format !== "txt" && match !== undefined && (rows.length > 1 || keys.length > 1);
  // In a plain pasted list a comma can belong to just one person's name.
  if (format === "paste" && !header && separator === "," &&
      rows.some(row => row.length === 1) && rows.some(row => row.length > 1))
    return nameTable(lines, "txt");
  const width = rows.reduce((n, row) => Math.max(n, row.length), 0);
  const columns = [];
  for (let i = 0; i < width; i++) columns.push({
    label: header && rows[0][i] ? rows[0][i] : "Column " + (i + 1),
    index: i,
  });
  if (header && keys[match] === "firstname" && keys.includes("lastname"))
    columns.unshift({ label: "First + last name", index: match, last: keys.indexOf("lastname") });
  function names(column, skipHeader) {
    const { index, last } = columns[column];
    return rows.slice(skipHeader ? 1 : 0).map(row => {
      const value = last === undefined ? row[index] : [row[index], row[last]].filter(Boolean).join(" ");
      return (value || "").replace(/[\n\t]/g, " ").trim();
    }).filter(Boolean).join("\n");
  }
  return { columns, header, selected: columns[0]?.last !== undefined ? 0 : match ?? 0, names };
}

async function readNameFile(file) {
  const type = file.name.split(".").pop().toLowerCase();
  if (!["txt", "csv", "tsv"].includes(type)) throw Error("Choose a CSV, TXT or TSV file.");
  if (file.size > 1024 * 1024) throw Error("Choose a file under 1 MB.");
  const text = await file.text().catch(() => { throw Error("Couldn’t read that file. Try pasting the names."); });
  if (!text.trim()) throw Error("That file is empty.");
  return nameTable(text, type);
}

function bulkNamePlan(text, { existing, excluded, limit }, skipDuplicates) {
  const key = name => name.trim().toLowerCase();
  const seen = new Set(existing.map(key));
  const winners = new Set(excluded.map(key));
  const names = [];
  let repeats = 0, skipped = 0, error = "";
  const rows = text.split(/\r\n?|\n/);
  for (let i = 0; i < rows.length; i++) {
    const name = rows[i].replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
    if (!name) continue;
    if (Array.from(name).length > 128) {
      error = "Line " + (i + 1) + " is over 128 characters. Shorten it before adding.";
      break;
    }
    const id = key(name);
    if (winners.has(id)) {
      skipped++;
      continue;
    }
    if (seen.has(id)) {
      repeats++;
      if (skipDuplicates) continue;
    }
    seen.add(id);
    names.push(name);
  }
  const remaining = limit - existing.length;
  if (!error && names.length > remaining)
    error = "Remove " + (names.length - remaining) + " to stay within the " + limit + "-name limit.";
  return { names, repeats, skipped, remaining, error };
}

function bindBulkNames(getRoster, addBatch) {
  const dialog = $("#bulk");
  const list = $("#bulkList");
  const file = $("#bulkFile");
  const column = $("#nameColumn");
  const header = $("#skipHeader");
  const skip = $("#skipDuplicates");
  const status = $("#bulkStatus");
  const submit = $("#bulkAdd");
  let table, busy = false, revision = 0;

  function review(message = "") {
    const roster = getRoster();
    if (!roster) return dialog.close();
    const { names, remaining, skipped, repeats, error } = bulkNamePlan(list.value, roster, skip.checked);
    $("#listLabel").textContent = list.value ? "Review names" : "Or paste names";
    $("#spots").textContent = Math.max(0, remaining) + (remaining === 1 ? " spot left" : " spots left");
    $("#skipRow").hidden = !repeats;
    $("#skipRow span").textContent = "Skip " + repeats + (repeats === 1 ? " duplicate" : " duplicates");
    $("#bulkNote").textContent = roster.verify
      ? "Verified members required. Link each name after adding it."
      : "Use Link after adding names to tag winners on Telegram.";
    status.textContent = message || error || (skipped
      ? skipped + (skipped === 1 ? " past winner skipped." : " past winners skipped.")
      : !names.length && repeats ? "All names are already on the wheel." : "");
    status.classList.toggle("error", !!(error || message));
    submit.textContent = names.length ? "Add " + names.length + (names.length === 1 ? " name" : " names") : "Add names";
    submit.disabled = busy || !names.length || !!(message || error);
    return names;
  }

  function updateList() {
    list.value = table.names(Number(column.value), header.checked);
    list.scrollTop = 0;
    review(list.value ? "" : "No names in this column.");
  }
  const fileHint = $("#chooseFile small");
  const formats = fileHint.textContent;
  function loadTable(data, label = formats) {
    if (!data.columns.length) return review("No names found. Try another list.");
    table = data;
    fileHint.textContent = label;
    column.replaceChildren(...table.columns.map(({ label }, i) => new Option(label, String(i))));
    column.selectedIndex = table.selected;
    header.checked = table.header;
    $("#columnOptions").hidden = table.columns.length < 2 && !table.header;
    $("#columnRow").hidden = table.columns.length < 2;
    updateList();
  }
  function clearTable() {
    table = null;
    column.replaceChildren();
    $("#columnOptions").hidden = true;
    fileHint.textContent = formats;
    file.value = list.value = "";
    file.disabled = list.disabled = busy = false;
  }
  $("#bulkOpen").onclick = () => {
    if (!getRoster()) return;
    clearTable();
    skip.checked = true;
    review();
    dialog.showModal();
  };
  $("#bulkClose").onclick = () => dialog.close();
  dialog.onclose = () => {
    ++revision;
    clearTable();
  };
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    const version = ++revision;
    file.value = "";
    submit.disabled = file.disabled = list.disabled = busy = true;
    try {
      const data = await readNameFile(selected);
      if (!dialog.open || version !== revision) return;
      file.disabled = list.disabled = busy = false;
      loadTable(data, selected.name);
    } catch (err) {
      if (!dialog.open || version !== revision) return;
      file.disabled = list.disabled = busy = false;
      review(err.message);
    }
  };
  // Leave normal edits alone. A whole spreadsheet pasted into the box gets
  // the same column picker as a file, without reading the system clipboard.
  list.onpaste = event => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text || list.selectionEnd - list.selectionStart !== list.value.length) return;
    event.preventDefault();
    try {
      loadTable(nameTable(text));
    } catch (err) {
      review(err.message);
    }
  };
  list.oninput = skip.onchange = () => review();
  column.onchange = header.onchange = updateList;
  keepEntryFocus(dialog, list, "#bulkAdd");
  submit.onclick = () => {
    if (!dialog.open || submit.disabled) return;
    const names = review();
    if (!names || submit.disabled) return;
    dialog.close();
    addBatch(names);
  };
}
