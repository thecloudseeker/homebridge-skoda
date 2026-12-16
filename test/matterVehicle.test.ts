import * as hapNodejs from "@homebridge/hap-nodejs";
import type { MatterAccessory, MatterAPI } from "homebridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkodaApiClient } from "../src/api/client.js";
import { RateBudget } from "../src/api/rateBudget.js";
import { parseVehicleConfig, type VehicleSettings } from "../src/config.js";
import {
  MATTER_FUNCTIONS,
  MatterVehicle,
  matterUuids,
} from "../src/matter/matterVehicle.js";
import type { MatterBridgeApi, MatterDevice } from "../src/matter/types.js";
import { VehicleController } from "../src/vehicle/vehicleController.js";
import {
  TEST_TOKEN,
  TEST_VIN,
  loadFixture,
  mockResponse,
  silentLogger,
} from "./helpers.js";

const MINUTE = 60_000;

// Compile-time check that Homebridge 2's Matter API still fits the plugin's own declaration.
type FitsHomebridge =
  MatterAPI extends MatterBridgeApi<MatterAccessory["deviceType"]>
    ? true
    : never;
const fitsHomebridge: FitsHomebridge = true;

class FakeStatus extends Error {}

/** The parts of `api.matter` the plugin uses, recording what it registers and sends. */
function fakeMatter() {
  const registered = new Map<string, MatterDevice>();
  const updates: { name: string; cluster: string; attributes: unknown }[] = [];
  const matter = {
    uuid: hapNodejs.uuid,
    deviceTypes: {
      ContactSensor: { name: "ContactSensor" },
      OnOffOutlet: { name: "OnOffOutlet" },
    },
    status: { InvalidInState: FakeStatus, Failure: FakeStatus },
    registerPlatformAccessories: vi.fn(
      (_plugin: string, _platform: string, accessories: MatterDevice[]) => {
        for (const accessory of accessories) {
          registered.set(accessory.UUID, accessory);
        }
        return Promise.resolve();
      },
    ),
    unregisterPlatformAccessories: vi.fn(
      (_plugin: string, _platform: string, accessories: MatterDevice[]) => {
        for (const accessory of accessories) {
          registered.delete(accessory.UUID);
        }
        return Promise.resolve();
      },
    ),
    updatePlatformAccessories: vi.fn(() => Promise.resolve()),
    updateAccessoryState: vi.fn(
      (uuid: string, cluster: string, attributes: unknown) => {
        const name = registered.get(uuid)?.displayName ?? uuid;
        updates.push({ name, cluster, attributes });
        return Promise.resolve();
      },
    ),
  };
  const byName = (name: string) =>
    [...registered.values()].find(
      (accessory) => accessory.displayName === name,
    );
  return {
    matter: matter as unknown as MatterBridgeApi,
    mocks: matter,
    registered,
    updates,
    byName,
    names: () => [...registered.values()].map((a) => a.displayName).sort(),
  };
}

/** Every Matter device of the vehicle as restored from the cache, named after `vehicleName`. */
function cachedDevices(vehicleName = "Enyaq") {
  const uuids = matterUuids(fakeMatter().matter, TEST_VIN);
  return new Map(
    MATTER_FUNCTIONS.map((fn, index) => [
      uuids[index]!,
      `${vehicleName} ${fn.name}`,
    ]),
  );
}

function settingsFor(overrides: Record<string, unknown> = {}): VehicleSettings {
  const result = parseVehicleConfig(
    { name: "Enyaq", vin: TEST_VIN, token: TEST_TOKEN, ...overrides },
    0,
  );
  if (!result.ok) {
    throw new Error(result.errors.join(", "));
  }
  return result.settings;
}

function setup({
  responses = [] as Response[],
  cached = new Map<string, string>(),
  settings = settingsFor(),
} = {}) {
  const queue = [...responses];
  const fetch = vi.fn<typeof globalThis.fetch>((_url, init) =>
    Promise.resolve(
      queue.shift() ??
        (init?.method === "GET"
          ? mockResponse({ body: loadFixture("enyaq") })
          : mockResponse({ status: 202 })),
    ),
  );
  const log = silentLogger();
  const controller = new VehicleController({
    client: new SkodaApiClient({
      token: TEST_TOKEN,
      vin: TEST_VIN,
      budget: new RateBudget(),
      fetch,
    }),
    log,
    pollingIntervalMinutes: 5,
  });
  const fake = fakeMatter();
  const vehicle = new MatterVehicle({
    matter: fake.matter,
    controller,
    settings,
    log,
    cached,
  });
  return { ...fake, controller, fetch, log, vehicle };
}

