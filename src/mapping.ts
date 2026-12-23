/** Pure functions: what the Miele API reports → the data points Sowel gets (spec 244 of sowel). */

/** Miele's "no current value". */
const NO_VALUE = -32768;

export const WASHING_MACHINE = 1;

interface Coded {
  value_raw?: number | null;
  value_localized?: string | number | null;
}

export interface MieleState {
  ProgramID?: Coded;
  status?: Coded;
  programPhase?: Coded;
  remainingTime?: number[] | null;
  elapsedTime?: number[] | null;
  signalFailure?: boolean | null;
  signalDoor?: boolean | null;
  spinningSpeed?: Coded | null;
  ecoFeedback?: {
    currentWaterConsumption?: { value?: number | null } | null;
    currentEnergyConsumption?: { value?: number | null } | null;
  } | null;
}

export interface MieleDevice {
  ident?: {
    type?: Coded;
    deviceIdentLabel?: { techType?: string | null } | null;
  };
  state?: MieleState;
}

export interface FillingLevels {
  twinDosContainer1FillingLevel?: number | null;
  twinDosContainer2FillingLevel?: number | null;
}

export type DataPoints = Record<string, string | number | boolean>;

/** `status` code → run state. 255 (not connected) is the device's availability, not a state. */
const STATES: Record<number, string> = {
  1: "off",
  2: "ready",
  3: "ready",
  4: "ready",
  5: "running",
  6: "paused",
  7: "finished",
  8: "failure",
  9: "interrupted",
  10: "ready",
  11: "paused",
  12: "ready",
  148: "ready",
};
export const NOT_CONNECTED = 255;
export const STATE_VALUES = [...new Set(Object.values(STATES))];

/** `programPhase` codes of a washing machine. The 11xxx ones come from recent models. */
const PHASES: Record<string, number[]> = {
  none: [0, 256, 65535],
  pre_wash: [257, 259],
  soak: [258],
  wash: [260, 11004],
  rinse: [261, 11005],
  rinse_hold: [262],
  drain: [265],
  spin: [266, 11010],
  anti_crease: [267, 11029],
  steam: [271, 272, 295],
  drying: [280],
  finished: [268, 11012],
};
const PHASE_BY_CODE = new Map(
  Object.entries(PHASES).flatMap(([name, codes]) => codes.map((code) => [code, name] as const)),
);
export const PHASE_VALUES = [...Object.keys(PHASES), "other"];

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value !== NO_VALUE ? value : null;
}

/** Miele durations are `[hours, minutes]`. */
function minutes(value: number[] | null | undefined): number | null {
  const h = num(value?.[0]);
  const m = num(value?.[1]);
  return h === null || m === null ? null : h * 60 + m;
}

export function runState(state: MieleState | undefined): string | null {
  const code = num(state?.status?.value_raw);
  return code === null ? null : (STATES[code] ?? null);
}

export function cycleEnergyKwh(state: MieleState | undefined): number | null {
  return num(state?.ecoFeedback?.currentEnergyConsumption?.value);
}

/** Every point the message carries; a missing or unknown one is left out. */
export function dataPoints(state: MieleState): DataPoints {
  const out: DataPoints = {};
  const put = (key: string, value: string | number | boolean | null | undefined): void => {
    if (value !== null && value !== undefined) out[key] = value;
  };

  const run = runState(state);
  put("state", run);

  const phase = num(state.programPhase?.value_raw);
  if (phase !== null) put("job_phase", PHASE_BY_CODE.get(phase) ?? "other");

  const remaining = minutes(state.remainingTime);
  const elapsed = minutes(state.elapsedTime);
  if (remaining !== null) {
    put("remaining_time", remaining);
    const pad = (n: number): string => String(n).padStart(2, "0");
    put("remaining_time_str", `${pad(Math.floor(remaining / 60))}:${pad(remaining % 60)}`);
  }
  if (run === "finished") put("progress", 100);
  else if (remaining !== null && elapsed !== null) {
    const total = elapsed + remaining;
    put("progress", total > 0 ? Math.round((elapsed / total) * 100) : 0);
  }

  put("program", state.ProgramID?.value_localized || null);
  put("spin_speed", num(state.spinningSpeed?.value_raw));
  put("door_open", state.signalDoor);
  put("failure", state.signalFailure);
  put("cycle_energy", cycleEnergyKwh(state));
  put("cycle_water", num(state.ecoFeedback?.currentWaterConsumption?.value));
  return out;
}

export function detergentLevels(levels: FillingLevels | null | undefined): DataPoints {
  const out: DataPoints = {};
  const one = num(levels?.twinDosContainer1FillingLevel);
  const two = num(levels?.twinDosContainer2FillingLevel);
  if (one !== null) out.detergent_level_1 = one;
  if (two !== null) out.detergent_level_2 = two;
  return out;
}

/**
 * Wh used since the previous reading of the cycle counter (kWh), which Miele resets between
 * cycles. No previous reading: a baseline, nothing to count.
 */
export function energySince(previous: number | null, current: number): number {
  if (previous === null) return 0;
  const used = current >= previous ? current - previous : current;
  return Math.round(used * 1000);
}
