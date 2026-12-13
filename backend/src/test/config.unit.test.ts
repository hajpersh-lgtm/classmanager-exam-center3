import test from 'node:test';
import assert from 'node:assert/strict';
import { assertConfig, config, cookiePolicy, databaseUrlProblem, MIN_NATIONAL_CODE_KEY_LENGTH } from '../config';
import { nationalCodeHmac } from '../modules/auth/national-code';

/*
 * A production instance without the national-code keys used to boot and then
 * fail every student sign-in with a 500. The boot guard is the only thing that
 * turns that into an operator error, so it is covered here.
 */

const HMAC_KEY = 'a'.repeat(MIN_NATIONAL_CODE_KEY_LENGTH);
const ENC_KEY = 'b'.repeat(MIN_NATIONAL_CODE_KEY_LENGTH);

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

const DATABASE_URL = 'postgres://user:pass@localhost:5432/cmec';

test('config: production refuses to start without the national-code keys', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: undefined,
      NATIONAL_CODE_ENC_KEY: undefined
    },
    () => {
      assert.throws(() => assertConfig(), /NATIONAL_CODE_HMAC_KEY/);
    }
  );
  withEnv(
    { NODE_ENV: 'production', DATABASE_URL, NATIONAL_CODE_HMAC_KEY: HMAC_KEY, NATIONAL_CODE_ENC_KEY: undefined },
    () => {
      assert.throws(() => assertConfig(), /NATIONAL_CODE_ENC_KEY/);
    }
  );
});

test('config: production refuses a key shorter than the required length', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: 'too-short',
      NATIONAL_CODE_ENC_KEY: ENC_KEY
    },
    () => {
      assert.throws(() => assertConfig(), /at least 32 characters/);
    }
  );
});

test('config: a production instance with both keys, an origin and a database passes', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
      NATIONAL_CODE_ENC_KEY: ENC_KEY,
      APP_ORIGIN: 'https://exam.xdars.ir',
      TRUST_PROXY: '1'
    },
    () => {
      assert.equal(config.isProd, true);
      assert.doesNotThrow(() => assertConfig());
    }
  );
});

test('config: production refuses a missing, wildcard or non-https APP_ORIGIN', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL,
    NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
    NATIONAL_CODE_ENC_KEY: ENC_KEY
  };
  withEnv({ ...base, APP_ORIGIN: undefined }, () => {
    assert.throws(() => assertConfig(), /APP_ORIGIN/);
  });
  withEnv({ ...base, APP_ORIGIN: '*' }, () => {
    assert.throws(() => assertConfig(), /wildcard/);
  });
  withEnv({ ...base, APP_ORIGIN: 'https://*.example.com' }, () => {
    assert.throws(() => assertConfig(), /wildcard/);
  });
  withEnv({ ...base, APP_ORIGIN: 'http://exam.xdars.ir' }, () => {
    assert.throws(() => assertConfig(), /https/);
  });
  withEnv({ ...base, APP_ORIGIN: 'https://exam.xdars.ir/' }, () => {
    assert.throws(() => assertConfig(), /https/);
  });
  withEnv({ ...base, APP_ORIGIN: 'https://exam.xdars.ir, https://api.exam.xdars.ir', TRUST_PROXY: '1' }, () => {
    assert.doesNotThrow(() => assertConfig());
  });
});

test('config: outside production the keys stay optional but sign-in still refuses to run unkeyed', () => {
  withEnv(
    { NODE_ENV: 'development', DATABASE_URL, NATIONAL_CODE_HMAC_KEY: undefined, NATIONAL_CODE_ENC_KEY: undefined },
    () => {
      assert.equal(config.isProd, false);
      assert.doesNotThrow(() => assertConfig());
      // The runtime guard, not a silent unkeyed hash, is what protects the code.
      assert.throws(() => nationalCodeHmac('0012345679'), /NATIONAL_CODE_HMAC_KEY/);
    }
  );
});

test('config: a missing database URL is always refused', () => {
  withEnv({ NODE_ENV: 'development', DATABASE_URL: undefined }, () => {
    // PG* variables must not accidentally supply one in this sandbox.
    withEnv({ PGHOST: undefined, PGUSER: undefined, PGDATABASE: undefined }, () => {
      assert.throws(() => assertConfig(), /DATABASE_URL/);
    });
  });
});

test('config: DATABASE_URL must be a postgres connection string', () => {
  // A copy/pasted MySQL/Mongo URL used to fail later inside the driver with an
  // opaque error; the boot guard names the variable instead.
  withEnv({ NODE_ENV: 'development', DATABASE_URL: 'mysql://user:pass@localhost:3306/cmec' }, () => {
    assert.throws(() => assertConfig(), /postgres:\/\/ or postgresql:\/\//);
  });
  withEnv({ NODE_ENV: 'development', DATABASE_URL: 'localhost:5432' }, () => {
    assert.throws(() => assertConfig(), /postgres:\/\/ or postgresql:\/\//);
  });
  for (const url of ['postgres://user:pass@localhost:5432/cmec', 'postgresql://user:pass@localhost:5432/cmec']) {
    withEnv({ NODE_ENV: 'development', DATABASE_URL: url }, () => {
      assert.doesNotThrow(() => assertConfig());
    });
  }
});

test('config: PORT must be a valid TCP port or an absolute Unix socket path', () => {
  for (const bad of ['0', '65536', '4000x', 'tmp/app.sock', './tmp/app.sock', '-1']) {
    withEnv({ NODE_ENV: 'development', DATABASE_URL, PORT: bad }, () => {
      assert.throws(() => assertConfig(), /PORT/, `PORT=${bad} must be refused`);
    });
  }
  for (const good of [undefined, '', '4000', '1', '65535', '/tmp/passenger.sock']) {
    withEnv({ NODE_ENV: 'development', DATABASE_URL, PORT: good }, () => {
      assert.doesNotThrow(() => assertConfig(), `PORT=${String(good)} must be accepted`);
    });
  }
  // The socket path Passenger supplies is not a number; the port getter keeps
  // the default instead of handing NaN to the TCP listener.
  withEnv({ PORT: '/tmp/passenger.sock' }, () => {
    assert.equal(config.port, 4000);
  });
});

test('config: production refuses the same value for both national-code keys', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
      NATIONAL_CODE_ENC_KEY: HMAC_KEY,
      APP_ORIGIN: 'https://exam.xdars.ir'
    },
    () => {
      assert.throws(() => assertConfig(), /must be different values/);
    }
  );
});

