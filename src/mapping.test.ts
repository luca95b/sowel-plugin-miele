import { describe, expect, it } from "vitest";
import { DATA } from "./index.js";
import { dataPoints, detergentLevels, energySince, runState } from "./mapping.js";

const status = (value_raw: number) => ({ status: { value_raw } });

describe("runState", () => {
  it.each([
    [1, "off"],
    [2, "ready"],
    [4, "ready"],
    [5, "running"],
    [6, "paused"],
    [7, "finished"],
    [8, "failure"],
    [9, "interrupted"],
    [11, "paused"],
    [9999, null],
  ])("maps %i to %s", (code, expected) => {
    expect(runState(status(code))).toBe(expected);
  });

  it("reads a signalled fault as a failure, whatever the status", () => {
    expect(runState({ ...status(5), signalFailure: true })).toBe("failure");
    expect(runState({ ...status(5), signalFailure: false })).toBe("running");
  });
});

describe("dataPoints", () => {
  it("reads a running cycle", () => {
    expect(
      dataPoints({
        ...status(5),
        ProgramID: { value_raw: 1, value_localized: "Cottons" },
        programPhase: { value_raw: 261 },
        remainingTime: [1, 5],
        elapsedTime: [0, 35],
        spinningSpeed: { value_raw: 1400 },
        signalDoor: false,
        signalFailure: false,
        ecoFeedback: {
          currentWaterConsumption: { value: 12 },
          currentEnergyConsumption: { value: 0.4 },
        },
      }),
    ).toEqual({
      state: "running",
      job_phase: "rinse",
      remaining_time: 65,
      progress: 35,
      program: "Cottons",
      spin_speed: 1400,
      door: "closed",
      cycle_energy: 0.4,
      cycle_water: 12,
    });
  });

  it("leaves out what the machine does not report", () => {
    expect(
      dataPoints({
        ...status(9999),
        ProgramID: { value_raw: 0, value_localized: "" },
        programPhase: { value_raw: -32768 },
        remainingTime: [],
        spinningSpeed: { value_raw: null },
        ecoFeedback: null,
      }),
    ).toEqual({});
  });

  it("does not divide by zero, and ends at 100", () => {
    const idle = { remainingTime: [0, 0], elapsedTime: [0, 0] };
    expect(dataPoints({ ...status(1), ...idle }).progress).toBe(0);
    expect(dataPoints({ ...status(7), ...idle }).progress).toBe(100);
  });

  it("names an unknown phase `other`, and an ended program no phase", () => {
    const phase = (value_raw: number) => dataPoints({ programPhase: { value_raw } }).job_phase;
    expect(phase(12345)).toBe("other");
    expect(phase(268)).toBe("none");
  });

  it("says when the door is open", () => {
    expect(dataPoints({ signalDoor: true }).door).toBe("open");
    expect(dataPoints({ signalDoor: null })).toEqual({});
  });
});

describe("Sowel's cycle machine contract", () => {
  // Copied from src/shared/cycle-machine-contract.ts (Sowel 1.102.1).
  const LISTS: Record<string, string[]> = {
    appliance_state: ["off", "ready", "running", "paused", "finished", "interrupted", "failure"],
    cycle_phase:
      "none pre_wash soak wash rinse rinse_hold drain spin anti_crease steam drying other".split(
        " ",
      ),
    appliance_door: ["open", "closed"],
  };

  it("declares every category of the contract, once", () => {
    const categories = DATA.map((d) => d.category).filter((c) => c !== "generic");
    expect(categories.sort()).toEqual(
      [
        ...Object.keys(LISTS),
        "cycle_progress",
        "cycle_remaining_time",
        "session_energy",
        "cycle_water",
        "energy",
      ].sort(),
    );
  });

  it("publishes only words of the closed lists", () => {
    for (const [category, list] of Object.entries(LISTS)) {
      const values = DATA.find((d) => d.category === category)?.enumValues ?? [];
      expect(values.length).toBeGreaterThan(0);
      expect(values.filter((v) => !list.includes(v))).toEqual([]);
    }
  });
});

describe("detergentLevels", () => {
  it("keeps an empty container and drops a missing one", () => {
    expect(
      detergentLevels({ twinDosContainer1FillingLevel: 0, twinDosContainer2FillingLevel: null }),
    ).toEqual({ detergent_level_1: 0 });
    expect(detergentLevels(null)).toEqual({});
  });
});

describe("energySince", () => {
  it("takes a baseline, then differences, then restarts with the counter", () => {
    expect(energySince(null, 0.9)).toBe(0);
    expect(energySince(0.3, 0.4)).toBe(100);
    expect(energySince(0.4, 0.4)).toBe(0);
    expect(energySince(0.9, 0.1)).toBe(100);
  });
});
