import packageInfo from '../package.json' with { type: 'json' };

// Historical round replay uses separate model IDs.
export const APP_VERSION = packageInfo.version;
