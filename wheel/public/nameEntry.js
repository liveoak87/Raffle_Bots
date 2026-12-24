"use strict";

// The same editor moves into the respin dialog. Keep the text field active
// across taps on Add, Clear and member results, without blocking list scrolling.
function keepEntryFocus(editor, input, selector) {
  const actionFor = (event) => event.target.closest(selector);
  function keepFocus(event) {
    if (event.button === 0 && document.activeElement === input && actionFor(event)) event.preventDefault();
  }
  editor.addEventListener("pointerdown", keepFocus);
  editor.addEventListener("mousedown", keepFocus);

  // iOS can dismiss the keyboard between touchend and the synthesized click.
  // Handle a completed tap in that same gesture, before the viewport moves.
  let tap;
  editor.addEventListener(
    "touchstart",
    (event) => {
      tap = null;
      const button = actionFor(event);
      if (!button || button.disabled || document.activeElement !== input || event.touches.length !== 1)
        return;
      const { clientX, clientY } = event.touches[0];
      tap = { button, clientX, clientY };
    },
    { passive: true },
  );
  const moved = (touch) => Math.hypot(touch.clientX - tap.clientX, touch.clientY - tap.clientY) > 12;
  editor.addEventListener(
    "touchmove",
    (event) => {
      if (tap && (event.touches.length !== 1 || moved(event.touches[0]))) tap = null;
    },
    { passive: true },
  );
  editor.addEventListener("touchcancel", () => {
    tap = null;
  });
  editor.addEventListener(
    "touchend",
    (event) => {
      if (!tap) return;
      const { button } = tap;
      const valid = event.cancelable && !event.touches.length && !moved(event.changedTouches[0]);
      tap = null;
      if (!valid || button !== actionFor(event) || button.disabled || button.hidden) return;
      event.preventDefault();
      button.click();
    },
    { passive: false },
  );
}

function bindNameEntry(editor, input, addAsWritten) {
  keepEntryFocus(editor, input, ".search button, #results button, #nameSources button");
  // Some phone keyboards send only beforeinput. Leave composition, pasted
  // lists and Shift+Enter alone, and use the same validation as the Add button.
  let newline = false;
  input.addEventListener("keydown", (event) => {
    newline = event.key === "Enter" && event.shiftKey;
    if (event.key !== "Enter" || newline || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) addAsWritten();
  });
  input.addEventListener("keyup", () => {
    newline = false;
  });
  input.addEventListener("blur", () => {
    newline = false;
  });
  input.addEventListener("beforeinput", (event) => {
    if (!event.cancelable || event.isComposing || newline) return;
    if (event.inputType !== "insertLineBreak" && event.inputType !== "insertParagraph") return;
    event.preventDefault();
    addAsWritten();
  });
}
