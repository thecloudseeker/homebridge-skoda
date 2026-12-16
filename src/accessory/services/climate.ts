import type { CharacteristicValue, Service } from "homebridge";
import type { Vehicle } from "../../api/types.js";
import {
  CLIMATE_TEMPERATURE_MAX,
  CLIMATE_TEMPERATURE_MIN,
  CLIMATE_TEMPERATURE_STEP,
  clampTemperature,
} from "../../config.js";
import {
  climateValues,
  isActiveVentilationOn,
  isAuxiliaryHeatingOn,
} from "../../vehicle/mapping.js";
import {
  ServiceBinding,
  debounce,
  pause,
  type ServiceType,
  type VehicleCommand,
} from "./common.js";

const SLIDER_DEBOUNCE_MS = 3000;
/** Pause between stop and start when the temperature changes while running; undocumented by the API. */
const RESTART_PAUSE_MS = 10_000;

/**
 * Heater cooler for the air conditioning. The API reports no cabin temperature, so the current
 * temperature mirrors the target temperature. The API has no heat/cool modes, so the target state
 * is fixed to AUTO and both thresholds always hold the same target temperature.
 */
export class ClimateBinding extends ServiceBinding {
  readonly feature = "climate";
  protected readonly serviceType: ServiceType =
    this.ctx.hap.Service.HeaterCooler;
  protected readonly subtype = "climate";
  protected readonly displayName = "Climate";

  /** Temperature chosen in HomeKit that the vehicle has not confirmed yet. */
  private pendingCelsius: number | undefined;
  /** What the vehicle reported when the pending temperature was set. */
  private pendingBaseline: number | undefined;

  private readonly applyTemperature = debounce(
    SLIDER_DEBOUNCE_MS,
    (celsius: number) => {
      void this.restartWithTemperature(celsius);
    },
    this.ctx.controller.signal,
  );

  protected override configure(service: Service): void {
    const { Characteristic } = this.ctx.hap;
    const temperatureProps = {
      minValue: CLIMATE_TEMPERATURE_MIN,
      maxValue: CLIMATE_TEMPERATURE_MAX,
      minStep: CLIMATE_TEMPERATURE_STEP,
    };
    // A new service starts with HAP's defaults (0 and 10 °C), below the 16 °C minimum. Move them
    // into both the default and the new range first, or HAP warns about an illegal value.
    for (const threshold of [
      Characteristic.HeatingThresholdTemperature,
      Characteristic.CoolingThresholdTemperature,
    ]) {
      const characteristic = service.getCharacteristic(threshold);
      if (Number(characteristic.value) < CLIMATE_TEMPERATURE_MIN) {
        characteristic.updateValue(CLIMATE_TEMPERATURE_MIN);
      }
      characteristic.setProps(temperatureProps);
    }
    service
      .getCharacteristic(Characteristic.TargetHeaterCoolerState)
      .setProps({ validValues: [Characteristic.TargetHeaterCoolerState.AUTO] });
    service.updateCharacteristic(
      Characteristic.TargetHeaterCoolerState,
      Characteristic.TargetHeaterCoolerState.AUTO,
    );
    this.showTemperature(this.ctx.settings.climateTemperature);

    service
      .getCharacteristic(Characteristic.Active)
      .onSet(async (value: CharacteristicValue) => {
        if (value === Characteristic.Active.ACTIVE) {
          await this.start();
        } else {
          await this.command(
            "Stop air conditioning",
            (client) => client.stopAirConditioning(),
            {
              operations: ["stopAirConditioning"],
              optimistic: {
                part: "airConditioning",
                apply: (vehicle) => {
                  if (vehicle.airConditioning) {
                    vehicle.airConditioning.state = "OFF";
                  }
                },
              },
            },
          );
        }
      });

    const onThreshold = (value: CharacteristicValue) => {
      this.assertCanSend();
      const celsius = clampTemperature(Number(value));
      this.pendingCelsius = celsius;
      this.pendingBaseline = this.reportedCelsius(
        this.ctx.controller.snapshot?.vehicle,
      );
      setTimeout(() => {
        this.showTemperature(celsius);
      }, 100).unref();
      this.applyTemperature(celsius);
    };
    service
      .getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .onSet(onThreshold);
    service
      .getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .onSet(onThreshold);
  }

