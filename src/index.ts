/**
 * Sowel plugin: Miele washing machines, read-only, through the Miele 3rd Party API.
 *
 * All devices are read at start and at each reconnection; changes then come from the event stream.
 */

import {
  DOOR_VALUES,
  NOT_CONNECTED,
  PHASE_VALUES,
  STATE_VALUES,
  WASHING_MACHINE,
  cycleEnergyKwh,
  dataPoints,
  detergentLevels,
  energySince,
  runState,
  type MieleDevice,
  type MieleState,
} from "./mapping.js";
import { AuthError, MieleClient, type StreamEvent } from "./miele-client.js";

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

interface DiscoveredData {
  key: string;
  type: "boolean" | "number" | "enum" | "text";
  category: string;
  unit?: string;
  enumValues?: string[];
}

interface PluginDeps {
  logger: Logger;
  eventBus: { emit(event: { type: string; integrationId?: string }): void };
  settingsManager: { get(key: string): string | undefined; set(key: string, value: string): void };
  deviceManager: {
    upsertFromDiscovery(
      integrationId: string,
      source: string,
      device: {
        friendlyName: string;
        manufacturer?: string;
        model?: string;
        powerSource?: "mains";
        data: DiscoveredData[];
        orders: never[];
      },
    ): void;
    updateDeviceData(integrationId: string, sourceId: string, data: Record<string, unknown>): void;
    updateDeviceStatus(integrationId: string, sourceId: string, status: "online" | "offline"): void;
  };
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  placeholder?: string;
}

const INTEGRATION_ID = "miele";
const PREFIX = `integration.${INTEGRATION_ID}.`;
const LEVELS_EVERY_MS = 30 * 60_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Failed reconnections in a row before the machines are shown offline (about 35 s). */
const OFFLINE_AFTER = 3;

/** Mirrored in manifest.json. */
export const SETTINGS: IntegrationSettingDef[] = [
  { key: "client_id", label: "Client ID", type: "text", required: true },
  { key: "client_secret", label: "Client secret", type: "password", required: true },
  {
    key: "redirect_uri",
    label: "Redirect URI",
    type: "text",
    required: true,
    placeholder: "http(s)://<your Sowel address>/api/v1/plugins/miele/oauth/callback",
  },
];

/** Sowel binds by category (its cycle machine contract, spec 246): what only Miele has is `generic`. */
export const DATA: DiscoveredData[] = [
  { key: "state", type: "enum", category: "appliance_state", enumValues: STATE_VALUES },
  { key: "job_phase", type: "enum", category: "cycle_phase", enumValues: PHASE_VALUES },
  { key: "progress", type: "number", category: "cycle_progress", unit: "%" },
  { key: "remaining_time", type: "number", category: "cycle_remaining_time", unit: "min" },
  { key: "energy", type: "number", category: "energy", unit: "Wh" },
  { key: "program", type: "text", category: "generic" },
  { key: "spin_speed", type: "number", category: "generic", unit: "rpm" },
  { key: "door", type: "enum", category: "appliance_door", enumValues: DOOR_VALUES },
  { key: "cycle_energy", type: "number", category: "session_energy", unit: "kWh" },
  { key: "cycle_water", type: "number", category: "cycle_water", unit: "L" },
];
const DETERGENT_DATA: DiscoveredData[] = [
  { key: "detergent_level_1", type: "number", category: "generic", unit: "%" },
  { key: "detergent_level_2", type: "number", category: "generic", unit: "%" },
];

interface Machine {
  /** Sowel's source id and default name: stable, and without the full serial number. */
  sourceId: string;
  model: string;
  state: string | null;
  online: boolean;
}

