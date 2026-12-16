# Roadmap

Planned releases, based on an audit of 0.3.0 against the planned feature set. Each item is meant
to fit into one pull request. Order within a release is the suggested order of work.

Upstream changes (API, skoda-public-api, Home Assistant) are tracked separately in
[MAINTAINING.md](MAINTAINING.md) and may reorder this list. One question is tracked there rather
than in a release:

- **Will the API add an availability state to the operations list?** The specification says
  fields such as the current availability of an operation may be added later. Today an operation
  can be listed but still be rejected, for example in workshop mode.

Each release lists the questions that have to be answered before or during its work.

## Open question from 0.5.0

0.5.0 is released (see the [changelog](../CHANGELOG.md)). What needs a vehicle is in
[Needs a charging vehicle](#needs-a-charging-vehicle). This question needs no vehicle:

- **Does the Home app really offer no automation trigger for _Outlet In Use_?** Answer: try to
  create the automation with any outlet in the Home app. If it does offer one, the "Plugged In"
  sensor is optional.

## 0.6.0: Matter

In beta (see the [changelog](../CHANGELOG.md)). 0.6.0-beta.1 is the spike: the setting, the
contact sensors and charging, each as a Matter device of its own, unreachable while the data is
stale. Matter has no grouping like an accessory with several services; a composed device with
parts cannot gain or lose a part without being registered again, so separate devices fit
functions that come and go.

Homebridge 2 registers Matter accessories through a separate API (`api.matter`) with explicit
device types; HomeKit services are not converted automatically. Matter is opt-in: a new setting
`matter` (off by default), so Apple Home users who pair both bridges do not see the vehicle twice.
Register Matter accessories only when the setting is on and `api.isMatterEnabled()` is true, next
to the HomeKit accessory.

| Service                                            | Matter device type                    | Fit                                                                     |
| -------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| Contact sensors (body, lights, plug, heating)      | Contact Sensor                        | Clean                                                                   |
| Lock (read-only)                                   | Door Lock                             | Check whether a read-only lock is possible                              |
| "Home"                                             | Occupancy Sensor                      | Check: Homebridge 2.4 lists no such device type (see below)             |
| Charging                                           | On/Off Plug-in Unit (`OnOffOutlet`)   | Clean                                                                   |
| Air conditioning                                   | Thermostat (heating and cooling)      | Mostly: there is no cabin temperature, and the mode is always automatic |
| Ventilation                                        | Fan (on and off only)                 | Clean                                                                   |
| Auxiliary heating, charge limit presets            | On/Off Plug-in Unit (`OnOffOutlet`)   | Shows as an outlet; Matter's _On/Off Switch_ is a controller            |
| Battery, fuel level                                | _Power Source_ cluster on the vehicle | No standalone device type                                               |
| State of charge and fuel level as humidity sensors | Humidity Sensor                       | Works, but shows as humidity; probably keep HomeKit-only                |

- **Matter spike** (0.6.0-beta.1): contact sensors and charging.
- **Thermostat** for the air conditioning, with the restart on a temperature change.
- **Lock** (read-only) and the "Home" and "Plugged In" sensors.
- **Battery and fuel level** through the _Power Source_ cluster.
- **Ventilation as a fan, auxiliary heating and the charge limit presets as outlets.** Homebridge
  2.4 maps `OnOffSwitch` to the _On/Off Light Switch_, a controller, so the only plain switchable
  device type is the outlet.

Open questions:

- **Do controllers show the beta devices as expected?** Answer: pair the bridge with the Home app
  and Google Home; check the names, that a contact shows as closed, that the outlet starts and
  stops charging, and that the devices turn unreachable while the data is stale
  (`bridgedDeviceBasicInformation.reachable`, set through `updateAccessoryState`).
- **Do cached devices keep their pairing after a restart?** Homebridge keeps the endpoint of a
  cached device when it is registered again with the same device type. Answer: restart the bridge
  and check that rooms and automations stay.
- **How does the "Home" sensor appear?** Homebridge 2.4 lists no Occupancy Sensor device type.
  Answer: check whether a Motion Sensor (it uses the _Occupancy Sensing_ cluster) shows sensibly
  in the Home app and Google Home.

## 0.7.0: Command queue

Today a command that does not fit into the request budget is rejected right away ("No Response"
in the Home app), so it never runs unexpectedly later. A queue would send it as soon as a request
is free.

- Queue commands only for a limited time, for example 10 minutes, then drop them with a log
  message.
- Merge commands for the same function: start followed by stop cancels both, and only the latest
  charge limit or temperature is sent.
- Show the expected state while a command waits, and revert it when the command is dropped.
- Commands go before polls; polls keep the reserve rules of the request budget.
- Do not keep the queue across restarts.

Open questions:

- **Is it acceptable that the first request after a restart is always sent, even if the hour's
  quota is already used up?** After a restart the request budget starts empty; if the quota is
  used up, that request gets a `429`, and the server's rate limit headers correct the budget right
  after. Answer: decide whether the budget should be saved across restarts.

## 0.8.0: Charge modes

The API sets the charge mode with `setChargeMode`, and the vehicle reports `availableChargeModes`
and `preferredChargeMode` in the charging settings.

- **One switch per available charge mode**, like the charge limit presets: turning one on sets
  that mode and turns the others off. Only modes in `availableChargeModes` get a switch.
- Test with fixtures; checking it with a real vehicle goes under
  [Needs a charging vehicle](#needs-a-charging-vehicle).

Open questions:

- **Which modes are worth a switch, and what are they called?** For example "Charge Now" for
  `MANUAL` and "Timer Charging" for `TIMER`. Modes such as `ONLY_OWN_CURRENT` or
  `HOME_STORAGE_CHARGING` may never show up on a Škoda. Answer: skoda-public-api #44 and Home
  Assistant once they ship it.

## Needs a charging vehicle

These questions can only be answered with an electric or plug-in hybrid vehicle that charges. No
such vehicle is available for testing at the moment, so they are not tied to a release. Answer
them from the debug log ("Vehicle data updated (notices: …)" and "Reported: …") and adjust the
code in the next release after.

- **What does `plugLockState` report without a cable?** 0.4.0 assumes `UNLOCKED` and ignores the
  lock state while unplugged.
- **How often is a plugged-in cable unlocked while not charging?** With automatic unlocking after
  charging, "Plug Locked" could be open most of the time.
- **Do the charge limit switches work with a real vehicle?** Turn one on and check that the
  vehicle reports the new limit, that the other switches turn off, and that a limit set in the
  MyŠkoda app shows up.
- **Does `carCapturedTimestamp` move after a command, and how quickly?** The plugin keeps the
  expected state until the vehicle's `carCapturedTimestamp` for that part moves past the time of
  the command, for at most 15 minutes. The API documents the timestamp, but it is not confirmed
  with a real electric vehicle that it moves after a command. Compare the "Reported: …" debug
  lines with the info line of each accepted command.
- **Is 15 minutes the right time for the expected state?** Today a command the vehicle accepts but
  does not carry out, for example starting to charge without a cable, shows the wrong state for up
  to 15 minutes. Tune it with the answer above.
- **Measure the other estimated timings:** the two updates before a service is removed, the 10 s
  pause when the air conditioning restarts, and the 3 s delay of the temperature slider. They need
  a vehicle with remote air conditioning and services that come and go.

## Not planned

- **Odometer, range and parking position as HomeKit services.** HomeKit and Matter have no
  fitting device types. The parking position only feeds the "Home" sensor.
- **Window heating as a switch.** The API offers no window heating command, so it stays a
  read-only sensor.
- **Lock and unlock, honk and flash, wake up.** Not offered by the API.
- **Changing charging profiles.** A profile is a whole set of timers and locations, and HomeKit
  has nothing that fits it.
