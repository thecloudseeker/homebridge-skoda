import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from "homebridge";
import { SkodaApiClient } from "./api/client.js";
import { DEFAULT_RATE_LIMIT, RateBudget } from "./api/rateBudget.js";
import {
  configuredVin,
  parseVehicleConfig,
  type VehicleSettings,
} from "./config.js";
import {
  VehicleAccessory,
  markUnavailable,
} from "./accessory/vehicleAccessory.js";
import {
  MatterVehicle,
  keepMatterDevicesUnavailable,
} from "./matter/matterVehicle.js";
import type { MatterBridgeApi, MatterDevice } from "./matter/types.js";
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from "./settings.js";
import { createVehicleLogger, type Logger } from "./util/logger.js";
import { maskVin } from "./util/redact.js";
import { VehicleController } from "./vehicle/vehicleController.js";

export class SkodaPlatform implements DynamicPlatformPlugin {
  private readonly cachedAccessories = new Map<string, PlatformAccessory>();
  private readonly controllers: VehicleController[] = [];
  private readonly cachedMatterAccessories = new Map<string, MatterDevice>();
  /** Matter devices that a configured vehicle keeps; other cached ones are removed. */
  private readonly claimedMatterUuids = new Set<string>();
  /** The Matter API for the vehicles: only when the setting `matter` is on and the bridge runs Matter. */
  private vehicleMatter: MatterBridgeApi | undefined;

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    api.on("didFinishLaunching", () => {
      this.setUpVehicles();
    });
    api.on("shutdown", () => {
      for (const controller of this.controllers) {
        controller.stop();
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  /** Homebridge hands over the whole cached accessory; its handler types are wider than ours. */
  configureMatterAccessory(accessory: { UUID: string }): void {
    this.cachedMatterAccessories.set(accessory.UUID, accessory as MatterDevice);
  }

  /** The Matter API when the bridge runs Matter (Homebridge 2); Homebridge 1.8 has none. */
  private bridgeMatter(): MatterBridgeApi | undefined {
    // Typed by hand: Homebridge 1.8 has neither of the two.
    const api = this.api as unknown as {
      isMatterEnabled?: () => boolean;
      matter?: MatterBridgeApi;
    };
    const enabled =
      typeof api.isMatterEnabled === "function" && api.isMatterEnabled();
    return enabled ? api.matter : undefined;
  }

  private setUpVehicles(): void {
    const matter = this.bridgeMatter();
    if (this.config.matter === true && !matter) {
      this.log.warn(
        "Matter is turned on in the settings, but this bridge does not run Matter. It needs " +
          "Homebridge 2 with Matter enabled for the bridge.",
      );
    }
    // With the setting off, no vehicle claims a Matter device, so cached ones are removed below.
    this.vehicleMatter = this.config.matter === true ? matter : undefined;
    const rawVehicles: unknown[] = Array.isArray(this.config.vehicles)
      ? (this.config.vehicles as unknown[])
      : [];
    if (rawVehicles.length === 0) {
      this.log.warn("No vehicles configured.");
    }

    const activeUuids = new Set<string>();
    const invalid: { raw: unknown; index: number }[] = [];
    const entries = rawVehicles.map((raw, index) => ({
      raw,
      index,
      result: parseVehicleConfig(raw, index),
    }));
    // Valid entries first, so one that is being fixed wins over an invalid leftover of the same
    // VIN instead of being skipped as configured twice.
    for (const { raw, index, result } of entries) {
      if (result.ok) {
        continue;
      }
      for (const error of result.errors) {
        this.log.error(`Skipping vehicle: ${error}`);
      }
      invalid.push({ raw, index });
    }
    entries.forEach(({ index, result }) => {
      if (!result.ok) {
        return;
      }
      const { settings } = result;
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${settings.vin}`);
      if (activeUuids.has(uuid)) {
        this.log.error(
          `Skipping vehicles[${index}]: VIN ${maskVin(settings.vin)} is configured twice`,
        );
        return;
      }
      activeUuids.add(uuid);

      const log = createVehicleLogger(this.log, settings.name, settings.vin, [
        settings.token,
        settings.spin,
      ]);
      for (const warning of result.warnings) {
        log.warn(warning);
      }
      this.setUpVehicle(settings, uuid, log);
    });
    for (const { raw, index } of invalid) {
      this.keepCachedVehicle(raw, index, activeUuids);
    }

    for (const [uuid, accessory] of this.cachedAccessories) {
      if (!activeUuids.has(uuid)) {
        this.log.info(
          `Removing vehicle "${accessory.displayName}" that is no longer configured`,
        );
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
      }
    }
    this.removeUnclaimedMatterAccessories(matter);
  }

  private removeUnclaimedMatterAccessories(
    matter: MatterBridgeApi | undefined,
  ): void {
    const unclaimed = [...this.cachedMatterAccessories.values()].filter(
      (accessory) => !this.claimedMatterUuids.has(accessory.UUID),
    );
    if (!matter || unclaimed.length === 0) {
      return;
    }
    for (const accessory of unclaimed) {
      this.log.info(`Removing "${accessory.displayName}" from Matter`);
    }
    matter
      .unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, unclaimed)
      .catch((error: unknown) => {
        this.log.warn(
          `Could not remove devices from Matter: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  /**
   * An entry that cannot be used, e.g. with an empty API key while the key is being replaced,
   * still names its vehicle. Its cached HomeKit accessory and Matter devices stay registered, so
   * rooms, names and automations are kept, and they show as unreachable until the entry is fixed.
   */
  private keepCachedVehicle(
    raw: unknown,
    index: number,
    activeUuids: Set<string>,
  ): void {
    const vin = configuredVin(raw);
    if (!vin) {
      return;
    }
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${vin}`);
    // A valid entry, or an earlier invalid one, with the same VIN already handles the vehicle.
    if (activeUuids.has(uuid)) {
      return;
    }
    activeUuids.add(uuid);
    // HomeKit and Matter are kept independently: either cache can hold the vehicle without the
    // other, for example when the HomeKit accessory was removed in the Homebridge UI.
    const cached = this.cachedAccessories.get(uuid);
    if (cached) {
      markUnavailable(this.api.hap, cached);
      this.log.warn(
        `Keeping vehicle ${maskVin(vin)} in HomeKit, but not updating it until vehicles[${index}] is fixed`,
      );
    }
    const matter = this.vehicleMatter;
    if (matter) {
      const kept = keepMatterDevicesUnavailable(
        matter,
        vin,
        this.cachedMatterAccessories,
        this.log,
      );
      for (const matterUuid of kept) {
        this.claimedMatterUuids.add(matterUuid);
      }
      if (kept.length > 0) {
        this.log.warn(
          `Keeping vehicle ${maskVin(vin)} in Matter, unreachable until vehicles[${index}] is fixed`,
        );
      }
    }
  }

  /** A cached vehicle keeps its old name unless the new one from the config is applied. */
  private rename(
    accessory: PlatformAccessory,
    name: string,
    log: Logger,
  ): void {
    log.info(`Renamed from "${accessory.displayName}"`);
    setDisplayName(accessory, name);
    accessory
      .getService(this.api.hap.Service.AccessoryInformation)
      ?.setCharacteristic(this.api.hap.Characteristic.Name, name);
    this.api.updatePlatformAccessories([accessory]);
  }

  private setUpVehicle(
    settings: VehicleSettings,
    uuid: string,
    log: Logger,
  ): void {
    const matter = this.vehicleMatter;
    const cached = this.cachedAccessories.get(uuid);
    const accessory =
      cached ?? new this.api.platformAccessory(settings.name, uuid);
    if (cached && cached.displayName !== settings.name) {
      this.rename(cached, settings.name, log);
    }

    const client = new SkodaApiClient({
      token: settings.token,
      vin: settings.vin,
      budget: new RateBudget(),
      userAgent: `homebridge-skoda/${PLUGIN_VERSION}`,
      onKeyExpiry: (expiresAt) => {
        controller.noteKeyExpiry(expiresAt);
      },
    });
    const controller = new VehicleController({
      client,
      log,
      pollingIntervalMinutes: settings.pollingIntervalMinutes,
    });
    this.controllers.push(controller);

    // A new vehicle is saved with its services when it is registered below.
    let registered = cached !== undefined;
    new VehicleAccessory({
      hap: this.api.hap,
      accessory,
      controller,
      settings,
      log,
      onServicesChanged: () => {
        if (registered) {
          this.api.updatePlatformAccessories([accessory]);
        }
      },
    });

    if (matter) {
      const matterVehicle = new MatterVehicle({
        matter,
        controller,
        settings,
        log,
        cached: new Map(
          [...this.cachedMatterAccessories.values()].map((accessory) => [
            accessory.UUID,
            accessory.displayName,
          ]),
        ),
      });
      for (const matterUuid of matterVehicle.claimed) {
        this.claimedMatterUuids.add(matterUuid);
      }
    }

    if (!cached) {
      // A new vehicle is published once the first poll has created its services. Services added
      // after publishing change the accessory while the Home app may be pairing it, and the Home
      // app then replaces the service names with generic ones ("Contact Sensor 2").
      const unsubscribe = controller.onUpdate((snapshot) => {
        // Only an update with vehicle data creates the services. An empty response during an
        // outage would publish the vehicle without them, and the Home app then names services
        // added later generically ("Contact Sensor 2").
        if (!snapshot || controller.isStale()) {
          return;
        }
        unsubscribe();
        registered = true;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        log.info("Added vehicle");
      });
    }

    const pollsPerHour = Math.ceil(60 / settings.pollingIntervalMinutes);
    log.info(
      `Polling every ${settings.pollingIntervalMinutes} min (${pollsPerHour} of ${DEFAULT_RATE_LIMIT} requests per hour, ` +
        `${Math.max(0, DEFAULT_RATE_LIMIT - pollsPerHour)} left for commands)`,
    );
    controller.start();
  }
}

/**
 * `PlatformAccessory.updateDisplayName()` exists since Homebridge 2. On 1.8 the same two fields are
 * set directly: the platform accessory's name and that of the HAP accessory it wraps, which is the
 * one saved in the accessory cache.
 */
export function setDisplayName(
  accessory: PlatformAccessory,
  name: string,
): void {
  // Typed by hand: the Homebridge 2 types declare updateDisplayName, but 1.8 does not have it.
  const compatible = accessory as unknown as {
    displayName: string;
    updateDisplayName?: (name: string) => void;
    _associatedHAPAccessory?: { displayName: string };
  };
  if (typeof compatible.updateDisplayName === "function") {
    compatible.updateDisplayName(name);
    return;
  }
  compatible.displayName = name;
  if (compatible._associatedHAPAccessory) {
    compatible._associatedHAPAccessory.displayName = name;
  }
}
