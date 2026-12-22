/**
 * Browser tests for the master output level tap (issue #268).
 *
 * These tests pin the tap's contract: silence reporting, lazy creation
 * before init, and staying functional across rebuild(), which exercises
 * the doInit reattachment path.
 *
 * HARNESS NOTE (issue #348, revised): an earlier note here blamed
 * intermittent live silence in this shared-browser suite (context
 * "running", clock advancing, output all zeros) on the browser's audio
 * stack. It was an engine defect: the master saturation stage was a Tone
 * Effect whose CrossFade can come up permanently silent when the bus is
 * built on a busy page (see fx/saturation.ts). The loudness test below
 * guards it. The race is timing-dependent, so the guard catches a
 * regression often, not on every run.
 */

import { describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import { AudioEngine } from "@/core/audio/engine";
import {
  makeClickSampleUrl,
  makeInstrument,
  makePattern,
} from "@/test/fixtures";
import { createFixtureEngine } from "@/test/render";

/** Anything at or below this reads as silence for the tap's consumers. */
const SILENCE_DB = -60;

function makeEngine() {
  return createFixtureEngine({
    pattern: makePattern({ steps: [{ voice: 0, step: 0 }] }),
    instruments: [makeInstrument(0, "kick")],
    sampleUrls: [makeClickSampleUrl()],
    bpm: 120,
  });
}

describe("master output level tap", () => {
  it("reports silence before the engine is initialized", () => {
    const engine = new AudioEngine();
    try {
      // Lazy meter creation with no master bus yet: silence, no throw.
      expect(engine.getMasterLevelDb()).toBeLessThanOrEqual(SILENCE_DB);
    } finally {
      engine.dispose();
    }
  });

  it("reports silence when the engine is idle", async () => {
    const engine = await makeEngine();
    try {
      expect(engine.getMasterLevelDb()).toBeLessThanOrEqual(SILENCE_DB);
    } finally {
      engine.dispose();
    }
  });

  it("passes live signal to the master output, before and after rebuild()", async () => {
    // Regression guard for the silent master bus: the in-series saturation
    // stage used to be a Tone Effect whose internal CrossFade can come up
    // permanently silent when the bus is built on a busy page (see
    // fx/saturation.ts). Every channel still played; the master read
    // -Infinity.
    const engine = await createFixtureEngine({
      pattern: makePattern({
        steps: [0, 2, 4, 6, 8, 10, 12, 14].map((step) => ({ voice: 0, step })),
      }),
      instruments: [makeInstrument(0, "kick")],
      sampleUrls: [makeClickSampleUrl()],
      bpm: 240,
      initLiveGraph: true,
    });

    async function peakDb(ms: number): Promise<number> {
      let peak = -Infinity;
      const end = performance.now() + ms;
      while (performance.now() < end) {
        peak = Math.max(peak, engine.getMasterLevelDb());
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return peak;
    }

    try {
      await userEvent.click(document.body);
      await engine.play();
      expect(await peakDb(1500)).toBeGreaterThan(SILENCE_DB);

      await engine.rebuild();
      if (engine.getDiagnostics().transportState !== "started") {
        await engine.play();
      }
      expect(await peakDb(1500)).toBeGreaterThan(SILENCE_DB);
    } finally {
      engine.dispose();
    }
  });

  it("stays functional across rebuild()", async () => {
    const engine = await makeEngine();
    try {
      // First poll creates the meter against the original bus.
      expect(engine.getMasterLevelDb()).toBeLessThanOrEqual(SILENCE_DB);

      await engine.rebuild();

      // The retained meter was reconnected to the replacement bus and
      // still reports a valid level.
      expect(engine.getMasterLevelDb()).toBeLessThanOrEqual(SILENCE_DB);
    } finally {
      engine.dispose();
    }
  });
});
