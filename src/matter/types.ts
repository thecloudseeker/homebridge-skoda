/**
 * The parts of Homebridge 2's Matter API that the plugin uses. They are declared here instead of
 * imported from `homebridge`, because Homebridge 1.8 has no Matter types and the plugin still
 * builds against it. The platform casts `api.matter` to `MatterBridgeApi` in one place.
 */

export type MatterAttributes = Record<string, unknown>;

/**
 * A Matter accessory. `D` is Homebridge's endpoint type; the plugin only passes on the values it
 * gets from `deviceTypes`, so it does not need to know the type.
 */
export interface MatterDevice<D = unknown> {
  UUID: string;
  displayName: string;
  deviceType: D;
  serialNumber: string;
  manufacturer: string;
  model: string;
  firmwareRevision?: string;
  context: Record<string, unknown>;
  clusters?: Record<string, MatterAttributes>;
  handlers?: Record<string, Record<string, () => Promise<void>>>;
}

type StatusError = new (message?: string) => Error;

export interface MatterBridgeApi<D = unknown> {
  uuid: { generate: (data: string) => string };
  deviceTypes: { ContactSensor: D; OnOffOutlet: D };
  status: { InvalidInState: StatusError; Failure: StatusError };
  registerPlatformAccessories: (
    plugin: string,
    platform: string,
    accessories: MatterDevice<D>[],
  ) => Promise<void>;
  unregisterPlatformAccessories: (
    plugin: string,
    platform: string,
    accessories: MatterDevice<D>[],
  ) => Promise<void>;
  updatePlatformAccessories: (accessories: MatterDevice<D>[]) => Promise<void>;
  updateAccessoryState: (
    uuid: string,
    cluster: string,
    attributes: MatterAttributes,
  ) => Promise<void>;
}