  protected render(_service: Service, vehicle: Vehicle): void {
    const { Active, CurrentHeaterCoolerState } = this.ctx.hap.Characteristic;
    const values = climateValues(vehicle);
    if (values.active !== undefined) {
      this.set(Active, values.active ? Active.ACTIVE : Active.INACTIVE);
    }
    if (values.mode !== undefined) {
      const states = {
        INACTIVE: CurrentHeaterCoolerState.INACTIVE,
        IDLE: CurrentHeaterCoolerState.IDLE,
        HEATING: CurrentHeaterCoolerState.HEATING,
        COOLING: CurrentHeaterCoolerState.COOLING,
      };
      this.set(CurrentHeaterCoolerState, states[values.mode]);
    }
    // The pending temperature ends once the vehicle reports it, and also when the vehicle
    // reports a different target than before, e.g. set in the MyŠkoda app: that one is newer.
    const reported = this.reportedCelsius(vehicle);
    if (
      this.pendingCelsius !== undefined &&
      reported !== undefined &&
      (reported === this.pendingCelsius || reported !== this.pendingBaseline)
    ) {
      this.pendingCelsius = undefined;
    }
    this.showTemperature(this.targetCelsius(vehicle));
  }

  /** The vehicle's target in HomeKit's range and steps, so it compares with a value from HomeKit. */
  private reportedCelsius(vehicle: Vehicle | undefined): number | undefined {
    const reported = vehicle ? climateValues(vehicle).targetCelsius : undefined;
    return reported === undefined ? undefined : clampTemperature(reported);
  }

  private targetCelsius(vehicle: Vehicle | undefined): number {
    return (
      this.pendingCelsius ??
      this.reportedCelsius(vehicle) ??
      this.ctx.settings.climateTemperature
    );
  }

  private showTemperature(celsius: number): void {
    const {
      CurrentTemperature,
      HeatingThresholdTemperature,
      CoolingThresholdTemperature,
    } = this.ctx.hap.Characteristic;
    this.set(CurrentTemperature, celsius);
    this.set(HeatingThresholdTemperature, celsius);
    this.set(CoolingThresholdTemperature, celsius);
  }

  private async start(): Promise<void> {
    const { label, send, options } = this.startCommand();
    await this.command(label, send, options);
  }

  private startCommand(): VehicleCommand {
    const celsius = this.targetCelsius(this.ctx.controller.snapshot?.vehicle);
    const { airConditioningWithoutExternalPower } = this.ctx.settings;
    return {
      label: `Start air conditioning at ${celsius} °C`,
      send: (client) =>
        client.startAirConditioning({
          targetTemperature: { value: celsius, unit: "CELSIUS" },
          ...(airConditioningWithoutExternalPower === undefined
            ? {}
            : { airConditioningWithoutExternalPower }),
        }),
      options: {
        operations: ["startAirConditioning"],
        optimistic: {
          part: "airConditioning",
          apply: (vehicle) => {
            // Heating or cooling is not known until the vehicle reports back.
            vehicle.airConditioning = {
              ...vehicle.airConditioning,
              state: "VENTILATION",
              targetTemperature: { value: celsius, unit: "CELSIUS" },
            };
          },
        },
      },
    };
  }

  /** A new temperature only takes effect on a restart; while off it is kept for the next start. */
  private async restartWithTemperature(celsius: number): Promise<void> {
    const vehicle = this.ctx.controller.snapshot?.vehicle;
    if (!vehicle || climateValues(vehicle).active !== true) {
      this.ctx.log.info(
        `Target temperature ${celsius} °C will be used on the next start`,
      );
      return;
    }
    // The data turned stale during the slider delay. A restart would send the stop, but the start
    // would then be blocked, leaving the air conditioning off.
    if (this.ctx.controller.isStale()) {
      this.ctx.log.info(
        `No current vehicle data; target temperature ${celsius} °C will be used on the next start`,
      );
      return;
    }
    try {
      await this.ctx.controller.runCommand(
        "Stop air conditioning for new temperature",
        (client) => client.stopAirConditioning(),
        { operations: ["stopAirConditioning"] },
      );
      if (!(await pause(RESTART_PAUSE_MS, this.ctx.controller.signal))) {
        this.ctx.log.info(
          "Homebridge is shutting down; the air conditioning was not restarted",
        );
        return;
      }
      // Sent directly: the restart was accepted with fresh data, and the stop already went out. If
      // the data turned stale during the pause, a blocked start would leave the air conditioning
      // off and drop the new temperature.
      const { label, send, options } = this.startCommand();
      await this.ctx.controller.runCommand(label, send, options);
    } catch {
      // The vehicle keeps its own target; HomeKit shows that one again.
      this.pendingCelsius = undefined;
      this.rerender();
    }
  }
}

