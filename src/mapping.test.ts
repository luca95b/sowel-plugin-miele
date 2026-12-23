import { describe, expect, it } from "vitest";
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
      remaining_time_str: "01:05",
      progress: 35,
      program: "Cottons",
      spin_speed: 1400,
      door_open: false,
      failure: false,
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

  it("names an unknown phase `other`", () => {
    expect(dataPoints({ programPhase: { value_raw: 12345 } }).job_phase).toBe("other");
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
