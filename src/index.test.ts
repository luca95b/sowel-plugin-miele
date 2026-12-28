import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlugin, retryDelay } from "./index.js";
import { SseParser } from "./miele-client.js";

const ID = "000123456789";
const SOURCE = "Miele WCH870 6789";

const washer = (statusCode: number, kwh: number | null = null) => ({
  ident: { type: { value_raw: 1 }, deviceIdentLabel: { techType: "WCH870" } },
  state: {
    status: { value_raw: statusCode },
    ecoFeedback: kwh === null ? null : { currentEnergyConsumption: { value: kwh } },
  },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A Miele cloud the tests drive: replies per route, and an event stream they write to. */
function cloud() {
  const state = {
    devices: { [ID]: washer(1) } as Record<string, unknown>,
    levels: { twinDosContainer1FillingLevel: 63, twinDosContainer2FillingLevel: 20 } as unknown,
    token: () => json({ access_token: "at", refresh_token: "rt2", expires_in: 3600 }),
    devicesStatus: 200,
    tokenCalls: 0,
    streamCalls: 0,
    stream: "open" as "open" | "closes" | "fails",
    levelCalls: 0,
    send: (_event: string, _data: unknown): void => {},
  };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/token")) {
      state.tokenCalls++;
      return state.token();
    }
    if (url.endsWith("/fillingLevels")) {
      state.levelCalls++;
      return json(state.levels);
    }
    if (url.endsWith("/events")) {
      state.streamCalls++;
      if (state.stream === "closes") return new Response("");
      if (state.stream === "fails") return json({}, 503);
      return new Response(
        new ReadableStream({
          start(controller) {
            state.send = (event, data) =>
              controller.enqueue(
                new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
      );
    }
    return json(state.devices, state.devicesStatus);
  }) as typeof fetch;
  return { state, fetchFn };
}

function setup(extra: Record<string, string> = {}) {
  const settings = new Map(
    Object.entries({
      client_id: "id",
      client_secret: "secret",
      redirect_uri: "http://localhost:3000/cb",
      refresh_token: "secret-refresh",
      access_token: "secret-access",
      token_expires_at: String(Date.now() + 3_600_000),
      ...extra,
    }).map(([k, v]) => [`integration.miele.${k}`, v]),
  );
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const deviceManager = {
    upsertFromDiscovery: vi.fn(),
    updateDeviceData: vi.fn(),
    updateDeviceStatus: vi.fn(),
  };
  const eventBus = { emit: vi.fn() };
  const { state, fetchFn } = cloud();
  const plugin = createPlugin(
    {
      logger,
      eventBus,
      deviceManager,
      settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) },
      pluginDir: "/tmp",
    },
    fetchFn,
  );
  const energy = () =>
    deviceManager.updateDeviceData.mock.calls
      .map(([, , data]) => (data as { energy?: number }).energy)
      .filter((wh) => wh !== undefined);
  return { plugin, state, settings, logger, deviceManager, eventBus, energy };
}

const settle = () => vi.advanceTimersByTimeAsync(10);

describe("Miele plugin", () => {
  let current: ReturnType<typeof setup> | null = null;
  const start = async (
    extra?: Record<string, string>,
    before?: (t: ReturnType<typeof setup>) => void,
  ) => {
    current = setup(extra);
    before?.(current);
    await current.plugin.start();
    await settle();
    return current;
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(async () => {
    await current?.plugin.stop();
    current = null;
    vi.useRealTimers();
  });

  it("declares washing machines only, and follows the stream", async () => {
    const t = await start({}, ({ state }) => {
      state.devices = { [ID]: washer(1), other: { ident: { type: { value_raw: 20 } }, state: {} } };
    });
    const names = t.deviceManager.upsertFromDiscovery.mock.calls.map(([, , d]) => d.friendlyName);
    expect(new Set(names)).toEqual(new Set([SOURCE]));
    expect(t.plugin.getStatus()).toBe("connected");

    t.state.send("devices", { [ID]: washer(5) });
    await settle();
    expect(t.deviceManager.updateDeviceData).toHaveBeenLastCalledWith("miele", SOURCE, {
      state: "running",
    });
  });

  it("declares the energy of the cycle as a session's (Sowel spec 271), and keeps its key", async () => {
    const t = await start();
    const data = t.deviceManager.upsertFromDiscovery.mock.lastCall?.[2].data;
    expect(data).toContainEqual({
      key: "cycle_energy",
      type: "number",
      category: "session_energy",
      unit: "kWh",
    });
  });

  it("declares the detergent levels when the machine reports them, and reads them at the end", async () => {
    const t = await start();
    const keys = t.deviceManager.upsertFromDiscovery.mock.lastCall?.[2].data.map(
      (d: { key: string }) => d.key,
    );
    expect(keys).toContain("detergent_level_1");
    expect(t.deviceManager.updateDeviceData).toHaveBeenCalledWith("miele", SOURCE, {
      detergent_level_1: 63,
      detergent_level_2: 20,
    });
    expect(t.state.levelCalls).toBe(1);
    t.state.send("devices", { [ID]: washer(7) });
    await settle();
    expect(t.state.levelCalls).toBe(2);
  });

  it("does not declare levels on a machine without dosing", async () => {
    const t = await start({}, ({ state }) => {
      state.levels = { twinDosContainer1FillingLevel: null };
    });
    expect(t.deviceManager.upsertFromDiscovery).toHaveBeenCalledTimes(1);
  });

  it("counts the energy of a cycle once, across a restart and a new cycle", async () => {
    const t = await start({}, ({ state }) => {
      state.devices = { [ID]: washer(5, 0) };
    });
    t.state.send("devices", { [ID]: washer(5, 0.3) });
    await settle();
    t.state.devices = { [ID]: washer(5, 0.5) };
    await t.plugin.stop();
    await t.plugin.start();
    await settle();
    t.state.send("devices", { [ID]: washer(1) });
    t.state.send("devices", { [ID]: washer(5, 0.2) });
    await settle();
    expect(t.energy()).toEqual([300, 200, 200]);
  });

  it("does not count the previous cycle again when a new one starts with its total", async () => {
    const t = await start({}, ({ state }) => {
      state.devices = { [ID]: washer(5, 0) };
    });
    t.state.send("devices", { [ID]: washer(5, 0.9) });
    t.state.send("devices", { [ID]: washer(1) });
    for (const kwh of [0.9, 0, 0.3]) t.state.send("devices", { [ID]: washer(5, kwh) });
    await settle();
    expect(t.energy()).toEqual([900, 300]);
  });

  it("shows the machine offline when Miele says so, without writing data", async () => {
    const t = await start({}, ({ state }) => {
      state.devices = { [ID]: washer(255) };
    });
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenCalledWith("miele", SOURCE, "offline");
    expect(t.deviceManager.updateDeviceData).not.toHaveBeenCalled();
  });

  it("refreshes an expired token once for concurrent calls and keeps the new refresh token", async () => {
    const t = await start({ token_expires_at: "0" });
    await Promise.all([t.plugin.refresh(), t.plugin.refresh()]);
    expect(t.state.tokenCalls).toBe(1);
    expect(t.settings.get("integration.miele.refresh_token")).toBe("rt2");
  });

  it("asks to connect again when the refresh is refused, and stops asking for tokens", async () => {
    const t = await start({ token_expires_at: "0" }, ({ state }) => {
      state.token = () => json({ error: "invalid_grant" }, 400);
    });
    expect(t.plugin.getStatus()).toBe("error");
    expect(t.plugin.getStatusDetail()).toContain("Connect to Miele again");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(t.state.tokenCalls).toBe(1);
  });

  it("waits, retries, and marks the machine offline while the cloud refuses", async () => {
    const t = await start();
    t.state.devicesStatus = 503;
    // 120 s of silence closes the stream, and the retry 5 s later finds the API down.
    await vi.advanceTimersByTimeAsync(126_000);
    expect(t.plugin.getStatus()).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(t.deviceManager.updateDeviceStatus).toHaveBeenCalledWith("miele", SOURCE, "offline");
    t.state.devicesStatus = 200;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.plugin.getStatus()).toBe("connected");
  });

  it.each(["closes", "fails"] as const)(
    "slows down and keeps the machine online when only the stream %s",
    async (stream) => {
      const t = await start({}, ({ state }) => {
        state.stream = stream;
      });
      await vi.advanceTimersByTimeAsync(600_000);
      // Waits 5, 10, 20, 40, 80, 160, then 300 s: not one call every 5 s.
      expect(t.state.streamCalls).toBeLessThan(10);
      expect(t.plugin.getStatus()).toBe("connected");
      expect(t.plugin.getStatusDetail()).toContain("Live updates");
      expect(t.deviceManager.updateDeviceStatus).not.toHaveBeenCalled();
      expect(t.eventBus.emit).toHaveBeenCalledTimes(1);
    },
  );

  it("never logs the serial number or a token", async () => {
    const t = await start();
    t.state.devicesStatus = 503;
    await vi.advanceTimersByTimeAsync(200_000);
    const logged = JSON.stringify(
      Object.values(t.logger).flatMap((fn) => fn.mock.calls),
      (_k, v) => (v instanceof Error ? v.message : v),
    );
    expect(logged).toContain("503");
    expect(logged).not.toContain(ID);
    expect(logged).not.toContain("secret-");
  });
});

describe("SseParser", () => {
  it("rebuilds an event cut across chunks, with either line ending", () => {
    const parser = new SseParser();
    expect(parser.push('event: devices\r\ndata: {"a"')).toEqual([]);
    expect(parser.push(":1}\r\n\r")).toEqual([]);
    expect(parser.push("\nevent: ping\ndata: ping\n\n")).toEqual([
      { event: "devices", data: '{"a":1}' },
      { event: "ping", data: "ping" },
    ]);
  });
});

describe("retryDelay", () => {
  it("doubles up to five minutes", () => {
    expect([0, 1, 2, 3, 20].map(retryDelay)).toEqual([5_000, 5_000, 10_000, 20_000, 300_000]);
  });
});