/** Switch for the auxiliary heating. Needs the S-PIN, which is sent with every start. */
export class AuxiliaryHeatingBinding extends ServiceBinding {
  readonly feature = "auxiliaryHeating";
  protected readonly serviceType: ServiceType = this.ctx.hap.Service.Switch;
  protected readonly subtype = "auxiliary-heating";
  protected readonly displayName = "Auxiliary Heating";

  protected override configure(service: Service): void {
    service
      .getCharacteristic(this.ctx.hap.Characteristic.On)
      .onSet(async (value: CharacteristicValue) => {
        const { spin, auxiliaryHeatingDurationMinutes } = this.ctx.settings;
        if (value === true && spin) {
          await this.command(
            "Start auxiliary heating",
            (client) =>
              client.startAuxiliaryHeating({
                spin,
                ...(auxiliaryHeatingDurationMinutes === undefined
                  ? {}
                  : {
                      durationInSeconds: auxiliaryHeatingDurationMinutes * 60,
                    }),
              }),
            {
              operations: ["startAuxiliaryHeating"],
              optimistic: {
                part: "auxiliaryHeating",
                apply: (vehicle) => {
                  vehicle.auxiliaryHeating = {
                    ...vehicle.auxiliaryHeating,
                    state: "HEATING_AUXILIARY",
                  };
                },
              },
            },
          );
        } else if (value !== true) {
          await this.command(
            "Stop auxiliary heating",
            (client) => client.stopAuxiliaryHeating(),
            {
              operations: ["stopAuxiliaryHeating"],
              optimistic: {
                part: "auxiliaryHeating",
                apply: (vehicle) => {
                  vehicle.auxiliaryHeating = {
                    ...vehicle.auxiliaryHeating,
                    state: "OFF",
                  };
                },
              },
            },
          );
        }
      });
  }

  protected render(_service: Service, vehicle: Vehicle): void {
    this.set(this.ctx.hap.Characteristic.On, isAuxiliaryHeatingOn(vehicle));
  }
}

/**
 * Switch for the active ventilation. It always shows the reported state, like the MyŠkoda app.
 * Observed with a live vehicle: a ventilation started through the Public API runs, but the API
 * (and the app) keep reporting OFF for its whole run, while one started in the app is reported
 * as VENTILATION. After a command the switch therefore returns to the reported state, and the
 * ventilation can be started again.
 */
export class ActiveVentilationBinding extends ServiceBinding {
  readonly feature = "activeVentilation";
  protected readonly serviceType: ServiceType = this.ctx.hap.Service.Switch;
  protected readonly subtype = "active-ventilation";
  protected readonly displayName = "Ventilation";

  protected override configure(service: Service): void {
    service
      .getCharacteristic(this.ctx.hap.Characteristic.On)
      .onSet(async (value: CharacteristicValue) => {
        const on = value === true;
        await this.command(
          on ? "Start active ventilation" : "Stop active ventilation",
          (client) =>
            on
              ? client.startActiveVentilation()
              : client.stopActiveVentilation(),
          {
            operations: [
              on ? "startActiveVentilation" : "stopActiveVentilation",
            ],
          },
        );
        setTimeout(() => {
          this.rerender();
        }, 500).unref();
      });
  }

  protected render(_service: Service, vehicle: Vehicle): void {
    this.set(this.ctx.hap.Characteristic.On, isActiveVentilationOn(vehicle));
  }
}
