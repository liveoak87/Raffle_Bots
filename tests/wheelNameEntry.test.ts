import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync("wheel/public/nameEntry.js", "utf8");

function setup() {
  const handlers = new Map<string, (event: unknown) => void>();
  const listen = (type: string, fn: (event: unknown) => void) => handlers.set(type, fn);
  const input = { addEventListener: listen };
  const editor = { addEventListener: listen };
  const document = { activeElement: input as unknown };
  const button = { click: vi.fn(), disabled: false, hidden: false };
  const target = { closest: () => button };
  const submit = vi.fn();
  const bind = runInNewContext(source + "\nbindNameEntry", { document });
  bind(editor, input, submit);
  const finger = { clientX: 100, clientY: 120 };
  function fire(type: string, options = {}) {
    const preventDefault = vi.fn();
    handlers.get(type)!({
      target,
      button: 0,
      touches: [],
      changedTouches: [finger],
      cancelable: true,
      preventDefault,
      ...options,
    });
    return preventDefault.mock.calls.length;
  }
  const touch = () => fire("touchstart", { touches: [finger] });
  return { fire, touch, button, submit, document };
}

describe("wheel name entry", () => {
  it("prevents focus transfer on press, activates once on a completed tap and suppresses the synthetic click", () => {
    const { fire, touch, button } = setup();
    expect(fire("pointerdown")).toBe(1);
    expect(fire("mousedown")).toBe(1);
    touch();
    expect(button.click).not.toHaveBeenCalled();
    expect(fire("touchend")).toBe(1);
    expect(fire("touchend")).toBe(0);
    expect(button.click).toHaveBeenCalledOnce();
  });
  it("leaves scrolling, cancelled touches, disabled results and unrelated controls alone", () => {
    const { fire, touch, button, document } = setup();
    touch();
    fire("touchmove", { touches: [{ clientX: 100, clientY: 165 }] });
    expect(fire("touchend")).toBe(0);
    touch();
    fire("touchcancel");
    fire("touchend");
    touch();
    button.disabled = true;
    fire("touchend");
    button.disabled = false;
    expect(fire("pointerdown", { target: { closest: () => null } })).toBe(0);
    document.activeElement = null;
    expect(fire("mousedown")).toBe(0);
    touch();
    fire("touchend");
    expect(button.click).not.toHaveBeenCalled();
  });
  it("supports Return and phone keyboards that only send a line break", () => {
    const { fire, submit } = setup();
    expect(fire("keydown", { key: "Enter" })).toBe(1);
    expect(fire("keydown", { key: "Enter", repeat: true })).toBe(1);
    expect(submit).toHaveBeenCalledOnce();
    expect(fire("beforeinput", { inputType: "insertLineBreak" })).toBe(1);
    expect(submit).toHaveBeenCalledTimes(2);
  });
  it("does not submit multiline paste, composition or Shift+Enter", () => {
    const { fire, submit } = setup();
    expect(fire("beforeinput", { inputType: "insertFromPaste" })).toBe(0);
    expect(fire("keydown", { key: "Enter", isComposing: true })).toBe(0);
    expect(fire("beforeinput", { inputType: "insertParagraph", isComposing: true })).toBe(0);
    expect(fire("keydown", { key: "Enter", shiftKey: true })).toBe(0);
    expect(fire("beforeinput", { inputType: "insertLineBreak" })).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    fire("keyup");
    expect(fire("beforeinput", { inputType: "insertParagraph" })).toBe(1);
  });
});
