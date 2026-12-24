import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { escapeCsvCell } from "../src/helpers";

const source = readFileSync("wheel/public/bulkNames.js", "utf8");
const { nameTable, readNameFile, bulkNamePlan } = runInNewContext(
  source + "\n({ nameTable, readNameFile, bulkNamePlan })",
);
const roster = { existing: ["Alex"], excluded: ["Maya"], limit: 500 };

// Use the same File and change handler as the browser without a system file picker.
function uploadDialog() {
  const elements = new Map();
  elements.set("#nameColumn", {
    replaceChildren: vi.fn(),
    selectedIndex: 0,
    get value() { return String(this.selectedIndex); },
  });
  elements.set("#bulk", {
    showModal() { $("#bulk").open = true; },
    close() { $("#bulk").open = false; $("#bulk").onclose(); },
  });
  function $(selector: string) {
    if (!elements.has(selector)) elements.set(selector, { classList: { toggle: vi.fn() } });
    return elements.get(selector);
  }
  const addBatch = vi.fn();
  const bind = runInNewContext(source + "\nbindBulkNames", { $, Option: class {}, keepEntryFocus: vi.fn() });
  bind(() => roster, addBatch);
  $("#bulkOpen").onclick();
  return { $, addBatch };
}

describe("wheel bulk upload", () => {
  it("previews a chosen file, applies edits, and only submits the reviewed batch once", async () => {
    const { $, addBatch } = uploadDialog();
    const file = $("#bulkFile");
    file.files = [new File(["ID,Display name\n1,Sam\n2,Maya\n3,Alex\n4,Jo"], "draw.csv")];
    const loading = file.onchange();
    expect($("#bulkAdd").disabled).toBe(true);
    await loading;
    expect($("#bulkList").value).toBe("Sam\nMaya\nAlex\nJo");
    expect($("#bulkAdd").textContent).toBe("Add 2 names");
    expect($("#bulkStatus").textContent).toBe("1 past winner skipped.");
    expect(addBatch).not.toHaveBeenCalled();
    $("#bulkList").value += "\nOwen";
    $("#bulkList").oninput();
    $("#bulkAdd").onclick();
    $("#bulkAdd").onclick();
    expect(addBatch).toHaveBeenCalledOnce();
    expect(addBatch).toHaveBeenCalledWith(["Sam", "Jo", "Owen"]);
  });

  it("ignores a file that finishes loading after the host closes and reopens the dialog", async () => {
    const { $, addBatch } = uploadDialog();
    $("#bulkFile").files = [new File(["Sam\nLee"], "names.txt")];
    const loading = $("#bulkFile").onchange();
    $("#bulkClose").onclick();
    $("#bulkOpen").onclick();
    await loading;
    expect($("#bulkList").value).toBe("");
    expect($("#bulkAdd").disabled).toBe(true);
    expect(addBatch).not.toHaveBeenCalled();
  });

  it("reads the bot export as display names without adding usernames, IDs or timestamps", async () => {
    const text = [
      "\uFEFF#,Display Name,Username,User ID,Entered At",
      [1, escapeCsvCell('Lee, "Sam"'), "someone", 10001, "2026-12-12"].join(","),
      [2, escapeCsvCell("晴 🌞"), "another", 10002, "2026-12-13"].join(","),
    ].join("\r\n");
    const table = await readNameFile(new File([text], "participants.CSV"));
    expect(table.header).toBe(true);
    expect(table.selected).toBe(1);
    expect(table.names(table.selected, true)).toBe('Lee, "Sam"\n晴 🌞');
    expect(table.names(2, true)).toBe("someone\nanother");
  });

  it("keeps a single record separate from other columns and permits manual column selection", async () => {
    const table = await readNameFile(new File(["21,Amir,10002"], "one.csv"));
    expect(table.header).toBe(false);
    expect(table.names(1, false)).toBe("Amir");
    expect(nameTable("Name,User ID\n", "csv").names(0, true)).toBe("");
  });

  it("accepts tab-separated first and last names, multiline CSV cells and semicolon exports", async () => {
    const table = await readNameFile(new File(["First Name\tLast Name\nAmir\tJamal\nZoe\t\n"], "members.tsv"));
    expect(table.names(table.selected, true)).toBe("Amir Jamal\nZoe");
    expect(table.names(1, true)).toBe("Amir\nZoe");
    const csv = nameTable('\nID;Full_Name\n5;"Alex\nKim"\n6;Sasha', "csv");
    expect(csv.names(csv.selected, true)).toBe("Alex Kim\nSasha");
  });

  it("keeps punctuation in text files and handles horizontal pasted lists", async () => {
    const text = await readNameFile(new File([" Lane, Chris\r\n\r\nNoel \rSofia"], "names.txt"));
    expect(text.names(0, false)).toBe("Lane, Chris\nNoel\nSofia");
    expect(nameTable("Lane, Chris\nNoel").names(0, false)).toBe("Lane, Chris\nNoel");
    expect(nameTable('Lee, "Smith, A.", @Sam').names(0, false)).toBe("Lee\nSmith, A.\n@Sam");
  });

  it("skips repeats by default, allows extra chances and always respects excluded winners", () => {
    const list = " Alex\nMAYA\nTaylor\nTaylor\n  \nSam ";
    expect(bulkNamePlan(list, roster, true)).toMatchObject({
      names: ["Taylor", "Sam"], repeats: 2, skipped: 1, remaining: 499, error: "",
    });
    expect(bulkNamePlan(list, roster, false).names).toEqual(["Alex", "Taylor", "Taylor", "Sam"]);
    expect(bulkNamePlan(list, { ...roster, excluded: [] }, false).names).toContain("MAYA");
  });

  it("counts existing entries toward the limit and never silently truncates a batch", () => {
    const text = Array.from({ length: 500 }, (_, i) => "Guest " + i).join("\n");
    const full = bulkNamePlan(text, { ...roster, existing: [] }, true);
    expect(full.names).toHaveLength(500);
    expect(full.error).toBe("");
    expect(bulkNamePlan(text, roster, true).error).toContain("Remove 1 ");
    expect(bulkNamePlan("🦊".repeat(128), roster, true).error).toBe("");
    expect(bulkNamePlan("Lee\n" + "🦊".repeat(129), roster, true).error).toContain("Line 2");
    expect(bulkNamePlan(" Jo\u202ee\n\u0000\n", roster, true).names).toEqual(["Jo e"]);
  });

  it("reports unsupported, unreadable, empty and malformed files", async () => {
    await expect(readNameFile(new File(["bad"], "list.xlsx"))).rejects.toThrow(/CSV/);
    await expect(readNameFile(new File(["a".repeat(1024 * 1024 + 1)], "list.csv"))).rejects.toThrow(/1 MB/);
    await expect(readNameFile(new File(["\0"], "list.csv"))).rejects.toThrow(/UTF-8/);
    await expect(readNameFile(new File([" "], "list.txt"))).rejects.toThrow(/empty/);
    await expect(readNameFile(new File(['"Sam,Lee'], "list.csv"))).rejects.toThrow(/quotation/);
  });
});
