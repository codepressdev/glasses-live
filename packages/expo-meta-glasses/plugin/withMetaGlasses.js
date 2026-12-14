'use strict';

const {
  applyMetaGlassesEntitlements,
  applyMetaGlassesInfoPlist,
  isGlassesToolkitEnabled,
} = require('./metaGlassesInfoPlist');

/**
 * Expo config plugin. A no-op unless GLASSES_DAT_ENABLED=1 or
 * CODEPRESS_MOBILE_GLASSES=1 is set when prebuild runs.
 */
function withMetaGlasses(config, props) {
  if (!isGlassesToolkitEnabled(process.env)) return config;
  // Resolved lazily so the package has no hard dependency on Expo's tooling.
  const { withEntitlementsPlist, withInfoPlist } = require('expo/config-plugins');
  const options = Object.assign({}, props);
  if (!options.urlScheme) {
    const scheme = Array.isArray(config.scheme) ? config.scheme[0] : config.scheme;
    options.urlScheme = scheme;
  }
  let next = withInfoPlist(config, (c) => {
    c.modResults = applyMetaGlassesInfoPlist(c.modResults, options);
    return c;
  });
  next = withEntitlementsPlist(next, (c) => {
    c.modResults = applyMetaGlassesEntitlements(c.modResults);
    return c;
  });
  return next;
}

module.exports = withMetaGlasses;
