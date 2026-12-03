const { getDefaultConfig } = require('expo/metro-config');

// Expo detects the root npm workspace and resolves @arrflix/shared from its source export.
module.exports = getDefaultConfig(__dirname);
