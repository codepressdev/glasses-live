'use strict';

/**
 * Pure Info.plist / entitlements edits for the Meta glasses toolkit build.
 *
 * Nothing here runs unless the toolkit gate is on
 * (`GLASSES_DAT_ENABLED=1` or `CODEPRESS_MOBILE_GLASSES=1`), the same gate the
 * podspec uses, so a default build's Info.plist, entitlements and native
 * fingerprint are left exactly as they were.
 */

const DEFAULTS = {
  bluetoothUsage: 'Connects to your Meta AI glasses.',
  microphoneUsage: 'Listens through your glasses microphone while a live session is running.',
  localNetworkUsage: 'Lets your phone receive the camera stream from your glasses over Wi-Fi.',
  analyticsOptOut: true,
};

function isGlassesToolkitEnabled(env) {
  const e = env || {};
  return e.CODEPRESS_MOBILE_GLASSES === '1' || e.GLASSES_DAT_ENABLED === '1';
}

function addUnique(list, values) {
  const out = Array.isArray(list) ? list.slice() : [];
  for (const value of values) if (!out.includes(value)) out.push(value);
  return out;
}

function normalizeScheme(scheme) {
  if (typeof scheme !== 'string' || scheme.length === 0) {
    throw new Error('expo-meta-glasses: set the `urlScheme` plugin option (or app `scheme`) so the Meta AI app can call back.');
  }
  return scheme.replace(/:\/\/$/, '');
}

/**
 * Returns a new Info.plist object with the toolkit entries added.
 * @param {Record<string, any>} infoPlist
 * @param {{ urlScheme: string, metaAppId?: string, clientToken?: string, teamId?: string,
 *   analyticsOptOut?: boolean, bluetoothUsage?: string, microphoneUsage?: string, localNetworkUsage?: string }} props
 */
function applyMetaGlassesInfoPlist(infoPlist, props) {
  const options = Object.assign({}, DEFAULTS, props || {});
  const scheme = normalizeScheme(options.urlScheme);
  const plist = Object.assign({}, infoPlist);

  const urlTypes = Array.isArray(plist.CFBundleURLTypes) ? plist.CFBundleURLTypes.slice() : [];
  const hasScheme = urlTypes.some((t) => Array.isArray(t && t.CFBundleURLSchemes) && t.CFBundleURLSchemes.includes(scheme));
  if (!hasScheme) urlTypes.push({ CFBundleTypeRole: 'Editor', CFBundleURLSchemes: [scheme] });
  plist.CFBundleURLTypes = urlTypes;

  const mwdat = Object.assign({}, plist.MWDAT);
  mwdat.AppLinkURLScheme = `${scheme}://`;
  mwdat.MetaAppID = options.metaAppId != null ? String(options.metaAppId) : '0';
  if (options.clientToken) mwdat.ClientToken = String(options.clientToken);
  if (options.teamId) mwdat.TeamID = String(options.teamId);
  mwdat.Analytics = Object.assign({}, mwdat.Analytics, { OptOut: options.analyticsOptOut !== false });
  plist.MWDAT = mwdat;

  // bluetooth-central: session control over BLE. audio: keep the HFP voice
  // session alive while the phone is locked.
  plist.UIBackgroundModes = addUnique(plist.UIBackgroundModes, ['bluetooth-central', 'audio']);
  plist.NSBonjourServices = addUnique(plist.NSBonjourServices, ['_bonjour._tcp']);
  if (!plist.NSBluetoothAlwaysUsageDescription) plist.NSBluetoothAlwaysUsageDescription = options.bluetoothUsage;
  if (!plist.NSMicrophoneUsageDescription) plist.NSMicrophoneUsageDescription = options.microphoneUsage;
  if (!plist.NSLocalNetworkUsageDescription) plist.NSLocalNetworkUsageDescription = options.localNetworkUsage;
  return plist;
}

/** Returns new entitlements with the Wi-Fi capabilities the camera stream needs. */
function applyMetaGlassesEntitlements(entitlements) {
  return Object.assign({}, entitlements, {
    'com.apple.developer.networking.HotspotConfiguration': true,
    'com.apple.developer.networking.wifi-info': true,
  });
}

module.exports = {
  DEFAULTS,
  isGlassesToolkitEnabled,
  applyMetaGlassesInfoPlist,
  applyMetaGlassesEntitlements,
};
