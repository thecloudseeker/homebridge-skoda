import type { Vehicle } from "../api/types.js";
import { CONTACTS } from "../accessory/services/body.js";
import {
  START_CHARGING,
  STOP_CHARGING,
} from "../accessory/services/charging.js";
import type { VehicleCommand } from "../accessory/services/common.js";
import type { FeatureToggles, VehicleSettings } from "../config.js";
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from "../settings.js";
import type { Logger } from "../util/logger.js";
import { maskVin } from "../util/redact.js";
import { isCharging } from "../vehicle/mapping.js";
import { featureSupport, type VehicleSnapshot } from "../vehicle/snapshot.js";
import type { VehicleController } from "../vehicle/vehicleController.js";
import type {
  MatterAttributes,
  MatterBridgeApi,
  MatterDevice,
} from "./types.js";

/** A device is removed only after this many updates report it unsupported, as in HomeKit. */
const REMOVE_AFTER_UNSUPPORTED_UPDATES = 2;

/** Matter's bridged device names (`nodeLabel`) are limited to 32 characters. */
const MAX_NAME_LENGTH = 32;

type Attributes = MatterAttributes;

/**
 * One function of the vehicle as its own Matter device. Matter has no grouping like a HomeKit
 * accessory with several services, so each function is a bridged device of its own, which can be
 * added and removed without touching the others.
 */
interface MatterFunction {
  id: string;
  name: string;
  feature: keyof FeatureToggles;
  deviceType: (matter: MatterBridgeApi) => unknown;
  cluster: string;
  /** The state before the first update with this value. */
  initial: Attributes;
  /** The attributes for the vehicle data, or `undefined` when the API did not report them. */
  state: (vehicle: Vehicle) => Attributes | undefined;
  /** For an on/off device: the commands for on and off. */
  onOff?: { on: VehicleCommand; off: VehicleCommand };
}

const CONTACT_FUNCTIONS: MatterFunction[] = CONTACTS.map((definition) => ({
  id: definition.feature,
  name: definition.displayName,
  feature: definition.feature,
  deviceType: (matter) => matter.deviceTypes.ContactSensor,
  cluster: "booleanState",
  // Matter's contact sensor: `true` means contact, i.e. closed (or off, locked).
  initial: { stateValue: true },
  state: (vehicle) => {
    const open = definition.isOpen(vehicle);
    return open === undefined ? undefined : { stateValue: !open };
  },
}));

export const MATTER_FUNCTIONS: readonly MatterFunction[] = [
  ...CONTACT_FUNCTIONS,
  {
    id: "charging",
    name: "Charging",
    feature: "charging",
    deviceType: (matter) => matter.deviceTypes.OnOffOutlet,
    cluster: "onOff",
    initial: { onOff: false },
    state: (vehicle) => {
      const charging = isCharging(vehicle);
      return charging === undefined ? undefined : { onOff: charging };
    },
    onOff: { on: START_CHARGING, off: STOP_CHARGING },
  },
];

/** The UUIDs of all Matter devices a vehicle can have, registered or not. */
export function matterUuids(matter: MatterBridgeApi, vin: string): string[] {
  return MATTER_FUNCTIONS.map((fn) => matterUuid(matter, vin, fn.id));
}

function matterUuid(matter: MatterBridgeApi, vin: string, id: string): string {
  return matter.uuid.generate(`${PLUGIN_NAME}:${vin}:matter:${id}`);
}

export interface MatterVehicleContext {
  matter: MatterBridgeApi;
  controller: VehicleController;
  settings: VehicleSettings;
  log: Logger;
  /** The Matter devices restored from Homebridge's cache, by UUID, with their cached names. */
  cached: ReadonlyMap<string, string>;
}

/**
 * The Matter devices of one vehicle, next to its HomeKit accessory. They follow the same vehicle
 * data and send the same commands. While the data is stale, every device is marked unreachable,
 * which controllers show like "No Response" in HomeKit, and commands are refused.
 */