export function retryDelay(failures: number): number {
  return Math.min(RETRY_MIN_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

class MielePlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Miele";
  readonly description = "Miele washing machines: state, program, consumption, detergent levels";
  readonly icon = "WashingMachine";

  private readonly client: MieleClient;
  private readonly machines = new Map<string, Machine>();
  private readonly unknownCodes = new Set<number>();
  private status: IntegrationStatus = "disconnected";
  private detail: string | null = null;
  private stopper: AbortController | null = null;
  private levelsTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: PluginDeps,
    fetchFn?: typeof fetch,
  ) {
    this.client = new MieleClient(
      { get: (key) => this.get(key), set: (key, value) => this.set(key, value) },
      fetchFn,
    );
  }

  getStatus(): IntegrationStatus {
    return this.isConfigured() ? this.status : "not_configured";
  }

  getStatusDetail(): string | null {
    if (this.hasCredentials() && !this.get("refresh_token")) {
      return "Connect to Miele to authorize Sowel";
    }
    return this.detail;
  }

  isConfigured(): boolean {
    return this.hasCredentials() && Boolean(this.get("refresh_token"));
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return SETTINGS;
  }

  getOAuthUrl(): string | null {
    return this.client.authorizeUrl();
  }

  async handleOAuthCallback(code: string): Promise<void> {
    await this.client.exchangeCode(code);
    await this.start();
  }

  async start(): Promise<void> {
    if (this.stopper) await this.stop();
    if (!this.isConfigured()) return;
    const stopper = new AbortController();
    this.stopper = stopper;
    this.levelsTimer = setInterval(() => void this.readAllLevels(), LEVELS_EVERY_MS);
    void this.run(stopper.signal);
    this.deps.logger.info({}, "Miele plugin started");
  }

  async stop(): Promise<void> {
    this.stopper?.abort();
    this.stopper = null;
    if (this.levelsTimer) clearInterval(this.levelsTimer);
    this.levelsTimer = null;
    this.setStatus("disconnected", null);
    this.machines.clear();
    this.deps.logger.info({}, "Miele plugin stopped");
  }

  async refresh(): Promise<void> {
    if (!this.stopper) return;
    await this.readAll();
    await this.readAllLevels();
  }

  async executeOrder(): Promise<void> {
    throw new Error("The Miele plugin is read-only");
  }

  private async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let apiAnswers = false;
      let heard = false;
      try {
        await this.readAll();
        if (signal.aborted) return;
        apiAnswers = true;
        this.setStatus(
          "connected",
          this.machines.size === 0 ? "No washing machine was shared with Sowel" : null,
        );
        void this.readAllLevels();
        await this.client.listen((event) => {
          failures = 0;
          heard = true;
          this.onEvent(event);
        }, signal);
        if (!heard) throw new Error("Miele closed the event stream without an event");
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof AuthError) {
          this.deps.logger.error({ err }, "Miele authorization refused");
          this.setAllOffline();
          this.setStatus("error", `${err.message}. Connect to Miele again`);
          return;
        }
        failures++;
        this.deps.logger.warn({ err, failures }, "Miele connection lost, retrying");
        if (apiAnswers) {
          // Only the stream is down: each retry still reads the machines.
          this.setStatus("connected", "Live updates are unavailable, reading less often");
        } else {
          this.setStatus("disconnected", err instanceof Error ? err.message : String(err));
          if (failures >= OFFLINE_AFTER) this.setAllOffline();
        }
      }
      await sleep(retryDelay(failures), signal);
    }
  }

  private async readAll(): Promise<void> {
    const devices = await this.client.getDevices();
    if (this.stopper) this.onDevices(devices);
  }

  private onEvent({ event, data }: StreamEvent): void {
    if (event !== "devices") return;
    try {
      this.onDevices(JSON.parse(data) as Record<string, MieleDevice>);
    } catch (err) {
      this.deps.logger.error({ err }, "Unreadable Miele event");
    }
  }

  private onDevices(devices: Record<string, MieleDevice>): void {
    for (const [id, device] of Object.entries(devices)) {
      let machine = this.machines.get(id);
      if (!machine) {
        if (device.ident?.type?.value_raw !== WASHING_MACHINE) continue;
        const model = device.ident.deviceIdentLabel?.techType?.trim() || "W1";
        machine = { sourceId: `Miele ${model} ${id.slice(-4)}`, model, state: null, online: false };
        this.machines.set(id, machine);
        this.declare(machine);
      }
      if (device.state) this.onState(id, machine, device.state);
    }
  }

  private onState(id: string, machine: Machine, state: MieleState): void {
    const code = state.status?.value_raw;
    if (code === NOT_CONNECTED) {
      machine.online = false;
      this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, machine.sourceId, "offline");
      return;
    }
    const run = runState(state);
    if (run === null && typeof code === "number" && !this.unknownCodes.has(code)) {
      this.unknownCodes.add(code);
      this.deps.logger.warn({ code }, "Unknown Miele status code");
    }

    const points = dataPoints(state);
    const energy = this.energyUsed(machine, state);
    if (energy > 0) points.energy = energy;
    machine.online = true;
    // Sowel marks a device online when it receives data.
    this.deps.deviceManager.updateDeviceData(INTEGRATION_ID, machine.sourceId, points);

    const ended = run === "finished" && machine.state !== null && machine.state !== "finished";
    if (run !== null) machine.state = run;
    if (ended) void this.readLevels(id, machine);
  }

  private energyUsed(machine: Machine, state: MieleState): number {
    const key = `cycle_energy.${machine.sourceId}`;
    const stored = this.get(key);
    const previous = stored === undefined ? null : Number(stored);
    // Kept while the machine is off: a new cycle may start by reporting the previous total.
    const current = cycleEnergyKwh(state);
    if (current === null) return 0;
    if (current !== previous) this.set(key, String(current));
    return energySince(previous, current);
  }

  private async readAllLevels(): Promise<void> {
    for (const [id, machine] of [...this.machines]) await this.readLevels(id, machine);
  }

  private async readLevels(id: string, machine: Machine): Promise<void> {
    // Writing data would show an unreachable machine as online.
    if (!machine.online) return;
    try {
      const levels = detergentLevels(await this.client.getFillingLevels(id));
      if (Object.keys(levels).length === 0 || !this.stopper || !machine.online) return;
      const key = `has_detergent.${machine.sourceId}`;
      if (this.get(key) !== "true") {
        this.set(key, "true");
        this.declare(machine);
      }
      this.deps.deviceManager.updateDeviceData(INTEGRATION_ID, machine.sourceId, levels);
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not read the Miele detergent levels");
    }
  }

  private declare(machine: Machine): void {
    // Remembered across restarts: Sowel drops a point that is no longer declared.
    const hasDetergent = this.get(`has_detergent.${machine.sourceId}`) === "true";
    this.deps.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, {
      friendlyName: machine.sourceId,
      manufacturer: "Miele",
      model: machine.model,
      powerSource: "mains",
      data: hasDetergent ? [...DATA, ...DETERGENT_DATA] : DATA,
      orders: [],
    });
  }

  private setAllOffline(): void {
    for (const machine of this.machines.values()) {
      machine.online = false;
      this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, machine.sourceId, "offline");
    }
  }

  private setStatus(status: IntegrationStatus, detail: string | null): void {
    const was = this.status;
    this.status = status;
    this.detail = detail;
    if ((was === "connected") === (status === "connected")) return;
    this.deps.eventBus.emit({
      type: `system.integration.${status === "connected" ? "connected" : "disconnected"}`,
      integrationId: INTEGRATION_ID,
    });
  }

  private hasCredentials(): boolean {
    return SETTINGS.every((setting) => Boolean(this.get(setting.key)));
  }

  private get(key: string): string | undefined {
    return this.deps.settingsManager.get(`${PREFIX}${key}`);
  }

  private set(key: string, value: string): void {
    this.deps.settingsManager.set(`${PREFIX}${key}`, value);
  }
}

export function createPlugin(deps: PluginDeps, fetchFn?: typeof fetch): MielePlugin {
  return new MielePlugin(deps, fetchFn);
}
