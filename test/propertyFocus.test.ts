import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

import { focusProperty } from "../src/propertyFocus";

/** A note with its hidden reading view and its shown editing view, as Obsidian lays them out. */
function note(collapsed = false) {
  const list = (shown: boolean) => `<div class="metadata-container${collapsed ? " is-collapsed" : ""}" data-shown="${shown}">
    <div class="metadata-properties-heading" tabindex="0"></div>
    <div class="metadata-property" data-property-key="title" tabindex="0"><div class="metadata-property-value"><div contenteditable="true" tabindex="0"></div></div></div>
    <div class="metadata-property" data-property-key="due" tabindex="0"><div class="metadata-property-value"><input></div></div>
  </div>`;
  const { window } = new JSDOM(`<div id="content">${list(false)}${list(true)}</div>`);
  Object.assign(window.HTMLElement.prototype, {
    hasClass(this: HTMLElement, name: string) { return this.classList.contains(name); },
    isShown(this: HTMLElement) {
      const container = this.closest<HTMLElement>(".metadata-container")!;
      return container.dataset.shown === "true" && (this === container || !container.classList.contains("is-collapsed"));
    },
    scrollIntoView() {},
  });
  for (const heading of Array.from(window.document.querySelectorAll<HTMLElement>(".metadata-properties-heading"))) {
    heading.onclick = () => heading.parentElement!.classList.toggle("is-collapsed");
  }
  const content = window.document.getElementById("content")!;
  return { content, active: () => window.document.activeElement as HTMLElement };
}

test("focuses the property's value in the view that is shown, whatever the key's case", () => {
  const { content, active } = note();
  assert.equal(focusProperty(content, "Due", true), true);
  assert.equal(active().tagName, "INPUT");
  assert.equal(active().closest<HTMLElement>(".metadata-container")!.dataset.shown, "true");
  assert.equal(focusProperty(content, "title", true), true);
  assert.equal(active().getAttribute("contenteditable"), "true");
});

test("focuses the row alone where a focused value would raise the keyboard", () => {
  const { content, active } = note();
  assert.equal(focusProperty(content, "due", false), true);
  assert.equal(active().dataset.propertyKey, "due");
});

test("opens a collapsed Properties list to show the property", () => {
  const { content, active } = note(true);
  assert.equal(focusProperty(content, "due", true), true);
  assert.equal(active().tagName, "INPUT");
});

test("reports a property the note doesn't show, so the caller can fall back", () => {
  const { content } = note();
  assert.equal(focusProperty(content, "author", true), false);
});