export class MatterVehicle {
  /** The UUIDs this vehicle keeps; other cached Matter devices of the plugin are removed. */
  readonly claimed: ReadonlySet<string>;
  private readonly registered = new Map<string, MatterDevice>();
  private readonly unsupportedUpdates = new Map<string, number>();
  /** The attributes last sent per device and cluster, so unchanged values are not sent again. */
  private readonly sent = new Map<string, string>();
  private lastFetchedAt: number | undefined;
  /** Registration and state updates run one after another, in the order they were made. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: MatterVehicleContext) {
    // Cached devices are registered again right away, which gives them their command handlers
    // back before the first update; Homebridge keeps their endpoints, so pairings stay.
    const restore = MATTER_FUNCTIONS.filter(
      (fn) =>
        ctx.settings.features[fn.feature] && ctx.cached.has(this.uuid(fn)),
    );
    this.claimed = new Set(restore.map((fn) => this.uuid(fn)));
    this.register(restore, ctx.controller.snapshot);
    this.rename(restore);
    // Unreachable until the first update, as HomeKit shows "No Response" until then.
    this.push(ctx.controller.snapshot);
    ctx.controller.onUpdate((snapshot) => {
      this.sync(snapshot);
    });
  }

  /**
   * Homebridge keeps the cached endpoint of a restored device, and with it the old name. After the
   * vehicle was renamed in the config, the new name is sent and saved to the cache.
   */
  private rename(restored: readonly MatterFunction[]): void {
    const renamed = restored.flatMap((fn) => {
      const accessory = this.registered.get(fn.id);
      const cachedName = this.ctx.cached.get(this.uuid(fn));
      return accessory && cachedName !== accessory.displayName
        ? [{ fn, accessory, cachedName }]
        : [];
    });
    if (renamed.length === 0) {
      return;
    }
    this.enqueue(async () => {
      await this.ctx.matter.updatePlatformAccessories(
        renamed.map(({ accessory }) => accessory),
      );
      for (const { fn, accessory, cachedName } of renamed) {
        await this.ctx.matter.updateAccessoryState(
          accessory.UUID,
          "bridgedDeviceBasicInformation",
          { nodeLabel: accessory.displayName },
        );
        this.ctx.log.info(
          `Renamed "${cachedName ?? fn.name}" to "${accessory.displayName}" in Matter`,
        );
      }
    }, "rename devices in Matter");
  }

  private uuid(fn: MatterFunction): string {
    return matterUuid(this.ctx.matter, this.ctx.settings.vin, fn.id);
  }

  private sync(snapshot: VehicleSnapshot | undefined): void {
    const newUpdate =
      snapshot !== undefined && snapshot.fetchedAt !== this.lastFetchedAt;
    this.lastFetchedAt = snapshot?.fetchedAt ?? this.lastFetchedAt;
    const add: MatterFunction[] = [];
    const remove: MatterFunction[] = [];
    for (const fn of MATTER_FUNCTIONS) {
      const shown = this.registered.has(fn.id);
      const supported = snapshot
        ? featureSupport(snapshot, fn.feature)
        : undefined;
      if (!this.ctx.settings.features[fn.feature]) {
        continue;
      }
      if (supported === false) {
        if (shown && newUpdate) {
          const count = (this.unsupportedUpdates.get(fn.id) ?? 0) + 1;
          this.unsupportedUpdates.set(fn.id, count);
          if (count >= REMOVE_AFTER_UNSUPPORTED_UPDATES) {
            remove.push(fn);
          }
        }
        continue;
      }
      if (supported === true) {
        this.unsupportedUpdates.delete(fn.id);
        if (!shown) {
          add.push(fn);
        }
      }
    }
    this.unregister(remove);
    this.register(add, snapshot);
    this.push(snapshot);
  }

