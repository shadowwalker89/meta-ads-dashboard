import "./setup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { mount } from "./dom-harness";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

/**
 * Confirmation-surface checks.
 *
 * SCOPE NOTE, stated rather than hidden: Radix `Portal` content does not mount
 * inside this repository's jsdom harness (the trigger correctly reports
 * `aria-expanded="true"`, but the portalled content never appears — a known
 * React 19 + Radix portal/jsdom limitation, not a defect in the primitive).
 *
 * So this file verifies:
 *   1. the trigger's ARIA contract in a real DOM,
 *   2. at source level, that the primitive DELEGATES focus trapping, Escape,
 *      inerting and labelling to Radix and hand-rolls none of it — which is
 *      the thing that would actually regress.
 *
 * Real focus-trap / Escape behaviour is verified against a real browser in the
 * Phase 2 validation pass rather than asserted here.
 */

test("AlertDialogTrigger exposes the dialog ARIA contract", async () => {
  const h = await mount(
    <AlertDialog>
      <AlertDialogTrigger>حذف کمپین</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>کمپین حذف شود؟</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>
  );
  try {
    const trigger = h.dom.window.document.querySelector(
      '[data-slot="alert-dialog-trigger"]'
    ) as HTMLElement;
    assert.ok(trigger, "trigger is mounted");
    assert.equal(trigger.tagName, "BUTTON", "a native button, so Enter/Space work for free");
    assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
    assert.equal(trigger.getAttribute("aria-expanded"), "false", "closed initially");
    assert.ok(
      trigger.getAttribute("aria-controls") === null ||
        trigger.getAttribute("aria-controls") === "",
      "Radix only wires aria-controls once the content exists"
    );
    assert.ok(trigger.textContent!.includes("حذف کمپین"));
  } finally {
    await h.cleanup();
  }
});

test("AlertDialogTrigger reports the open state", async () => {
  const h = await mount(
    <AlertDialog defaultOpen>
      <AlertDialogTrigger>حذف</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>عنوان</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>
  );
  try {
    const trigger = h.dom.window.document.querySelector(
      '[data-slot="alert-dialog-trigger"]'
    ) as HTMLElement;
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(trigger.getAttribute("data-state"), "open");
    assert.ok(
      trigger.getAttribute("aria-controls"),
      "once open, the trigger points at the dialog it controls"
    );
  } finally {
    await h.cleanup();
  }
});

test("AlertDialog delegates dialog behaviour to Radix instead of hand-rolling it", () => {
  const src = readFileSync(
    join(process.cwd(), "components", "ui", "alert-dialog.tsx"),
    "utf8"
  );

  // It must compose the Radix primitive, not reimplement a modal.
  assert.ok(src.includes('from "radix-ui"'), "imports the Radix unified package");
  assert.ok(
    src.includes("AlertDialogPrimitive.Content"),
    "content is Radix's Content — focus trap / inerting / Esc come from there"
  );
  assert.ok(
    src.includes("AlertDialogPrimitive.Title") &&
      src.includes("AlertDialogPrimitive.Description"),
    "Title + Description are Radix's, which is what wires aria-labelledby / aria-describedby"
  );

  // Guard against a bespoke implementation creeping back in.
  for (const forbidden of [
    "onKeyDown",
    "document.activeElement",
    "createPortal",
    "role=\"dialog\"",
    "aria-modal",
  ]) {
    assert.equal(src.includes(forbidden), false, `${forbidden} must not appear`);
  }

  // Actions must be real buttons via Button + asChild.
  assert.ok(
    src.includes("asChild") && src.includes("AlertDialogPrimitive.Action"),
    "action wraps Radix Action in a native Button"
  );
});

test("AlertDialog hardcodes no colour — the destructive look is a Button variant", () => {
  const src = readFileSync(
    join(process.cwd(), "components", "ui", "alert-dialog.tsx"),
    "utf8"
  );
  const body = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(body), false, "no raw hex");
  assert.equal(
    /\b(?:bg|text|border|ring)-(?:emerald|red|blue|amber|sky|slate|gray|zinc)-[0-9]/.test(body),
    false,
    "no raw palette colour"
  );
  assert.ok(
    src.includes('variant = "default"') && src.includes('variant = "outline"'),
    "action/cancel pick Button variants rather than styling themselves"
  );
});