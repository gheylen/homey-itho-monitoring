'use strict';

/**
 * Everything this app assumes about Itho's services, in one file. When Itho
 * changes its portal, the fix goes here (docs/when-itho-changes.md): run
 * `npm run probe`, compare, update this file and the fixtures in test/.
 *
 * test/contract.test.js fails when a metric name, report category or path
 * from this file appears as a literal elsewhere in lib/. Answers that do not
 * match it become Itho data problems (lib/problems.js).
 *
 * Each value is what Itho's portal and its web app use;
 * docs/when-itho-changes.md says how to follow a change.
 */

function deepFreeze(value) {
  if (value && typeof value === 'object' && !(value instanceof RegExp)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/**
 * config.php: the portal's runtime configuration (JSON served as text/html),
 * the one fixed address. Each field the app reads, by its path in the JSON;
 * `url` fields must be https URLs, the others non-empty text.
 */
const CONFIG = deepFreeze({
  url: 'https://monitoring.climateforlife.nl/config.php',
  /** Where the SSO returns after a login when config.php does not say (the portal's origin). */
  portalFallbackUrl: 'https://monitoring.climateforlife.nl/',
  fields: {
    monitoringBaseUrl: { path: ['monitoringBaseUrl'], url: true },
    monPortalBaseUrl: { path: ['monPortalBaseUrl'], url: true },
    authEndpoint: { path: ['authConfig', 'end_point'], url: true },
    graphqlAuthenticationUrl: { path: ['graphqlAuthenticationUrl'], url: true },
    graphqlEndpoint: { path: ['graphqlEndpoint'], url: true },
    clientId: { path: ['authConfig', 'client_id'] },
    apiKey: { path: ['authConfig', 'api_key'] },
  },
  /** Optional: the portal URL the SSO returns to. */
  portalUrl: { path: ['authConfig', 'redirect_uri'], url: true },
});

/**
 * Itho's SSO (a Betty Blocks app at config.php's authConfig.end_point):
 * initiate starts a login, return hands the token to the portal as
 * `<portal>?token=<JWT>`, validate renews a session with its refresh token.
 */
const SSO = deepFreeze({
  initiatePath: '/sso/initiate',
  initiateParams: { redirect: 'redirect', applicationId: 'application_id' },
  /** The B2C callback on Itho's domain that takes B2C's form_post (the probe's read-only list). */
  callbackPath: '/sso/callback',
  returnPath: '/sso/return',
  tokenParam: 'token',
  errorParams: ['error_description', 'error'],
  validatePath: '/sso/session/validate',
  validateParams: { refreshToken: 'refresh_token', state: 'state' },
  // The JWT payload carries `session.{state, refresh_token, application_id}` and `exp` (lib/session.js).
});

/** Azure AD B2C's sign-in page and its self-asserted API, as Itho's tenant serves them. */
const B2C = deepFreeze({
  /** A password is only posted to Itho's own tenant, an authorization code only to Itho's domain, over https. */
  tenantHost: 'climateforlifeportal.b2clogin.com',
  ithoDomain: 'climateforlife.nl',
  authorizePath: '/oauth2/v2.0/authorize',
  /**
   * The page's script variables: `var SETTINGS = { api, csrf, transId, hosts: { tenant, policy } }`
   * and `var SA_FIELDS = { AttributeFields: [{ ID, IS_PASSWORD, IS_REQ }] }` (lib/login.js).
   */
  settingsVar: 'SETTINGS',
  fieldsVar: 'SA_FIELDS',
  /** The sign-in page's api; another one still logs in, and is logged. */
  expectedApi: 'CombinedSigninAndSignup',
  /** The e-mail field among SA_FIELDS (measured: logonIdentifier). */
  identifierPattern: /logonIdentifier|signInName|email/i,
  selfAssertedPath: '/SelfAsserted',
  confirmedPath: '/api/{api}/confirmed',
  params: { tx: 'tx', policy: 'p', csrf: 'csrf_token' },
  requestType: 'request_type=RESPONSE',
  csrfHeader: 'X-CSRF-TOKEN',
  /** SelfAsserted answers `{"status":"200"}` when it accepts the credentials. */
  acceptedStatus: '200',
  /** B2C words its refusals in the page language (Itho asks for Dutch); a lockout is told apart by its wording. */
  lockedPattern: /\block|vergrendel|geblokkeerd|blocked/i,
  /** The api of a page after the password that asks for a second factor. */
  twoStepPattern: /phonefactor|mfa|multifactor|totp|otp|authenticator/i,
  formPostError: { error: 'error', description: 'error_description' },
});

/** Pairing: the account's addresses (Betty's mon-portal API), then its devices (GraphQL). */
const DISCOVERY = deepFreeze({
  addressPath: 'user/address',
  /** The session state and the portal's client id go along as query parameters and as headers. */
  stateParam: 'state',
  applicationParam: 'application_id',
  stateHeader: 'state',
  applicationHeader: 'application-id',
  /** `{addressId}` is filled in; a query, never a mutation. */
  devicesQuery: '{ allAddress(where: {id: {eq: {addressId}}}) { results { id devices { deviceIdent serialNumber deviceModel { name deviceType { name } } } } } }',
  heatPumpType: 'WPU',
});

/** HMAC signing of the monitoring API (the message layout is in lib/signing.js). */
const SIGNING = deepFreeze({ scheme: 'Hmac' });

/** The report's logTypeId: the aggregate per point, as the portal's bundle names it. */
const LOG_TYPE = deepFreeze({ AVG: 2, MAX: 3 });

/**
 * The monitoring API at config.php's monitoringBaseUrl + `api/`. The only
 * paths the app ever requests (lib/client.js READ_ONLY_PATHS); `{name}` is
 * filled in. The error log is asked over 720 days (in minutes), as the portal does.
 */
const API = deepFreeze({
  prefix: 'api/',
  /** The session state goes along as a query parameter (and into the signature). */
  stateParam: 'state',
  paths: {
    latestMetrics: 'v2/realtimemetrics/latestmetrics',
    errorNotifications: 'v2/devices/{id}/errornotifications/?start=0&take=1036800&logTypeId=2',
    report: 'v2/devices/{id}/report/?start={start}&take={take}&logTypeId={logTypeId}',
  },
  deviceIdList: 'DeviceIdList',
});

/**
 * latestmetrics: `{ results: { <device id>: { metrics: [{ name, value, timeStamp }] } } }`.
 *
 * The answer lists a fixed set of names, and a sensor that is not fitted is
 * reported as exactly 0 (T_CH_Supp and T_CH_Ret read 0 in the live answer),
 * so a name that stops arriving was renamed or dropped by Itho (lib/wpu.js
 * makes that a data problem after an hour). An exact 0 where the range excludes 0
 * is such an absent sensor; where `zeroAbsent` is set, an exact 0 is absent
 * until the sensor has shown another value (lib/metrics.js).
 *
 * `values` are numbers in [min, max] (a sentinel such as -327.68, the
 * int16 minimum / 100, falls outside); `flags` are 0 or 1.
 */
const METRICS = deepFreeze({
  values: {
    room: { name: 'OT_Room', min: 1, max: 45 },
    setpoint: { name: 'OT_Setp', min: 5, max: 35 },
    outdoor: { name: 'T_out', min: -50, max: 60 },
    tankTop: { name: 'T_BoilTop', min: 1, max: 95 },
    tankBottom: { name: 'T_BoilDwn', min: 1, max: 95 },
    // the portal calls these GroundSourceTempHeatPumpIn / Out
    sourceIn: {
      name: 'T_Source_S', min: -10, max: 40, zeroAbsent: true,
    },
    sourceOut: {
      name: 'T_Source_R', min: -10, max: 40, zeroAbsent: true,
    },
    // heating water pressure in bar; the portal calls it WaterPressure
    pressure: {
      name: 'P_Sens', min: 0, max: 4, zeroAbsent: true,
    },
    hotWaterLitres: { name: 'Domestic_Hot_Water_Consumed', min: 0, max: 10000 },
    // cumulative electrical kWh per mode; look-alikes such as kWhCHCounter hold other values
    kwhHeating: { name: 'kWhCH', min: 0, max: 10000000 },
    kwhHotWater: { name: 'kWhDHW', min: 0, max: 10000000 },
    kwhCooling: { name: 'kWhCooling', min: 0, max: 10000000 },
    kwhStandby: { name: 'kWhStandby', min: 0, max: 10000000 },
    // the electric backup heater per circuit: running hours and starts
    heaterHours: { name: 'Electrical_Element_Hours', min: 0, max: 10000000 },
    heaterStarts: { name: 'Electrical_Element_Starts', min: 0, max: 10000000 },
    heaterHoursDhw: { name: 'DHW_Electrical_Element_Hours', min: 0, max: 10000000 },
    heaterStartsDhw: { name: 'DHW_Electrical_Element_Starts', min: 0, max: 10000000 },
  },
  flags: {
    dhwMode: { name: 'DhwMode' },
    chMode: { name: 'ChMode' },
    fcMode: { name: 'FcMode' },
    compressorCh: { name: 'ComprCH' },
    compressorDhw: { name: 'ComprDHW' },
    // the backup heater's on flags (the portal's EHeaterCV / EHeaterTapWater)
    heaterCh: { name: 'ElemCH' },
    heaterDhw: { name: 'ElemDHW' },
  },
});

/**
 * The report endpoint: a list of series `{ dataCategory, dataUnit, data,
 * timeStamps }` (data: base64 float32 LE, timeStamps: base64 uint32 LE unix
 * seconds). The kWh history's categories with their unit ids; each is asked
 * with the logTypeIds in order, the next one only for a category the
 * answer before lacks (lib/history.js: Max is assumed, Avg is what the portal asks).
 */
const REPORT = deepFreeze({
  fields: {
    category: 'dataCategory', unit: 'dataUnit', data: 'data', timeStamps: 'timeStamps',
  },
  logTypeIds: [LOG_TYPE.MAX, LOG_TYPE.AVG],
  /** In lib/history.js's day order: heating, hot water, cooling, standby (kWh), ground in, ground out (MWh). */
  categories: [
    { id: 124, unit: 11 },
    { id: 125, unit: 11 },
    { id: 126, unit: 11 },
    { id: 123, unit: 11 },
    { id: 439, unit: 12 },
    { id: 440, unit: 12 },
  ],
});

/** errornotifications: `[{ code, description, timeStamps }]`; code was null, the description "<code> - <text>". */
const ERROR_LOG = deepFreeze({
  descriptionPattern: /^\s*(\d+)\s*-/,
});

/** Fill `{name}` placeholders in a contract template. */
function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(values, key) ? String(values[key]) : match));
}

/** The value at `path` in an object, or undefined. */
function pick(object, path) {
  return path.reduce((o, key) => (o && typeof o === 'object' ? o[key] : undefined), object);
}

module.exports = {
  CONFIG, SSO, B2C, DISCOVERY, SIGNING, LOG_TYPE, API, METRICS, REPORT, ERROR_LOG, fill, pick,
};
