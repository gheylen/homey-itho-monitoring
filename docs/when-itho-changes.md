# When Itho changes something

The portal API and its login are undocumented, so Itho can change them without notice. This is the loop for following such a change. Users see the change as described in the README ([When Itho changes something](../README.md#when-itho-changes-something)); this page is for whoever updates the app.

## 1. Notice it

Every name the app depends on is in one file, `lib/contract.js`:

- the endpoint paths and the config.php keys;
- the latestmetrics names, each with its expected type and range;
- the report categories with their unit and log types;
- the B2C sign-in page's markers and form fields, and the SSO paths;
- the fault log's description pattern (`<code> - <text>`).

The app checks Itho's answers against it at every poll, history refresh, fault check, login and session renewal. What does not match becomes a data problem (`lib/problems.js`), `area: what`, such as `live: metric T_BoilTop is missing`; a live value counts once it has given no usable value for an hour since its last usable value (a value the heat pump still shows at a restart counts as usable then). Some problems need no answer from Itho to be noticed: no new values for over an hour, the fault log not checked for 6 hours, no history step for 24 hours, and Itho refusing the session from a fresh login. A problem with a known meaning has a key in `lib/problems.js` and a text in every locale (`problems.<key>`), for the Flow token and the status page; any other is shown as an unexpected answer with its English detail. The status page and **Copy diagnostics** list the current problems, and the trigger **A data problem occurred** starts once for each problem that has lasted an hour. A user's diagnostics are usually the first report.

`test/contract.test.js` keeps the names in that one file: it fails when a metric name, a report category id, or an Itho host or path from the contract appears in the code of another file in `lib/` (comments may name them).

## 2. Look at what Itho serves now

On a PC with Node 22 or later, in a clone of this repository:

```sh
npm run probe -- ~/itho-snapshot
```

The probe asks for the Itho e-mail address and password on the terminal without echo, and keeps them only in memory. It uses the app's own `lib/` to:

1. read config.php;
2. log in, exactly as the app does;
3. list the account's heat pumps;
4. read latestmetrics, one day's report (Max and Avg) and the fault log for the first heat pump.

Every request passes a guard (`guardTransport` in `scripts/probe.js`), which refuses any request outside that read-only list before it is sent. `test/probe.test.js` covers the guard.

It writes to the directory:

| File | Content |
| --- | --- |
| `config.json` | config.php, with the api key and client id redacted |
| `sign-in.json` | the sign-in page's markers: the names in `SETTINGS`, the api, tenant and policy, the form fields |
| `latestmetrics.json`, `report-day-logtype-3.json`, `report-day-logtype-2.json`, `errornotifications.json` | the answers, anonymised |
| `probe.json` | each step's result, the data problems found, and the status of each request (host and path only) |
| `diff.txt` | the differences against `lib/contract.js` and `test/fixtures/`, also printed |

The snapshot is anonymised before it is written:

- device ids are replaced by placeholders (`00000000-0000-4000-8000-000000000001`, …);
- e-mail addresses by a placeholder address;
- tokens, keys and the session by `[redacted]`;
- names, addresses and serial numbers by `[removed]`.

When anything secret is still in it, the probe stops and writes nothing. Read the files before you share or commit them anyway.

`diff.txt` marks each line:

- `-` something the contract or the fixtures have that Itho no longer serves;
- `+` something new at Itho;
- `~` something that changed, or a step that failed.

## 3. Follow the change

1. Update `lib/contract.js`: a renamed metric, a new range, a moved path, a new login marker. Most changes end here.
2. Replace the matching file in `test/fixtures/` with the anonymised snapshot, and check it for personal data once more.
3. If the shape itself changed (not just a name), change the parser in `lib/` and add a test with the new fixture.
4. Run `npm run check`. It must pass: lint, every test, and `homey app validate --level publish`.
5. Bump the version and add a line to `.homeychangelog.json` in every language of the app, then publish.

When the update reaches the users' Homeys, the check passes again and the problem is over (the app logs it).

## What is not a data problem

These keep their own messages and never become a problem by themselves:

- a network error, a timeout or a 5xx, which are outages (once no new values have come for over an hour, that is a problem);
- an empty metrics list, as during Itho's maintenance, which counts as a failed poll;
- a refused password, a locked account and two-step verification, which concern the account;
- an exact 0 for a sensor that is not fitted;
- a metric that the heat pump's model never reported;
- the report's Max type falling back to Avg;
- an answer without any data points.
