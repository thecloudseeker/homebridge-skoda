import * as hapNodejs from "@homebridge/hap-nodejs";
import type {
  API,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from "homebridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matterUuids } from "../src/matter/matterVehicle.js";
import type { MatterDevice } from "../src/matter/types.js";
import { SkodaPlatform, setDisplayName } from "../src/platform.js";
import {
  TEST_TOKEN,
  TEST_VIN,
  loadFixture,
  mockResponse,
  problem,
} from "./helpers.js";

const hap = hapNodejs as unknown as API["hap"];

function fakeApi() {
  const handlers = new Map<string, () => void>();
  const api = {
    hap,
    platformAccessory: hapNodejs.Accessory,
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
    updatePlatformAccessories: vi.fn(),
  };
  return {
    api: api as unknown as API,
    register: api.registerPlatformAccessories,
    update: api.updatePlatformAccessories,
    launch: () => handlers.get("didFinishLaunching")?.(),
    shutdown: () => handlers.get("shutdown")?.(),
  };
}

function fakeLog() {
  return Object.assign(vi.fn(), {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    log: vi.fn(),
  }) as unknown as Logging;
}

const config = {
  platform: "Skoda",
  vehicles: [{ name: "Octi", vin: TEST_VIN, token: TEST_TOKEN }],
} as unknown as PlatformConfig;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SkodaPlatform", () => {
  it("publishes a new vehicle only once its services exist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(mockResponse({ body: loadFixture("gasoline-live") })),
      ),
    );
    const { api, register, update, launch, shutdown } = fakeApi();
    new SkodaPlatform(fakeLog(), config, api);
    launch();
    expect(register).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(0);
    expect(register).toHaveBeenCalledOnce();
    // Registering saves the new services; no separate cache update is needed.
    expect(update).not.toHaveBeenCalled();
    const [accessory] = register.mock.calls[0]![2] as PlatformAccessory[];
    const names = accessory!.services
      .filter((service) => service.subtype)
      .map(
        (service) =>
          service.getCharacteristic(hap.Characteristic.ConfiguredName).value,
      );
    expect(names).toEqual([
      "Fuel",
      "Doors",
      "Windows",
      "Trunk",
      "Bonnet",
      "Sunroof",
      "Locked",
    ]);

    // Later polls do not register the vehicle again.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(register).toHaveBeenCalledOnce();
    shutdown();
  });

  it("waits with publishing while the API is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          mockResponse({ status: 503, body: problem(503) }),
        )
        .mockResolvedValue(
          mockResponse({ body: loadFixture("gasoline-live") }),
        ),
    );
    const { api, register, launch, shutdown } = fakeApi();
    new SkodaPlatform(fakeLog(), config, api);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(register).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(register).toHaveBeenCalledOnce();
    shutdown();
  });

  it("waits with publishing while the API returns no vehicle data", async () => {
    const outage = {
      vehicle: {},
      errors: [{ type: "VEHICLE_STATUS_UNAVAILABLE" }],
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(mockResponse({ body: outage }))
        .mockResolvedValue(
          mockResponse({ body: loadFixture("gasoline-live") }),
        ),
    );
    const { api, register, launch, shutdown } = fakeApi();
    new SkodaPlatform(fakeLog(), config, api);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(register).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(register).toHaveBeenCalledOnce();
    shutdown();
  });

  it("prefers a valid entry over an invalid one with the same VIN", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(mockResponse({ body: loadFixture("gasoline-live") })),
      ),
    );
    const { api, launch, shutdown } = fakeApi();
    const log = fakeLog();
    const platform = new SkodaPlatform(
      log,
      {
        ...config,
        vehicles: [
          { name: "Octi", vin: TEST_VIN, token: "" },
          { name: "Octi", vin: TEST_VIN, token: TEST_TOKEN },
        ],
      },
      api,
    );
    const uuid = hap.uuid.generate(
      `@thecloudseeker/homebridge-skoda:${TEST_VIN}`,
    );
    platform.configureAccessory(
      new hapNodejs.Accessory("Octi", uuid) as unknown as PlatformAccessory,
    );
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalledWith(
      expect.stringContaining("configured twice"),
    );
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Keeping vehicle"),
    );
    shutdown();
  });

  it("keeps a cached vehicle whose entry is invalid, without polling", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { api, launch, shutdown } = fakeApi();
    const log = fakeLog();
    const platform = new SkodaPlatform(
      log,
      {
        ...config,
        vehicles: [{ name: "Octi", vin: TEST_VIN, token: "" }],
      },
      api,
    );
    const uuid = hap.uuid.generate(
      `@thecloudseeker/homebridge-skoda:${TEST_VIN}`,
    );
    const cached = new hapNodejs.Accessory("Octi", uuid);
    const outlet = cached.addService(
      hapNodejs.Service.Outlet,
      "Charging",
      "charging",
    );
    const doors = cached.addService(
      hapNodejs.Service.ContactSensor,
      "Doors",
      "doors",
    );
    platform.configureAccessory(cached as unknown as PlatformAccessory);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    // The Home app shows the kept vehicle as unreachable instead of switches that do nothing.
    const on = outlet.getCharacteristic(hapNodejs.Characteristic.On);
    await expect(on.handleSetRequest(true)).rejects.toBe(-70402);
    await expect(on.handleGetRequest()).rejects.toBe(-70402);
    await expect(
      doors
        .getCharacteristic(hapNodejs.Characteristic.ContactSensorState)
        .handleGetRequest(),
    ).rejects.toBe(-70402);
    expect(fetch).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      "Skipping vehicle: vehicles[0].token is missing",
    );
    expect(log.warn).toHaveBeenCalledWith(
      "Keeping vehicle …9999 in HomeKit, but not updating it until vehicles[0] is fixed",
    );
    shutdown();
  });

  it("removes a cached vehicle that is no longer configured", () => {
    const { api, launch, shutdown } = fakeApi();
    const platform = new SkodaPlatform(
      fakeLog(),
      { ...config, vehicles: [] },
      api,
    );
    const uuid = hap.uuid.generate(
      `@thecloudseeker/homebridge-skoda:${TEST_VIN}`,
    );
    const cached = new hapNodejs.Accessory(
      "Octi",
      uuid,
    ) as unknown as PlatformAccessory;
    platform.configureAccessory(cached);
    launch();
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(
      "@thecloudseeker/homebridge-skoda",
      "Skoda",
      [cached],
    );
    shutdown();
  });

  it("applies a new name from the config to a cached vehicle", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(mockResponse({ body: loadFixture("gasoline-live") })),
      ),
    );
    const { api, update, launch, shutdown } = fakeApi();
    const log = fakeLog();
    const platform = new SkodaPlatform(log, config, api);
    const uuid = hap.uuid.generate(
      `@thecloudseeker/homebridge-skoda:${TEST_VIN}`,
    );
    const cached = new hapNodejs.Accessory("Old name", uuid);
    // The HAP accessory stands in for Homebridge's PlatformAccessory, which adds this method.
    const platformAccessory = Object.assign(cached, {
      updateDisplayName(name: string) {
        cached.displayName = name;
      },
    });
    platform.configureAccessory(
      platformAccessory as unknown as PlatformAccessory,
    );
    launch();
    expect(cached.displayName).toBe("Octi");
    expect(
      cached
        .getService(hapNodejs.Service.AccessoryInformation)
        ?.getCharacteristic(hapNodejs.Characteristic.Name).value,
    ).toBe("Octi");
    expect(update).toHaveBeenCalledWith([platformAccessory]);
    await vi.advanceTimersByTimeAsync(0);
    shutdown();
  });

  it("keeps a cached vehicle published from the start", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(mockResponse({ body: loadFixture("gasoline-live") })),
      ),
    );
    const { api, register, update, launch, shutdown } = fakeApi();
    const platform = new SkodaPlatform(fakeLog(), config, api);
    const uuid = hap.uuid.generate(
      `@thecloudseeker/homebridge-skoda:${TEST_VIN}`,
    );
    platform.configureAccessory(
      new hapNodejs.Accessory("Octi", uuid) as unknown as PlatformAccessory,
    );
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(register).not.toHaveBeenCalled();
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    // The services added to the cached vehicle are saved to the accessory cache.
    expect(update).toHaveBeenCalledOnce();
    shutdown();
  });
});

