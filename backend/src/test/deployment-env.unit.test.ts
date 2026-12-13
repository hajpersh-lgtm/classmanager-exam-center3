import test from 'node:test';
import assert from 'node:assert/strict';
import { assertConfig, config, cookiePolicy, MIN_NATIONAL_CODE_KEY_LENGTH } from '../config';

/*
 * R10-M1 — a deployed host that forgot NODE_ENV used to run with Secure
 * cookies, the cross-origin write guard and the national-code key checks all
 * silently off. The boot guard is now fail-closed: deployment signals turn the
 * production controls on even when NODE_ENV was not set, and only an explicit
 * CMEC_ENV=development|test may override that (and it is reported).
 */

const HMAC_KEY = 'a'.repeat(MIN_NATIONAL_CODE_KEY_LENGTH);
const ENC_KEY = 'b'.repeat(MIN_NATIONAL_CODE_KEY_LENGTH);
const DATABASE_URL = 'postgres://user:pass@localhost:5432/cmec';

function withEnv(overrides: Record<string, string | undefined>, run: () => void) {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The exact shape of a deployed host: https-only origins behind a proxy. */
const DEPLOYED = {
  NODE_ENV: undefined,
  CMEC_ENV: undefined,
  APP_ORIGIN: 'https://exam.xdars.ir',
  TRUST_PROXY: '1',
  DATABASE_URL
};

test('deployment signals without NODE_ENV enforce the production controls (fail-closed)', () => {
  withEnv({ ...DEPLOYED, NATIONAL_CODE_HMAC_KEY: undefined, NATIONAL_CODE_ENC_KEY: undefined }, () => {
    assert.equal(config.isProd, false);
    assert.equal(config.deploymentSignals, true);
    assert.equal(config.secureDeployment, true, 'a host that looks deployed must apply the production controls');
    assert.equal(cookiePolicy(config.cookieSameSite, config.secureDeployment).secure, true);
    // The same key assertions production runs now apply here too.
    assert.throws(() => assertConfig(), /NATIONAL_CODE_HMAC_KEY/);
  });
  withEnv(
    { ...DEPLOYED, NATIONAL_CODE_HMAC_KEY: HMAC_KEY, NATIONAL_CODE_ENC_KEY: ENC_KEY },
    () => {
      assert.doesNotThrow(() => assertConfig());
    }
  );
});

test('a mixed http/https allowlist (the sandbox preview) is not a deployment signal', () => {
  withEnv(
    {
      NODE_ENV: undefined,
      CMEC_ENV: undefined,
      APP_ORIGIN: 'http://localhost:3000,https://3000-preview.example',
      TRUST_PROXY: '1',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: undefined,
      NATIONAL_CODE_ENC_KEY: undefined
    },
    () => {
      assert.equal(config.deploymentSignals, false);
      assert.equal(config.secureDeployment, false);
      assert.doesNotThrow(() => assertConfig());
    }
  );
});

test('CMEC_ENV=staging is a deployment identity even without the signals', () => {
  withEnv(
    {
      NODE_ENV: undefined,
      CMEC_ENV: 'staging',
      APP_ORIGIN: 'https://staging.xdars.ir',
      TRUST_PROXY: undefined,
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
      NATIONAL_CODE_ENC_KEY: ENC_KEY
    },
    () => {
      assert.equal(config.deploymentEnv, 'staging');
      assert.equal(config.secureDeployment, true);
      assert.doesNotThrow(() => assertConfig());
    }
  );
});

test('an explicit CMEC_ENV=development overrides the inference and warns', () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => warnings.push(args.map(String).join(' '));
  try {
    withEnv(
      {
        ...DEPLOYED,
        CMEC_ENV: 'development',
        NATIONAL_CODE_HMAC_KEY: undefined,
        NATIONAL_CODE_ENC_KEY: undefined
      },
      () => {
        assert.equal(config.secureDeployment, false);
        assert.doesNotThrow(() => assertConfig());
      }
    );
    assert.ok(warnings.some((line) => /CMEC_ENV="development"/.test(line)), 'an override of deployment detection must be reported');
  } finally {
    console.warn = originalWarn;
  }
});

test('an unknown CMEC_ENV refuses to boot instead of guessing', () => {
  withEnv(
    { ...DEPLOYED, CMEC_ENV: 'prodution', NATIONAL_CODE_HMAC_KEY: HMAC_KEY, NATIONAL_CODE_ENC_KEY: ENC_KEY },
    () => {
      assert.equal(config.deploymentEnv, null);
      assert.equal(config.deploymentEnvInvalid, 'prodution');
      assert.throws(() => assertConfig(), /CMEC_ENV="prodution"/);
    }
  );
});
