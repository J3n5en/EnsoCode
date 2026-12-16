import { describe, expect, it } from 'vitest';
import { pinnedConfigKeys, serviceUnit } from './service';

describe('serviceUnit', () => {
  it('runs the installed cli in the foreground and restarts it', () => {
    const unit = serviceUnit({
      node: '/usr/bin/node',
      script: '/usr/lib/node_modules/@ensocode/server/out/server/index.js',
      user: 'root',
      env: { ENSO_DATA_DIR: '/root/.enso-server', ENSO_RELAY_URL: 'https://r.example' },
    });
    expect(unit).toContain(
      'ExecStart=/usr/bin/node /usr/lib/node_modules/@ensocode/server/out/server/index.js start'
    );
    expect(unit).toContain('User=root');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('Environment="ENSO_DATA_DIR=/root/.enso-server"');
    expect(unit).toContain('Environment="ENSO_RELAY_URL=https://r.example"');
    expect(unit).toContain('WantedBy=multi-user.target');
  });

  it('omits User= for user units and quotes paths with spaces', () => {
    const unit = serviceUnit({ node: '/opt/my node/node', script: '/a/index.js', env: {} });
    expect(unit).not.toContain('User=');
    expect(unit).toContain('ExecStart="/opt/my node/node" /a/index.js start');
    expect(unit).toContain('WantedBy=default.target');
  });
});

describe('pinnedConfigKeys', () => {
  it('finds config keys pinned by Environment= in any quoting, skipping comments and others', () => {
    const dropIn = [
      '[Service]',
      '# Environment=ENSO_WEB=1',
      'Environment=ENSO_RELAY_URL=https://relay.example.com',
      'Environment="ENSO_WEB_PORT=9000" "ENSO_PUBLIC_URL=https://enso.example.com"',
      "Environment='ENSO_NPM_REGISTRY=https://registry.example.com' ENSO_DATA_DIR=/root/.enso-server",
      'Environment = ENSO_RELAY_SELF_SIGNED=1',
      'ExecStart=/usr/bin/env ENSO_WEB_HOST=0.0.0.0 node',
    ].join('\n');
    expect(pinnedConfigKeys(dropIn)).toEqual([
      'ENSO_RELAY_URL',
      'ENSO_RELAY_SELF_SIGNED',
      'ENSO_NPM_REGISTRY',
      'ENSO_WEB_PORT',
      'ENSO_PUBLIC_URL',
    ]);
  });

  it('does not mistake a longer key for a pinned one', () => {
    expect(pinnedConfigKeys('Environment="ENSO_WEB_HOST=::"')).toEqual(['ENSO_WEB_HOST']);
    expect(pinnedConfigKeys(serviceUnit({ node: 'n', script: 's', env: { PATH: '/bin' } }))).toEqual(
      []
    );
  });
});