test('config: production refuses APP_ORIGIN with the default https port', () => {
  // A browser never sends :443 in an Origin header, so this value could never
  // match a real request and would break every state-changing call.
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
      NATIONAL_CODE_ENC_KEY: ENC_KEY,
      APP_ORIGIN: 'https://exam.xdars.ir:443'
    },
    () => {
      assert.throws(() => assertConfig(), /:443/);
    }
  );
});

test('config: production warns when TRUST_PROXY is not 1', () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: any[]) => {
    warnings.push(args.map(String).join(' '));
  };
  const base = {
    NODE_ENV: 'production',
    DATABASE_URL,
    NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
    NATIONAL_CODE_ENC_KEY: ENC_KEY,
    APP_ORIGIN: 'https://exam.xdars.ir'
  };
  try {
    withEnv({ ...base, TRUST_PROXY: undefined }, () => {
      assert.doesNotThrow(() => assertConfig());
    });
    assert.ok(warnings.some((line) => /TRUST_PROXY/.test(line)), 'a proxy-less production boot must warn');

    warnings.length = 0;
    withEnv({ ...base, TRUST_PROXY: '1' }, () => {
      assert.doesNotThrow(() => assertConfig());
    });
    assert.equal(warnings.some((line) => /TRUST_PROXY/.test(line)), false, 'TRUST_PROXY=1 is the correct setting');
  } finally {
    console.warn = originalWarn;
  }
});

test('config: SameSite defaults to lax and None can never be emitted without Secure', () => {
  withEnv({ COOKIE_SAMESITE: undefined }, () => {
    assert.equal(config.cookieSameSite, 'lax', 'a differing subdomain is not a reason to weaken the cookie');
    assert.deepEqual(cookiePolicy(config.cookieSameSite, false), { sameSite: 'lax', secure: false });
  });
  withEnv({ COOKIE_SAMESITE: 'strict' }, () => {
    assert.equal(config.cookieSameSite, 'strict');
  });
  withEnv({ COOKIE_SAMESITE: 'none' }, () => {
    assert.equal(config.cookieSameSite, 'none');
    // A genuinely cross-site deployment must still ship the cookie over HTTPS.
    assert.deepEqual(cookiePolicy(config.cookieSameSite, false), { sameSite: 'none', secure: true });
    assert.deepEqual(cookiePolicy(config.cookieSameSite, true), { sameSite: 'none', secure: true });
  });
  withEnv({ COOKIE_SAMESITE: 'Nonee' }, () => {
    assert.equal(config.cookieSameSite, 'lax', 'a typo never silently becomes none');
  });
  // Production is HTTPS-only, so every policy there is Secure and HttpOnly.
  assert.deepEqual(cookiePolicy('lax', true), { sameSite: 'lax', secure: true });
  assert.deepEqual(cookiePolicy('strict', true), { sameSite: 'strict', secure: true });
});

test('config: an explicit cross-site SameSite=None still boots in production', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      DATABASE_URL,
      NATIONAL_CODE_HMAC_KEY: HMAC_KEY,
      NATIONAL_CODE_ENC_KEY: ENC_KEY,
      APP_ORIGIN: 'https://exam.xdars.ir',
      COOKIE_SAMESITE: 'none',
      TRUST_PROXY: '1'
    },
    () => {
      assert.doesNotThrow(() => assertConfig());
      assert.equal(cookiePolicy(config.cookieSameSite, config.isProd).secure, true);
    }
  );
});

test('config: the legacy student sign-in setting no longer exists', () => {
  // National code + password is the only student contract, and it is not a
  // switch: the retired username and workspace+code+PIN paths are gone from the
  // code, so no environment variable can bring them back.
  assert.equal('studentLegacyLogin' in config, false);
  withEnv({ STUDENT_LEGACY_LOGIN: '1' }, () => {
    assert.equal('studentLegacyLogin' in config, false);
  });
});

test('config: the Unix socket DATABASE_URL of the cPanel host is accepted', () => {
  // Only the Unix socket is reachable for the application role on TNTcloud:
  // empty host, socket directory in `host`, password percent-encoded.
  assert.equal(
    databaseUrlProblem('postgresql://xdars_exam_app:pa%40ss%3Aword@/xdars_exam?host=%2Fvar%2Frun%2Fpostgresql&port=5432'),
    null
  );
  assert.match(databaseUrlProblem('mysql://user:pass@host/db') || '', /must be a postgres:\/\/ or postgresql:\/\//);
});