  private register(
    functions: readonly MatterFunction[],
    snapshot: VehicleSnapshot | undefined,
  ): void {
    if (functions.length === 0) {
      return;
    }
    const accessories = functions.map((fn) => {
      const accessory = this.accessory(fn, snapshot);
      this.registered.set(fn.id, accessory);
      return accessory;
    });
    this.enqueue(async () => {
      await this.ctx.matter.registerPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        accessories,
      );
      for (const fn of functions) {
        this.ctx.log.info(`Added ${fn.name} to Matter`);
      }
    }, "add devices to Matter");
  }

  private unregister(functions: readonly MatterFunction[]): void {
    const accessories = functions.flatMap((fn) => {
      const accessory = this.registered.get(fn.id);
      this.registered.delete(fn.id);
      this.unsupportedUpdates.delete(fn.id);
      for (const key of this.sent.keys()) {
        if (key.startsWith(`${fn.id}:`)) {
          this.sent.delete(key);
        }
      }
      return accessory ? [accessory] : [];
    });
    if (accessories.length === 0) {
      return;
    }
    this.enqueue(async () => {
      await this.ctx.matter.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        accessories,
      );
      for (const fn of functions) {
        this.ctx.log.info(`Removed ${fn.name} from Matter`);
      }
    }, "remove devices from Matter");
  }

  private accessory(
    fn: MatterFunction,
    snapshot: VehicleSnapshot | undefined,
  ): MatterDevice {
    const { matter, settings } = this.ctx;
    const reported = snapshot ? fn.state(snapshot.vehicle) : undefined;
    // A device restored from the cache keeps its cached state, so only a reported value counts
    // as sent; the first update then always sends the real one.
    if (reported) {
      this.sent.set(`${fn.id}:${fn.cluster}`, JSON.stringify(reported));
    }
    const state = reported ?? fn.initial;
    const accessory: MatterDevice = {
      UUID: this.uuid(fn),
      displayName: `${settings.name} ${fn.name}`.slice(0, MAX_NAME_LENGTH),
      deviceType: fn.deviceType(matter),
      serialNumber: `${maskVin(settings.vin)}-${fn.id}`,
      manufacturer: "Škoda",
      model: "MyŠkoda vehicle",
      firmwareRevision: PLUGIN_VERSION,
      context: {},
      clusters: { [fn.cluster]: state },
    };
    if (fn.onOff) {
      const { on, off } = fn.onOff;
      accessory.handlers = {
        onOff: {
          on: () => this.run(fn, on, { onOff: true }),
          off: () => this.run(fn, off, { onOff: false }),
          // Controllers and bound switches may send Toggle; it follows what the vehicle reports.
          toggle: () => {
            const vehicle = this.ctx.controller.snapshot?.vehicle;
            const isOn = vehicle ? fn.state(vehicle)?.onOff === true : false;
            return isOn
              ? this.run(fn, off, { onOff: false })
              : this.run(fn, on, { onOff: true });
          },
        },
      };
    }
    return accessory;
  }

  /** Runs a command from a Matter controller; Matter has already set the new state. */
  private async run(
    fn: MatterFunction,
    command: VehicleCommand,
    expected: Attributes,
  ): Promise<void> {
    const { controller, matter } = this.ctx;
    if (controller.isStale()) {
      controller.noteBlockedCommand();
      throw new matter.status.InvalidInState("No current vehicle data");
    }
    this.sent.set(`${fn.id}:${fn.cluster}`, JSON.stringify(expected));
    try {
      await controller.runCommand(command.label, command.send, command.options);
    } catch {
      // Show the vehicle's state again, as HomeKit does after a failed command.
      this.sent.delete(`${fn.id}:${fn.cluster}`);
      setTimeout(() => {
        this.push(controller.snapshot);
      }, 500).unref();
      throw new matter.status.Failure(`${command.label} failed`);
    }
  }

  /** Sends the values that changed, and whether the devices are reachable. */
  private push(snapshot: VehicleSnapshot | undefined): void {
    const reachable = !this.ctx.controller.isStale();
    for (const fn of MATTER_FUNCTIONS) {
      if (!this.registered.has(fn.id)) {
        continue;
      }
      const state = snapshot ? fn.state(snapshot.vehicle) : undefined;
      if (state) {
        this.send(fn, fn.cluster, state);
      }
      this.send(fn, "bridgedDeviceBasicInformation", { reachable });
    }
  }

  private send(fn: MatterFunction, cluster: string, attributes: Attributes) {
    const key = `${fn.id}:${cluster}`;
    const value = JSON.stringify(attributes);
    if (this.sent.get(key) === value) {
      return;
    }
    this.sent.set(key, value);
    const uuid = this.uuid(fn);
    this.enqueue(async () => {
      await this.ctx.matter.updateAccessoryState(uuid, cluster, attributes);
    }, `update ${fn.name} in Matter`);
  }

  private enqueue(task: () => Promise<void>, what: string): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      this.ctx.log.warn(
        `Could not ${what}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
}

/**
 * For a vehicle that is kept but not updated, because its config entry is invalid: its cached
 * Matter devices are registered again, so they stay on the bridge, but unreachable, and refuse
 * commands, as the HomeKit accessory answers "No Response". Returns the UUIDs it keeps.
 */
export function keepMatterDevicesUnavailable(
  matter: MatterBridgeApi,
  vin: string,
  cached: ReadonlyMap<string, MatterDevice>,
  log: Logger,
): string[] {
  const refuse = () =>
    Promise.reject(
      new matter.status.InvalidInState("The vehicle's config entry is invalid"),
    );
  const devices = MATTER_FUNCTIONS.flatMap((fn) => {
    const device = cached.get(matterUuid(matter, vin, fn.id));
    if (!device) {
      return [];
    }
    // The cache holds only the name of the device type, so it is taken from the function.
    const kept: MatterDevice = {
      ...device,
      deviceType: fn.deviceType(matter),
      handlers: fn.onOff
        ? { onOff: { on: refuse, off: refuse, toggle: refuse } }
        : undefined,
    };
    return [kept];
  });
  if (devices.length === 0) {
    return [];
  }
  const keep = async () => {
    await matter.registerPlatformAccessories(
      PLUGIN_NAME,
      PLATFORM_NAME,
      devices,
    );
    for (const device of devices) {
      await matter.updateAccessoryState(
        device.UUID,
        "bridgedDeviceBasicInformation",
        { reachable: false },
      );
    }
  };
  keep().catch((error: unknown) => {
    log.warn(
      `Could not keep the Matter devices of vehicle ${maskVin(vin)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return devices.map((device) => device.UUID);
}