/** The Enyaq fixture with the doors open and charging stopped. */
function changedResponse() {
  const body = loadFixture("enyaq");
  body.vehicle.status!.overall.doors = "OPEN";
  body.vehicle.charging!.status!.state = "READY_FOR_CHARGING";
  return mockResponse({ body });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("MatterVehicle", () => {
  it("declares Homebridge 2's Matter API as it is", () => {
    expect(fitsHomebridge).toBe(true);
  });

  it("adds a device per supported function after the first update", async () => {
    const { controller, names, byName } = setup();
    expect(names()).toEqual([]);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).toEqual([
      "Enyaq Bonnet",
      "Enyaq Charging",
      "Enyaq Doors",
      "Enyaq Trunk",
      "Enyaq Windows",
    ]);
    // Closed doors are a contact; the fixture is charging.
    expect(byName("Enyaq Doors")?.clusters).toEqual({
      booleanState: { stateValue: true },
    });
    expect(byName("Enyaq Charging")?.clusters).toEqual({
      onOff: { onOff: true },
    });
    controller.stop();
  });

  it("sends only values that changed", async () => {
    const fetch = [
      mockResponse({ body: loadFixture("enyaq") }),
      changedResponse(),
    ];
    const { controller, updates } = setup({ responses: fetch });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    updates.length = 0;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(updates).toEqual([
      {
        name: "Enyaq Doors",
        cluster: "booleanState",
        attributes: { stateValue: false },
      },
      {
        name: "Enyaq Charging",
        cluster: "onOff",
        attributes: { onOff: false },
      },
    ]);
    controller.stop();
  });

  it("marks the devices unreachable while the data is stale", async () => {
    const { controller, updates } = setup({
      responses: [
        mockResponse({ body: loadFixture("enyaq") }),
        ...Array.from({ length: 5 }, () => mockResponse({ status: 500 })),
      ],
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    updates.length = 0;
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
    const reachability = updates.filter(
      (update) => update.cluster === "bridgedDeviceBasicInformation",
    );
    expect(reachability).toHaveLength(5);
    expect(reachability[0]?.attributes).toEqual({ reachable: false });
    controller.stop();
  });

  it("starts and stops charging from Matter", async () => {
    const { controller, fetch, byName } = setup();
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    const handlers = byName("Enyaq Charging")?.handlers?.onOff as {
      on: () => Promise<void>;
      off: () => Promise<void>;
    };
    await handlers.off();
    const url = fetch.mock.calls.at(-1)?.[0];
    expect(url instanceof URL ? url.href : url).toContain("/charging/stop");
    expect(controller.snapshot?.vehicle.charging?.status?.state).toBe(
      "READY_FOR_CHARGING",
    );
    controller.stop();
  });

  it("refuses commands while the data is stale", async () => {
    const { controller, fetch, byName, vehicle } = setup({
      cached: cachedDevices(),
      responses: [mockResponse({ status: 500 })],
    });
    // Only functions turned on are claimed; lights, window heating and plug lock are off by default.
    expect(vehicle.claimed.size).toBe(6);
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    const handlers = byName("Enyaq Charging")?.handlers?.onOff as {
      on: () => Promise<void>;
    };
    await expect(handlers.on()).rejects.toBeInstanceOf(FakeStatus);
    expect(fetch).toHaveBeenCalledTimes(1);
    controller.stop();
  });

  it("registers cached devices right away, unreachable until the first update", async () => {
    const { controller, names, updates } = setup({
      cached: cachedDevices(),
    });
    await vi.advanceTimersByTimeAsync(0);
    // Every function except those turned off by default (lights, window heating, plug lock).
    expect(names()).toHaveLength(6);
    expect(names()).toContain("Enyaq Sunroof");
    expect(
      updates.every((u) => u.cluster === "bridgedDeviceBasicInformation"),
    ).toBe(true);
    expect(updates[0]?.attributes).toEqual({ reachable: false });

    // A cached device always gets the real state, even if it matches the default.
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(updates).toContainEqual({
      name: "Enyaq Doors",
      cluster: "booleanState",
      attributes: { stateValue: true },
    });
    // The fixture reports the sunroof unsupported: removed after the second update.
    expect(names()).toContain("Enyaq Sunroof");
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(names()).not.toContain("Enyaq Sunroof");
    controller.stop();
  });

  it("follows the vehicle on Toggle", async () => {
    const { controller, fetch, byName } = setup();
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    const handlers = byName("Enyaq Charging")?.handlers?.onOff as {
      toggle: () => Promise<void>;
    };
    // The fixture is charging, so Toggle stops it, and the next Toggle starts it again.
    const lastUrl = () => {
      const url = fetch.mock.calls.at(-1)?.[0];
      return url instanceof URL ? url.href : url;
    };
    await handlers.toggle();
    expect(lastUrl()).toContain("/charging/stop");
    await handlers.toggle();
    expect(lastUrl()).toContain("/charging/start");
    controller.stop();
  });

  it("renames cached devices after the vehicle was renamed", async () => {
    const { mocks, updates, log } = setup({ cached: cachedDevices("Octi") });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updatePlatformAccessories).toHaveBeenCalledOnce();
    expect(updates).toContainEqual({
      name: "Enyaq Doors",
      cluster: "bridgedDeviceBasicInformation",
      attributes: { nodeLabel: "Enyaq Doors" },
    });
    expect(log.info).toHaveBeenCalledWith(
      'Renamed "Octi Doors" to "Enyaq Doors" in Matter',
    );
  });

  it("does not rename cached devices that kept their name", async () => {
    const { mocks } = setup({ cached: cachedDevices() });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.updatePlatformAccessories).not.toHaveBeenCalled();
  });

  it("does not add functions that are turned off", async () => {
    const { controller, names } = setup({
      settings: settingsFor({ features: { charging: false } }),
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).not.toContain("Enyaq Charging");
    controller.stop();
  });
});
