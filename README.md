# Itho Daalderop WPU for Homey

[![CI](https://github.com/gheylen/homey-itho-monitoring/actions/workflows/ci.yml/badge.svg)](https://github.com/gheylen/homey-itho-monitoring/actions/workflows/ci.yml)

An unofficial, read-only [Homey Pro](https://homey.app) app for Itho Daalderop heat pumps (WPU). It reads your heat pump through Itho's resident monitoring portal and shows its temperatures, mode, compressor state, water pressure, backup heater, energy use per mode, an efficiency estimate and its faults in Homey, with Flow cards and dashboard widgets.

The app never changes anything on the heat pump. It is not made, endorsed or supported by Itho Daalderop. See the [Disclaimer](#disclaimer).

A short Dutch summary is at the end: [Nederlands](#nederlands).

## Features

- Room, outdoor, tank top and tank bottom temperatures, the ground loop in and out, the room setpoint, and hot water use per day.
- The current mode (heating, hot water, cooling or standby) and whether the compressor runs.
- The heating water pressure, with an alert when it drops below a limit you choose.
- Whether the electric backup heater runs, its running hours, and an alert each time it starts.
- Energy use in kWh, in total and split into heating, hot water, cooling and standby, ready for Homey Energy.
- An efficiency estimate over the last 12 months, and per period in the energy widget.
- A fault alarm and the last fault from Itho's fault log, with a Flow trigger for every new fault.
- A "the hot water is too cold" alert inside a time window you choose, at most once a day.
- Three dashboard widgets: status, energy by mode (with history back to installation), and hot water.
- Log in with your Itho e-mail address and password. The app keeps the login alive by itself. When it stops working, for example after a password change, a timeline notification and a Flow trigger tell you, and Repair fixes it.
- When Itho changes its portal, the app says which part stopped working, keeps the rest running, and tells you through a Flow trigger once the problem has lasted an hour (see [When Itho changes something](#when-itho-changes-something)).
- English, Dutch, German, French and Spanish.

## Requirements

- A Homey Pro running Homey 13.6.0 or newer; older versions are untested. The app runs locally on the Homey.
- An Itho Daalderop heat pump (WPU) that shows up in Itho's resident monitoring portal, [monitoring.climateforlife.nl](https://monitoring.climateforlife.nl), with your own login.
- The e-mail address and password you use for that portal. Two-step verification at every login is not supported (see [Limitations](#limitations)).

## Installation

Install [Itho Daalderop WPU](https://homey.app/a/com.glennheylen.ithomonitoring) from the Homey App Store. Until Athom has approved the first version that page is not found, and the [test version](https://homey.app/en-us/app/com.glennheylen.ithomonitoring/test/) installs the version in review.

To install from source, use the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started):

```sh
npm install --global homey
# in a clone of this repository
npm ci
homey login
homey app install
```

The app has no runtime dependencies. `npm ci` installs only the linting tools.

## Pairing

1. In Homey, add a new device and choose **Itho Daalderop WPU → Heat pump (WPU)**.
2. Log in with the e-mail address and password you use at [monitoring.climateforlife.nl](https://monitoring.climateforlife.nl).
3. Pick your heat pump. It is listed and added as "Itho", its type and its model name from Itho's portal up to " - " (after it the portal puts a model code), for example **Itho WPU 5G**. Itho and the type are not named twice, two heat pumps with the same name are numbered, and a heat pump without a model name is **Itho heat pump** (**Itho warmtepomp** in Dutch); rename it as you like. The settings show the full model name. The login is stored once a heat pump is added; a pairing you leave halfway stores nothing.

Pairing stays quick: the energy history is fetched afterwards, in the background (see [Widgets](#widgets)).

The heat pump's settings open with a read-only **Heat pump** group: its model, type and serial number from Itho's portal, the first day of Itho's history, Itho's time of the newest values and how many days of energy history the app keeps, with whether the older years are all fetched. Pairing fills it from the device query it makes anyway; after that the app writes only what changed, the time of the newest values at most once an hour, and asks Itho for the model, type and serial number again at most once a day, after a good poll. The serial number stays in these settings (see [Privacy and security](#privacy-and-security)).

The app logs in the way the portal does in your browser, on Itho's own login page, and keeps the login on your Homey:

- It renews the session 10 minutes before it expires, at the next request (the values are read every 5 minutes). A session whose expiry is unknown is renewed after 30 minutes.
- When a renewal is refused, or Itho refuses a renewed session, it logs in again with the stored e-mail address and password.
- Automatic logins run at most once every 15 minutes. After a failed one the wait doubles, up to 4 hours. A login whose session Itho refuses right away counts as failed, even though the password was accepted; only a request Itho accepts ends the waiting. While Itho refuses fresh sessions, that is also a data problem (area `login`).

When the login stops working for good, the app stops trying, so it cannot lock your account. This happens after a password change, or when Itho asks for a login step the app cannot do. Then:

- the heat pump becomes unavailable with the message "Log in again: open the heat pump, Settings, Repair";
- one notification appears in Homey's timeline;
- the **The login expired** Flow card fires once.

To fix it, open the heat pump, open its settings, choose **Repair** and log in again.

The app holds one Itho account for all its heat pumps. A login during repair, or a pairing that adds a heat pump, replaces it for every heat pump, so it must be the account they belong to. Deleting the last heat pump deletes the stored e-mail address, password and session.

## Capabilities

| Capability | Id | Source in Itho's data | Notes |
| --- | --- | --- | --- |
| Room temperature | `measure_temperature.room` | `OT_Room` | A sub-capability on purpose: Homey takes a device's main temperature as the temperature of its zone, and the heat pump rarely stands in the room its thermostat measures. |
| Room setpoint | `itho_setpoint` | `OT_Setp` | Read-only, so it is not `target_temperature`. |
| Outdoor temperature | `measure_temperature.outdoor` | `T_out` | |
| Tank top | `measure_temperature.tank_top` | `T_BoilTop` | |
| Tank bottom | `measure_temperature.tank_bottom` | `T_BoilDwn` | |
| Ground loop in | `measure_temperature.source_in` | `T_Source_S` | The portal's *GroundSourceTempHeatPumpIn*. −10 to 40 °C; an exact 0 means no sensor until the sensor has shown another value, and whenever both ground loop sensors read it. |
| Ground loop out | `measure_temperature.source_out` | `T_Source_R` | The portal's *GroundSourceTempHeatPumpOut*. −10 to 40 °C; an exact 0 means no sensor until the sensor has shown another value, and whenever both ground loop sensors read it. |
| Water pressure | `itho_water_pressure` | `P_Sens` | The heating water pressure in bar (the portal's *WaterPressure*), 0 to 4 bar. An exact 0 means no sensor until the sensor has shown another value; after that, 0 bar is shown and the low-pressure alert fires. Custom, because Homey's `measure_pressure` is atmospheric pressure in mbar. |
| Mode | `itho_mode` | `DhwMode`, `ChMode`, `FcMode` | Hot water wins over heating, and heating over cooling; otherwise standby: no demand, which Itho calls `TimeModeOff`. A flag that is missing now, after it was reported before, leaves the mode as it was. |
| Compressor | `itho_compressor` | `ComprCH`, `ComprDHW` | Shown on the heat pump's tile while it runs. |
| Backup heater | `itho_backup_heater` | `ElemCH`, `ElemDHW` | On while the electric backup heater runs for heating or hot water (the portal's *EHeaterCV*, *EHeaterTapWater*). Not shown on the tile. |
| Hot water use | `itho_hot_water_litres` | `Domestic_Hot_Water_Consumed` | Litres per day, as Itho reports it. |
| Energy total | `meter_power` | sum of the four below | kWh. Used by Homey Energy when the heat pump is included there (see [Energy](#energy)). |
| Energy heating | `meter_power.heating` | `kWhCH` | Cumulative kWh. |
| Energy hot water | `meter_power.hot_water` | `kWhDHW` | Cumulative kWh. |
| Energy cooling | `meter_power.cooling` | `kWhCooling` | Cumulative kWh. |
| Energy standby | `meter_power.standby` | `kWhStandby` | Cumulative kWh. |
| Backup heater hours | `itho_backup_heater_hours` | `Electrical_Element_Hours`, `DHW_Electrical_Element_Hours` | The sum of both running-hour counters. Itho's hour counters restarted from 0 once; the sum follows such a reset once the counters climb again. |
| Efficiency (12 months) | `itho_efficiency` | energy history | An estimate over the last 365 days of the history (see [Efficiency](#efficiency)). Empty while the history spans less than 30 days. |
| Heat pump fault | `alarm_generic` | fault log | On while the newest fault in Itho's log is from today or yesterday, in your Homey's time zone. |
| Last fault | `itho_last_fault` | fault log | The latest logged fault and its date, such as `36 - OpenTherm communicatie fout, 14 Jul 2026`, in your Homey's language; *No faults logged* when the log is empty. The log is checked when the heat pump is added, at every app start and then every hour. |

The app uses Homey's standard capabilities where one fits. Mode and setpoint are custom read-only capabilities on purpose. `thermostat_mode` and `target_temperature` are control capabilities: Homey would offer "set" actions for them, while this app never writes. Hot water is also not a thermostat mode.

Every value is checked before it is shown. It must be a finite number in a plausible range, and the mode and heater flags must be 0 or 1. Itho reports a sensor that is not fitted as 0, so the room, setpoint and tank readings ignore an exact 0, and the ground loop and water pressure ignore it until the sensor has shown another value. When both ground loop sensors read exactly 0 at once, that is never a reading. A missing or unusable value leaves the old one in place and is logged once. An energy counter that steps backwards is ignored, and reported as a data problem when it stays lower for an hour. A counter that resets, falling below half its old value, is accepted, but a counter that reads exactly 0 after a higher value counts as a missing reading. An empty answer from Itho counts as a failed read.

Heat pump models that do not report a value leave its capability empty.

## Flow cards

Homey adds its standard cards for the main capabilities: *the energy changed*, and *the alarm turned on / off* with a matching condition. Every temperature is a sub-capability, and those get no standard cards, so the app adds one temperature trigger and one temperature condition with a choice of room, outdoor, tank top, tank bottom, ground loop in or ground loop out, next to these:

| Type | Card | Tokens and arguments |
| --- | --- | --- |
| Trigger | The mode changed | token `mode` (localized name) |
| Trigger | The compressor started or stopped | token `running` (yes/no) |
| Trigger | A fault was logged | tokens `code`, `description`, `date` |
| Trigger | The hot water is too cold | token `temperature` (tank top) |
| Trigger | The water pressure dropped below the limit | token `pressure` (bar) |
| Trigger | The backup heater started | token `circuit` (heating or hot water) |
| Trigger | A temperature changed | argument: which temperature; token `temperature` |
| Trigger | The tank top dropped below … °C | argument: temperature; token `temperature` |
| Trigger (app) | The login expired | |
| Trigger (app) | A data problem occurred | token `what` (area and problem in your Homey's language, such as `Live values: metric T_BoilTop is missing`) |
| Condition | The mode is / is not … | argument: mode |
| Condition | The compressor is / is not running | |
| Condition | A temperature is / is not below or above … °C | arguments: which temperature, below or above, temperature |
| Action | Read the values now | |

A condition gives an error, never yes or no, while the heat pump has no value for it yet.

How the triggers that are not plain changes decide:

- **The tank top dropped below** fires once when the tank top crosses the limit. The generic temperature trigger with a *below* condition would fire on every new value while it stays below, so the crossing trigger stays.
- **A fault was logged** fires once per fault episode. Itho logs a fault once for each day it occurs. A code fires again only after 14 days without it. The fault history that exists at pairing never fires.
- **The hot water is too cold** fires when the tank top is below the threshold (default 40 °C) within the time window (default 17:00 to 22:00, in your Homey's time zone), at most once per day. These three values are settings of the heat pump.
  - A window may run past midnight.
  - Setting start equal to end switches the alert off.
- **The water pressure dropped below the limit** fires once when the pressure falls below the limit, a setting of the heat pump (default 1.0 bar, 0.5 to 2.0 bar). It fires again only after the pressure has risen above the limit plus 0.2 bar, or after you change the limit to one the pressure is not below, so a pressure that hovers around the limit does not repeat it. A restart of the app remembers where it stands.
- **The backup heater started** fires when the heater's starts counter for heating or hot water rises, so a run shorter than the 5-minute poll is caught too. A counter that goes down was reset and never counts as a run; a reading of exactly 0 is a missing reading. Only a heat pump that does not report the counters falls back to the heater's flag turning on.

The first reading after pairing or an update never fires a change: those triggers need a known previous value. The alerts are different: **The water pressure dropped below the limit** fires on the first low reading, and **The hot water is too cold** on the first reading in its window below the limit. Every state they keep is stored with the heat pump, so a restart neither repeats nor loses one. A store write that fails is logged and the trigger fires anyway.

## Status page

The app's settings page is a read-only status page:

- the account, with the e-mail address masked (`r***@m***.be`), the login state, when the session expires and when the app renews it or, after a failed login, tries again;
- **Itho data**: each current problem with Itho's data (see [When Itho changes something](#when-itho-changes-something)), with when it began, or *no problem noticed*;
- per heat pump, the age of the last data, the energy history (days stored, and whether the backfill is complete) and the 12-month efficiency;
- the last 50 events since the app started: logins, renewals, back-offs, history steps, fault checks and errors, in your Homey's time.

**Copy diagnostics** copies the same content as plain text for a bug report, plus, per heat pump, which report type served the counters and Itho's own timestamp for each value. It holds no password, token or api key; heat pumps are numbered, not named. The events are redacted, kept to about 20 KB, and held in memory only.

## Widgets

Three dashboard widgets show what the app already holds. They never cause an extra request to Itho, and refresh every minute. Each shows the age of its data and greys out when the data is more than 30 minutes old, also right after a restart. Before the first values arrive a widget shows a placeholder, and when there is nothing to show it says why: no heat pump chosen, no history yet, or the login needs repairing.

- **Heat pump**: the mode in its colour, compressor state, a tank with top and bottom temperatures, room against setpoint, outdoor temperature, and the age of the data.
- **Energy by mode**: stacked bars of electrical kWh for heating, hot water, cooling and standby, with each mode's share. A widget setting picks the period:
  - this month by day;
  - the last 12 months by month (the default);
  - all years by year.

  A small dot marks a period that contains a gap in the history; its energy is counted in the period where the gap ends. Tap a bar for details. Below the shares, the period's efficiency estimate (see [Efficiency](#efficiency)), and in a period with cooling the heat that passive cooling put into the ground. The efficiency is left out for a period shorter than 30 days, such as the current month before its 30th day.
- **Hot water**: the tank top and bottom on a scale with your low threshold drawn as a line, today's hot water kWh so far, litres per day, and when hot water mode last ran.

With one heat pump the widgets pick it on their own. With more, choose one in the widget's settings.

The energy history is built in the background after pairing:

- The app reads the daily counters from installation onwards, one year per request, two minutes apart, one request at a time for all heat pumps. After a restart it continues where it stopped. A year whose request fails three times while Itho otherwise answers is skipped, and the log says which; an outage never skips a year, and an unexpectedly empty year is asked again. Besides the four kWh counters it keeps two ground-loop counters (categories 439 and 440), for the efficiency.
- It refreshes the last three days once a day, also while the backfill still runs.
- When no history step has worked for 24 hours, that is a data problem (area `history`).
- The history is kept on your Homey with the heat pump.
- A day's energy is the counter at the end of that day minus the counter at the end of the day before. Today's bar is the live counters minus the end of yesterday. Itho's days begin at 00:00 UTC. Until the app reads the history after that, at most an hour later when Itho answers, yesterday's energy shows in today's bar.

## Energy

The heat pump is **excluded from Homey Energy by default**. Many homes already measure the heat pump with a separate meter (a kWh meter on its circuit, a smart plug or a sub-meter). Including the app's counters as well would count the same energy twice.

- **You meter the heat pump elsewhere**: leave the exclusion on. The app's counters remain available for Insights, Flows and the widgets.
- **You have no other meter for it**: turn off **Exclude from Energy** in the heat pump's settings. Homey Energy then uses `meter_power`, the total of the four counters.

Itho reports whole kWh, and its values are typically 5 to 10 minutes old. Homey Energy therefore sees the heat pump in steps rather than as a smooth line.

## Efficiency

The efficiency is an **estimate** of the seasonal COP, from Itho's own counters:

> efficiency = (heat from the ground + electricity for heating and hot water) ÷ electricity for heating and hot water

- *Heat from the ground* is category 439 of Itho's history (*MwhSourceSupply*). It rises with heating and hot water, so it is taken as the heat the heat pump draws from the ground loop.
- The heat delivered is taken as that ground heat plus the electricity. Standby and cooling electricity are left out, and so is category 440 (*MwhSourceReturn*), which rose only in cooling months: the heat passive cooling put into the ground. The energy widget shows that one separately.
- 439 counts in steps of 0.01 MWh (10 kWh). The app therefore shows an efficiency only over at least 30 days. It shows nothing rather than a wrong number for a shorter period or with a counter missing. Across a counter reset the 12-month figure on the heat pump keeps its last value until the reset is more than 12 months back; the energy widget shows no figure for a period with a reset.
- An illustrative example: a year with 3.86 MWh from the ground and 1,200 kWh of electricity gives (3,860 + 1,200) ÷ 1,200 ≈ 4.2.

## When Itho changes something

Itho's portal API and login page are undocumented, so Itho can change them at any time. Every name the app relies on is in one file, `lib/contract.js`: the paths, the metric names and their ranges, the report categories, the login page's markers and the fault log's format. The app checks Itho's answers against it at every poll, history refresh, fault check and login. What does not match becomes a *data problem*: an area and what is wrong, such as `live: metric T_BoilTop is missing` in the diagnostics. The Flow token and the status page show it in your Homey's language.

| Area | When it is checked | What counts as a problem | What keeps working |
| --- | --- | --- | --- |
| `login` | each login and session renewal | the sign-in page lacks its markers or fields; the portal returns no token; a 404 on a login path | a running session keeps reading until it expires |
| `config` | at start and once a day | config.php is not JSON, lacks a field, or answers 404 | the last good copy on your Homey |
| `login` | each request | Itho refuses the session from a fresh login | logins wait up to 4 hours (see [Pairing](#pairing)) |
| `live` | every 5-minute poll, also when it fails | a metric that gave a usable value since the app started, or before a restart, has given none for an hour; no new values from Itho for over an hour, whether Itho answers or not; an answer of unknown shape (the heat pump turns unavailable, as in an outage); a 404 | the other values; a value that stopped keeps its last reading |
| `history` | each daily refresh, the first year of the backfill, and each failed step | a report category the heat pump reported before is missing, or one has another unit; no history step worked for 24 hours; a 404 | the other counters; the efficiency is hidden when one of its counters is unusable, rather than wrong |
| `faults` | the hourly fault-log check, and every poll | a description that does not start with `<code> - `; an entry without dates; the fault log not checked for 6 hours; a 404 | the last good fault alarm and last fault |

What happens:

- the app logs a problem once when it begins and once when it is over;
- the status page and **Copy diagnostics** list the current problems, with when each began;
- a changed format of the history or the fault log, and a live value that stopped arriving for an hour, show a warning on the heat pump that names what stopped updating, such as *Itho changed something; not updating: tank temperatures.* A value that still arrives but is unusable for an hour, as from a broken sensor, is named neutrally: *No usable value from Itho for: outdoor temperature.* The heat pump stays available. The warning shares its slot with the warning for stale data, so neither hides the other;
- the app trigger **A data problem occurred** fires once for each problem that has lasted an hour, with the token `what`.

The problems are kept in memory. After a restart the app finds them again at the next check. A live value that already stopped before the restart counts as usable at the start, so it is a problem an hour later. A successful login or renewal ends the login problems, except a refused fresh session, which ends when Itho accepts a request. Removing a heat pump forgets its problems.

Not a data problem:

- network errors, timeouts and server errors, which are outages and have their own messages, until no new values have come for over an hour;
- an empty answer during Itho's maintenance, which counts as a failed read;
- a wrong password, a locked account and two-step verification;
- a sensor that is not fitted (always an exact 0) and a value your model never reported. A sensor that gave real values before and then stays at 0 is one.

**The login expired** stays a separate trigger: it asks you to act (Repair), and most expiries are not a change at Itho.

How to follow a change in the code, with the read-only probe script, is in [docs/when-itho-changes.md](docs/when-itho-changes.md).

## Privacy and security

- **Read-only.** The app only reads values, the fault log and the energy history. It contains no code path that changes a setting or controls the heat pump. A test checks the source for the portal's write and live-monitoring endpoints.
- **What is stored, and where.** Your Itho e-mail address and password are stored once, in the app's settings on your Homey, not per heat pump, and only once a heat pump is added with them. The password is used only to log in to Itho's own login page, the way the portal does in your browser. The session (state, refresh token, app id and expiry) is stored beside them. The energy history and fault bookkeeping are stored with the heat pump.
- **No retries that lock your account.** A refused password, or an extra login step, stops automatic logins until you repair. Other failures retry at most once every 15 minutes, then less often, down to once every 4 hours.
- **The serial number stays in the heat pump's settings.** It is shown there for a service call, and never goes to a log, the diagnostics, an error or the pairing list. A test checks the logs and the diagnostics of a run against a fake server.
- **No secrets in the code.** The portal's own client configuration (endpoints and keys) is fetched from the portal at start and once a day. The last good copy is kept on your Homey. Nothing of it is in this repository.
- **No secrets in logs.** Log lines pass a redaction step for:
  - your e-mail address and password;
  - the session state and refresh token;
  - the API key;
  - authorization headers and tokens.

  A test runs the client against a fake server and checks the captured logs.
- **The password goes only to Itho's login.** The app posts it only to Itho's own login page (climateforlifeportal.b2clogin.com) or to Itho's own climateforlife.nl domain. Any other address, another b2clogin.com tenant included, stops the login.
- **No third parties.** The app talks only to Itho's portal and Itho's login page (Azure AD B2C, which Microsoft runs for Itho), over HTTPS. There is no telemetry or analytics.

## Limitations

- The portal API is undocumented and may change without notice. When it does, the affected part stops working until the app is updated; the app notices most changes and says which part (see [When Itho changes something](#when-itho-changes-something)).
- Values are as fresh as the portal's. Itho updates them every 1 to 2 minutes, and they are usually 5 to 10 minutes old. The app reads them every 5 minutes, in one request for all heat pumps.
- Two-step verification is not supported. If Itho asks for it at every login, the app cannot log in with that account.
- The portal has no public login API. The app follows the browser's login on Itho's login page; if Itho changes that page, logging in may stop working until the app is updated.
- The fault alarm comes from Itho's daily fault log, so it turns on only once Itho logs the fault, and off once the newest fault is two days old.
- The efficiency is an estimate from Itho's counters, not a measurement of delivered heat (see [Efficiency](#efficiency)).
- Energy history has daily resolution. The days follow Itho's calendar (UTC), so a day's bar can be an hour or two off your local midnight.
- One Itho account per Homey: a login during repair, or a pairing that adds a heat pump, replaces it for all heat pumps.
- Only heat pumps (WPU) are supported, not ventilation units or other Itho products in the same portal. It is tested with a WPU 5G. Other WPU generations pair too, but whether their portal reports the same values is not measured; a value your model never reports stays empty, without a data problem.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| "Log in again: open the heat pump, Settings, Repair" | The login stopped working (see [Pairing](#pairing)). Repair the heat pump and log in again. |
| "Itho did not accept this e-mail address and password" | Check them by logging in at monitoring.climateforlife.nl, reset the password there if needed, and try again. |
| "Itho has locked this account for a while" | Too many wrong attempts. Wait before you try again (Itho decides how long), or reset the password at monitoring.climateforlife.nl. The app never retries a refused password by itself. |
| "This account asks for two-step verification" | The app cannot do two-step verification. If Itho asks for it only once, finish it at monitoring.climateforlife.nl and try again. |
| "Itho's login answered in an unexpected way" | Log in once at monitoring.climateforlife.nl and finish any pending step, such as a password change or new terms. Then try again. |
| "Logging in to Itho does not work right now" | Itho's login did not answer, or answered with an error. Try again in a few minutes. An added heat pump retries by itself. |
| "No Itho heat pump was found on this account" | Log in with the account that shows your heat pump in the portal. Only heat pumps (WPU) are supported. |
| "This account does not see every heat pump already added" | Was a heat pump replaced or removed? Delete the old one in Homey first. Otherwise log in with the account the added heat pumps belong to: the app holds one Itho account. |
| "Every heat pump on this account is already added" | Nothing to add. To log in again, use Repair on the heat pump. |
| "Itho refused the request, also after a fresh login" | Itho refuses the app's requests for a reason other than the password. The app keeps retrying, slowing down to once every 30 minutes, logs in again less often each time, down to once every 4 hours, and recovers by itself. |
| Warning "No usable value from Itho for: …" | Itho sends a value for it, but not a usable one, for an hour now: often a sensor that broke or came loose. The value keeps its last reading. Check the sensor, or ask your installer. |
| Warning "Itho changed something; not updating: …" | Itho changed part of its portal. The values named keep their last reading; the rest keeps working. Check the status page for the details, and update the app when a new version follows the change. The warning clears by itself once the check passes. |
| The trigger "A data problem occurred" fired | As above. The `what` token says which part and what is wrong. Please report it with **Copy diagnostics** from the status page. |
| Warning "Itho has sent no new values for over an hour" | Itho's portal has no fresh data from the heat pump: check the heat pump's internet connection. The warning clears when new values arrive. |
| The heat pump is unavailable with a network or portal error | The app keeps retrying, slowing down to once every 30 minutes, and recovers by itself when the portal answers again. When Itho's login itself was broken, that can take up to 4 hours; Repair logs in at once. |
| A capability stays empty | Your model does not report that value, or it reports an implausible one. The app logs the metric's name once when this starts. |
| A widget is greyed out | Its data is more than 30 minutes old: Itho sent no new values, or the app cannot reach it. The heat pump's status says which. |
| The energy widget says it is building the history | The first fill reads one year per request, two minutes apart. Give it a few minutes per year since installation. |
| Times look off by an hour | Check the time zone in Homey's settings: windows, "today" and the fault alarm follow it. |

When you report a problem, please include the app version and the relevant lines of the app log. The log contains no secrets, but read it before sharing it.

## Development

```sh
npm ci           # linting tools only; the app has no runtime dependencies
npm test         # unit tests (node:test), offline, with synthetic data
npm run lint     # ESLint with Athom's config
npm run validate # homey app validate --level publish
npm run check    # all three
npm run hooks    # once per clone: a pre-commit hook runs the check, and gitleaks when installed
npm run probe -- <dir>  # on a PC: read Itho once, read-only, and diff it against lib/contract.js
homey app run    # run on your Homey (needs `homey login`)
```

GitHub Actions run the same checks on every pull request and push to `main`, and a GitHub release uploads that version to the Homey App Store as a draft; [CONTRIBUTING.md](CONTRIBUTING.md) describes the release steps.

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md).

The logic lives in `lib/`, which never imports the Homey SDK and is unit-tested. `app.js`, `drivers/wpu/driver.js` and `drivers/wpu/device.js` are thin wiring. Every Itho-specific name is in `lib/contract.js`; [docs/when-itho-changes.md](docs/when-itho-changes.md) describes how to follow a change at Itho.

## Support

- A question or a problem: open an [issue](https://github.com/gheylen/homey-itho-monitoring/issues). For a bug, add the app version and the text of **Copy diagnostics** from the status page; it holds no password, session or serial number.
- A security problem: see [SECURITY.md](SECURITY.md), not an issue.
- Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

This is an independent, unofficial project. It is not affiliated with, endorsed by or supported by Itho Daalderop. "Itho" and "Itho Daalderop" are names of their respective owner and are used here only to describe compatibility.

The app is read-only, and it uses the same portal API that the resident portal uses in your browser. Use it at your own risk; see the licence.

## License

Copyright © 2026 gheylen. Free software under the [GNU General Public License](LICENSE), version 3 or later: you may use, change and share it, and whoever distributes a version of it, for free or for money, must keep this notice and share its source under the same licence.

Versions up to 1.0.3 were released under the MIT licence.

The licence does not cover the product images in `assets/images/` and `drivers/wpu/assets/images/`: they are Itho Daalderop's own product and installation photos, used only to show which device the app supports.

## Nederlands

Een onofficiële Homey-app die je Itho Daalderop-warmtepomp (WPU) **alleen uitleest** via het bewonersportaal [monitoring.climateforlife.nl](https://monitoring.climateforlife.nl). De app verandert nooit iets aan de warmtepomp en is niet van, of gesteund door, Itho Daalderop.

- **Koppelen**: log in met het e-mailadres en wachtwoord van [monitoring.climateforlife.nl](https://monitoring.climateforlife.nl) en kies je warmtepomp. Hij krijgt als naam "Itho", het type en het model, bijvoorbeeld Itho WPU 5G. De app houdt de login zelf actief. Bovenaan zijn instellingen staan model, type en serienummer, de eerste dag in de geschiedenis van Itho, het tijdstip van de nieuwste waarden en de energiegeschiedenis.
- **Login verlopen**: de warmtepomp wordt onbeschikbaar en je krijgt één melding in de tijdlijn. Open de warmtepomp, Instellingen, Repareren, en log opnieuw in. Na een geweigerd wachtwoord probeert de app het niet zelf opnieuw, zodat je account niet geblokkeerd raakt.
- **Niet ondersteund**: verificatie in twee stappen bij elke login.
- **Wijzigingen bij Itho**: verandert Itho een deel van het portaal, dan toont de warmtepomp welke waarden niet meer bijgewerkt worden, en houden die hun laatste waarde. De rest blijft werken. De Flow-kaart *Er is een gegevensprobleem opgetreden* laat het je weten zodra een probleem een uur duurt.
- **Gegevens**:
  - temperaturen (kamer, buiten, boiler boven en onder, bron in en uit);
  - setpoint, modus en compressor;
  - waterdruk van de verwarming, met een melding onder een grens die je kiest;
  - de elektrische bijverwarming: of ze draait, haar draaiuren en een melding bij elke start;
  - warmwaterverbruik;
  - kWh per modus, en een schatting van het rendement over 12 maanden;
  - storingen: een alarm en de laatste storing uit het storingslogboek van Itho.

  Daarnaast zijn er Flow-kaarten en drie dashboardwidgets.
- **Energie**: de warmtepomp staat standaard uit in Homey Energie, omdat veel huizen hem al apart meten. Heb je geen andere meter, schakel dan in de instellingen van de warmtepomp de uitsluiting van Energie uit.
- **Hulp**: open een [issue](https://github.com/gheylen/homey-itho-monitoring/issues) op GitHub, met de versie van de app en de tekst van *Diagnose kopiëren* op de statuspagina.
- **Privacy**:
  - E-mailadres, wachtwoord en sessie blijven op je Homey, één keer voor de app, en worden gewist met de laatste warmtepomp.
  - Het wachtwoord dient alleen om in te loggen op de eigen inlogpagina van Itho.
  - Het serienummer staat alleen in de instellingen van de warmtepomp, voor een serviceaanvraag: nooit in een log of in de diagnose.
  - Logs bevatten geen geheimen.