/** `api.matter` on a bridge that runs Matter, recording registrations. */
function fakeMatterApi() {
  return {
    uuid: hapNodejs.uuid,
    status: { InvalidInState: Error, Failure: Error },
    deviceTypes: {
      ContactSensor: { name: "ContactSensor" },
      OnOffOutlet: { name: "OnOffOutlet" },
    },
    registerPlatformAccessories: vi.fn(() => Promise.resolve()),
    unregisterPlatformAccessories: vi.fn(() => Promise.resolve()),
    updatePlatformAccessories: vi.fn(() => Promise.resolve()),
    updateAccessoryState: vi.fn(() => Promise.resolve()),
  };
}

function withMatter(api: API, matter: ReturnType<typeof fakeMatterApi>) {
  return Object.assign(api, {
    isMatterEnabled: () => true,
    matter: matter,
  });
}

const matterConfig = { ...config, matter: true } as unknown as PlatformConfig;

describe("SkodaPlatform with Matter", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(mockResponse({ body: loadFixture("gasoline-live") })),
      ),
    );
  });

  it("publishes Matter devices only with the setting on", async () => {
    const matter = fakeMatterApi();
    const { api, launch, shutdown } = fakeApi();
    new SkodaPlatform(fakeLog(), config, withMatter(api, matter));
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.registerPlatformAccessories).not.toHaveBeenCalled();
    shutdown();

    const second = fakeApi();
    new SkodaPlatform(fakeLog(), matterConfig, withMatter(second.api, matter));
    second.launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.registerPlatformAccessories).toHaveBeenCalled();
    second.shutdown();
  });

  it("explains when the bridge does not run Matter", async () => {
    const log = fakeLog();
    const { api, launch, shutdown } = fakeApi();
    new SkodaPlatform(log, matterConfig, api);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not run Matter"),
    );
    shutdown();
  });

  it("removes cached Matter devices when the setting is turned off", async () => {
    const matter = fakeMatterApi();
    const { api, launch, shutdown } = fakeApi();
    const platform = new SkodaPlatform(
      fakeLog(),
      config,
      withMatter(api, matter),
    );
    const cached: MatterDevice = {
      UUID: matterUuids(matter, TEST_VIN)[0]!,
      displayName: "Octi Doors",
      deviceType: { name: "ContactSensor" },
      serialNumber: "",
      manufacturer: "Škoda",
      model: "MyŠkoda vehicle",
      context: {},
    };
    platform.configureMatterAccessory(cached);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.unregisterPlatformAccessories).toHaveBeenCalledWith(
      expect.any(String),
      "Skoda",
      [cached],
    );
    shutdown();
  });

  it("keeps the Matter devices of a vehicle with an invalid entry, unreachable", async () => {
    const matter = fakeMatterApi();
    const { api, launch, shutdown } = fakeApi();
    const platform = new SkodaPlatform(
      fakeLog(),
      {
        ...matterConfig,
        vehicles: [{ name: "Octi", vin: TEST_VIN, token: "" }],
      },
      withMatter(api, matter),
    );
    platform.configureAccessory(
      new hapNodejs.Accessory(
        "Octi",
        hap.uuid.generate(`@thecloudseeker/homebridge-skoda:${TEST_VIN}`),
      ) as unknown as PlatformAccessory,
    );
    const uuids = matterUuids(matter, TEST_VIN);
    // The last function is the charging outlet.
    const outletUuid = uuids.at(-1)!;
    platform.configureMatterAccessory({
      UUID: outletUuid,
      displayName: "Octi Charging",
      deviceType: { name: "OnOffPlugInUnit" },
      serialNumber: "",
      manufacturer: "Škoda",
      model: "MyŠkoda vehicle",
      context: {},
    } as MatterDevice);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
    const [, , devices] = matter.registerPlatformAccessories.mock
      .calls[0] as unknown as [string, string, MatterDevice[]];
    expect(devices.map((device) => device.UUID)).toEqual([outletUuid]);
    // The device type comes from the plugin, not the cache, and commands are refused.
    expect(devices[0]?.deviceType).toEqual({ name: "OnOffOutlet" });
    await expect(devices[0]?.handlers?.onOff?.on?.()).rejects.toThrow(
      "config entry is invalid",
    );
    expect(matter.updateAccessoryState).toHaveBeenCalledWith(
      outletUuid,
      "bridgedDeviceBasicInformation",
      { reachable: false },
    );
    shutdown();
  });

  it("keeps the Matter devices of an invalid entry without a cached HomeKit accessory", async () => {
    const matter = fakeMatterApi();
    const { api, launch, shutdown } = fakeApi();
    const log = fakeLog();
    const platform = new SkodaPlatform(
      log,
      {
        ...matterConfig,
        // Two invalid entries with the same VIN keep the devices only once.
        vehicles: [
          { name: "Octi", vin: TEST_VIN, token: "" },
          { name: "Octi", vin: TEST_VIN, token: "" },
        ],
      },
      withMatter(api, matter),
    );
    const outletUuid = matterUuids(matter, TEST_VIN).at(-1)!;
    platform.configureMatterAccessory({
      UUID: outletUuid,
      displayName: "Octi Charging",
      deviceType: { name: "OnOffPlugInUnit" },
      serialNumber: "",
      manufacturer: "Škoda",
      model: "MyŠkoda vehicle",
      context: {},
    } as MatterDevice);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(matter.registerPlatformAccessories).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      "Keeping vehicle …9999 in Matter, unreachable until vehicles[0] is fixed",
    );
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("in HomeKit"),
    );
    shutdown();
  });

  it("keeps cached Matter devices of a configured vehicle", async () => {
    const matter = fakeMatterApi();
    const { api, launch, shutdown } = fakeApi();
    const platform = new SkodaPlatform(
      fakeLog(),
      matterConfig,
      withMatter(api, matter),
    );
    const cached: MatterDevice = {
      UUID: matterUuids(matter, TEST_VIN)[0]!,
      displayName: "Octi Doors",
      deviceType: { name: "ContactSensor" },
      serialNumber: "",
      manufacturer: "Škoda",
      model: "MyŠkoda vehicle",
      context: {},
    };
    platform.configureMatterAccessory(cached);
    launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled();
    shutdown();
  });
});

describe("setDisplayName", () => {
  it("uses updateDisplayName on Homebridge 2", () => {
    const updateDisplayName = vi.fn();
    const accessory = { displayName: "Old", updateDisplayName };
    setDisplayName(accessory as unknown as PlatformAccessory, "Octi");
    expect(updateDisplayName).toHaveBeenCalledWith("Octi");
  });

  it("sets both names directly on Homebridge 1.8, where the method is missing", () => {
    const hapAccessory = new hapNodejs.Accessory("Old", hap.uuid.generate("x"));
    const accessory = {
      displayName: "Old",
      _associatedHAPAccessory: hapAccessory,
    };
    setDisplayName(accessory as unknown as PlatformAccessory, "Octi");
    expect(accessory.displayName).toBe("Octi");
    // The HAP accessory's name is the one saved in the accessory cache.
    expect(hapAccessory.displayName).toBe("Octi");
  });
});
