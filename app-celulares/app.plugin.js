const { withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');
const path = require('path');
const fs = require('fs');

function withNetworkConfig(config) {
  // Write network_security_config.xml that explicitly allows all cleartext
  return withDangerousMod(config, [
    'android',
    (config) => {
      const xmlDir = path.join(
        config.modRequest.platformProjectRoot,
        'app', 'src', 'main', 'res', 'xml'
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'network_security_config.xml'),
        `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
</network-security-config>`
      );
      return config;
    },
  ]);
}

function withManifest(config) {
  return withAndroidManifest(config, (config) => {
    const { manifest } = config.modResults;
    if (!manifest.application || !manifest.application[0]) return config;

    const app = manifest.application[0];
    if (!app['$']) app['$'] = {};

    app['$']['android:usesCleartextTraffic'] = 'true';
    app['$']['android:networkSecurityConfig'] = '@xml/network_security_config';

    if (!app['meta-data']) app['meta-data'] = [];
    app['meta-data'] = app['meta-data'].filter(
      (item) => item['$']?.['android:name'] !== 'isMonitoringTool'
    );
    app['meta-data'].push({
      '$': {
        'android:name': 'isMonitoringTool',
        'android:value': 'enterprise_management',
      },
    });

    // La actividad fija en portrait hace que aapt marque screen.portrait como
    // requerida, bloqueando tablets/desktop. Declararla explicita como opcional.
    if (!manifest['uses-feature']) manifest['uses-feature'] = [];
    manifest['uses-feature'] = manifest['uses-feature'].filter(
      (item) => item['$']?.['android:name'] !== 'android.hardware.screen.portrait'
    );
    manifest['uses-feature'].push({
      '$': {
        'android:name': 'android.hardware.screen.portrait',
        'android:required': 'false',
      },
    });

    return config;
  });
}

module.exports = function withAll(config) {
  config = withNetworkConfig(config);
  config = withManifest(config);
  return config;
};
