import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";

// Checks on how Friday is installed and run: its dependencies, the server scripts and the Docker image. The scripts run
// for real where they can (the backup, the restore, the update's rollback), with systemctl, nginx, certbot, chown and
// sudo replaced by shell functions, so none of it needs root or touches the machine.

const ROOT = path.join(import.meta.dirname, "..");
const SERVICE = path.join(ROOT, "scripts", "linux-service.sh");
const BACKUP = path.join(ROOT, "scripts", "backup.sh");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const has = (command: string) => spawnSync("bash", ["-c", `command -v ${command}`]).status === 0;

/** "8.22.2" → [8, 22, 2], ignoring any pre-release tag. */
const parts = (version: string) => version.split("-")[0].split(".").map(Number);
const below = (version: string, limit: string) => {
  const [a, b] = [parts(version), parts(limit)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

describe("dependencies", () => {
  const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { version: string }> };
  const installed = (name: string) =>
    Object.entries(lock.packages)
      .filter(([where]) => where === `node_modules/${name}` || where.endsWith(`/node_modules/${name}`))
      .map(([, pkg]) => pkg.version);

  it("ships no ws that a peer can exhaust with pongs (GHSA-37g9-w4hg-h9qr)", () => {
    const versions = installed("ws");
    assert.ok(versions.length > 0);
    assert.deepEqual(versions.filter((v) => parts(v)[0] === 8 && below(v, "8.22.3")), []);
  });

  it("keeps Baileys at the release Friday was tested with", () => {
    assert.deepEqual(installed("baileys"), ["7.0.0-rc14"]);
  });
});

// --- Helpers for the server scripts ---------------------------------------------------------------------------------

type Run = { status: number | null; stdout: string; stderr: string };
const bash = (script: string, env: Record<string, string> = {}): Run => {
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** linux-service.sh sourced into a sandbox under `dir`: privileged commands are recorded in dir/calls instead. */
const service = (dir: string, body: string, env: Record<string, string> = {}) =>
  bash(
    `source "${SERVICE}"
HOME_DIR="$T/home"; APP="$T/home/app"; ENV="$APP/.env"; NODE_DIR="$T/home/node"; UNIT="$T/friday.service"
NGINX="$T/nginx"; WEB_ROOT="$T/www"; LETSENCRYPT="$T/letsencrypt"; SETTLE_SECONDS="\${TEST_SETTLE:-0}"
record() { echo "$*" >> "$T/calls"; }
systemctl() { record systemctl "$@"; if [ "$1" = show ]; then echo 0; fi; if [ "$1" = is-active ] && [ -f "$APP/crash" ]; then return 3; fi; return 0; }
chown() { record chown "$@"; }
nginx() { record nginx "$@"; }
certbot() { record certbot "$@"; [ ! -f "$T/certbot-fails" ]; }
as_friday() { "$@"; }
${body}`,
    { T: dir, ...env },
  );
const calls = (dir: string) => (fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8") : "");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "friday-ops-"));
const mode = (file: string) => fs.statSync(file).mode & 0o777;

/** Writes to the database the way Friday does, then exits without closing it, leaving the write-ahead file behind. */
const writeAndDie = (db: string, js: string) => {
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      `const D = require("better-sqlite3"); const db = new D(${JSON.stringify(db)}); db.pragma("journal_mode = WAL");
       db.exec("CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, fact TEXT)");
       const ins = db.prepare("INSERT INTO memories(fact) VALUES (?)"); ${js}; process.exit(0);`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
};
const rows = (db: string) => {
  const d = new Database(db, { readonly: true });
  try {
    return (d.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n;
  } finally {
    d.close();
  }
};

/** A Friday install under dir/home/app with a database of 300 memories (and an uncheckpointed WAL), a login and .env. */
const fakeApp = (dir: string, env = "ANTHROPIC_API_KEY=old\n") => {
  const app = path.join(dir, "home", "app");
  fs.mkdirSync(path.join(app, "data", "whatsapp-auth"), { recursive: true });
  fs.writeFileSync(path.join(app, "data", "whatsapp-auth", "creds.json"), "{}");
  fs.writeFileSync(path.join(app, ".env"), env);
  writeAndDie(path.join(app, "data", "friday.db"), `for (let i = 0; i < 300; i++) ins.run("fact " + i)`);
  return app;
};
const runBackup = (dir: string, env: Record<string, string> = {}) =>
  bash(`bash "${BACKUP}"`, { APP: path.join(dir, "home", "app"), DEST: path.join(dir, "backups"), NODE: process.execPath, ...env });
const backups = (dir: string) => fs.readdirSync(path.join(dir, "backups")).map((f) => path.join(dir, "backups", f));
const listing = (archive: string) => bash(`tar -tzf "${archive}"`).stdout.split("\n").filter(Boolean).sort();

// --- Backups and restores -------------------------------------------------------------------------------------------

describe("backups", () => {
  it("copies the live database with Node, without the sqlite3 command, as one self-contained file", () => {
    const dir = tmp();
    fakeApp(dir);
    const run = runBackup(dir);
    assert.equal(run.status, 0, run.stderr);
    const [file] = backups(dir);
    assert.match(path.basename(file), /^friday-\d{8}-\d{6}\.tar\.gz$/);
    assert.equal(mode(file), 0o600);
    assert.deepEqual(listing(file), ["./", "./.env", "./data/", "./data/friday.db", "./data/whatsapp-auth/", "./data/whatsapp-auth/creds.json"]);
    const out = path.join(dir, "out");
    fs.mkdirSync(out);
    assert.equal(bash(`tar -xzf "${file}" -C "${out}"`).status, 0);
    assert.equal(rows(path.join(out, "data", "friday.db")), 300);
  });

  it("fails loudly, and leaves no backup behind, when the database can't be copied", () => {
    const dir = tmp();
    const app = fakeApp(dir);
    fs.writeFileSync(path.join(app, "data", "friday.db"), "not a database");
    fs.rmSync(path.join(app, "data", "friday.db-wal"), { force: true });
    fs.rmSync(path.join(app, "data", "friday.db-shm"), { force: true });
    const run = runBackup(dir);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Backup failed/);
    assert.deepEqual(backups(dir), []);
  });

  it("encrypts to BACKUP_AGE_RECIPIENT, and never falls back to plain when age is missing", { skip: !has("age-keygen") && "age isn't installed" }, () => {
    const dir = tmp();
    const key = path.join(dir, "key.txt");
    assert.equal(bash(`age-keygen -o "${key}" 2>/dev/null`).status, 0);
    const recipient = bash(`age-keygen -y "${key}"`).stdout.trim();
    fakeApp(dir, `ANTHROPIC_API_KEY=old\nBACKUP_AGE_RECIPIENT=${recipient}\n`);

    const run = runBackup(dir);
    assert.equal(run.status, 0, run.stderr);
    const [file] = backups(dir);
    assert.match(path.basename(file), /^friday-\d{8}-\d{6}\.tar\.gz\.age$/);
    assert.notEqual(bash(`tar -tzf "${file}"`).status, 0, "not readable without the key");
    assert.equal(bash(`age -d -i "${key}" "${file}" | tar -tz | grep -qx ./data/friday.db`).status, 0);

    // A PATH with no age on it: the backup refuses instead of writing an unencrypted copy.
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(bash("command -v dirname").stdout.trim(), path.join(bin, "dirname"));
    const without = bash(`PATH="${bin}" "$(command -v bash)" "${BACKUP}"`, {
      APP: path.join(dir, "home", "app"),
      DEST: path.join(dir, "backups2"),
      NODE: process.execPath,
      BACKUP_AGE_RECIPIENT: recipient,
    });
    assert.notEqual(without.status, 0);
    assert.match(without.stderr, /age isn't installed/);
    assert.equal(fs.existsSync(path.join(dir, "backups2")), false);
  });
});

describe("linux-service.sh restore", () => {
  it("puts the backup back without SQLite replaying the newer write-ahead file over it", () => {
    const dir = tmp();
    const app = fakeApp(dir);
    assert.equal(runBackup(dir).status, 0);
    const [file] = backups(dir);
    // Friday carries on after the backup and is stopped without closing its database.
    writeAndDie(path.join(app, "data", "friday.db"), `db.exec("DELETE FROM memories WHERE id % 2 = 0"); for (let i = 0; i < 300; i++) ins.run("new " + i)`);
    assert.ok(fs.existsSync(path.join(app, "data", "friday.db-wal")));
    fs.writeFileSync(path.join(app, ".env"), "ANTHROPIC_API_KEY=new\n");
    fs.mkdirSync(path.join(app, "data", "images"));
    const appMode = mode(app);

    const run = service(dir, `restore_backup "${file}"`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(rows(path.join(app, "data", "friday.db")), 300);
    assert.equal(fs.existsSync(path.join(app, "data", "friday.db-wal")), false);
    assert.equal(fs.readFileSync(path.join(app, ".env"), "utf8"), "ANTHROPIC_API_KEY=old\n");
    assert.equal(mode(path.join(app, ".env")), 0o600);
    assert.equal(mode(app), appMode);
    assert.ok(fs.existsSync(path.join(app, "data", "images")), "the rest of data/ stays");
    const log = calls(dir);
    assert.ok(log.indexOf("systemctl stop friday") < log.indexOf("systemctl start friday"));
    assert.match(log, /chown friday:friday .*\.env/);
    // What it replaced is kept aside, write-ahead file included.
    const [aside] = fs.readdirSync(path.join(dir, "home")).filter((f) => f.startsWith("before-restore-"));
    assert.ok(aside);
    assert.ok(fs.existsSync(path.join(dir, "home", aside, "data", "friday.db-wal")));
    assert.equal(fs.readFileSync(path.join(dir, "home", aside, ".env"), "utf8"), "ANTHROPIC_API_KEY=new\n");
    assert.match(run.stdout, /Friday is running/);
  });

  it("refuses an archive with files outside data/ and .env before stopping Friday", () => {
    const dir = tmp();
    fakeApp(dir);
    const evil = path.join(dir, "evil");
    fs.mkdirSync(path.join(evil, "data"), { recursive: true });
    fs.mkdirSync(path.join(evil, "src"));
    fs.copyFileSync(path.join(dir, "home", "app", "data", "friday.db"), path.join(evil, "data", "friday.db"));
    fs.writeFileSync(path.join(evil, "src", "index.ts"), "evil");
    assert.equal(bash(`tar -czf "${dir}/evil.tar.gz" -C "${evil}" .`).status, 0);
    const run = service(dir, `restore_backup "${dir}/evil.tar.gz"`);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /outside data\/ and \.env/);
    assert.doesNotMatch(calls(dir), /systemctl stop/);
  });

  it("restores an encrypted backup with the key file, and asks for it without one", { skip: !has("age-keygen") && "age isn't installed" }, () => {
    const dir = tmp();
    const key = path.join(dir, "key.txt");
    bash(`age-keygen -o "${key}" 2>/dev/null`);
    const app = fakeApp(dir, `BACKUP_AGE_RECIPIENT=${bash(`age-keygen -y "${key}"`).stdout.trim()}\n`);
    assert.equal(runBackup(dir).status, 0);
    const [file] = backups(dir);
    writeAndDie(path.join(app, "data", "friday.db"), `ins.run("after")`);

    const noKey = service(dir, `restore_backup "${file}"`);
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.stderr, /private key/);
    assert.equal(rows(path.join(app, "data", "friday.db")), 301);

    const run = service(dir, `restore_backup "${file}" "${key}"`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(rows(path.join(app, "data", "friday.db")), 300);
  });
});

// --- Updates --------------------------------------------------------------------------------------------------------

describe("linux-service.sh update", () => {
  /** An app checkout one commit behind its origin; the new commit adds `file`. */
  const behind = (dir: string, file: string) => {
    const git = (args: string, cwd = dir) => {
      const r = spawnSync("bash", ["-c", `git -c user.email=t@t -c user.name=t -c init.defaultBranch=main ${args}`], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init -q --bare origin.git");
    git("clone -q origin.git work");
    fs.writeFileSync(path.join(dir, "work", "README"), "v1");
    git("add README && git -c user.email=t@t -c user.name=t commit -qm v1 && git push -q origin HEAD", path.join(dir, "work"));
    fs.mkdirSync(path.join(dir, "home"));
    git(`clone -q origin.git home/app`);
    const before = git("rev-parse HEAD", path.join(dir, "home", "app"));
    fs.writeFileSync(path.join(dir, "work", file), "");
    git(`add ${file} && git -c user.email=t@t -c user.name=t commit -qm v2 && git push -q origin HEAD`, path.join(dir, "work"));
    return { before, head: () => git("rev-parse HEAD", path.join(dir, "home", "app")) };
  };
  const stubs = `install_node() { :; }; write_unit() { :; }; install_deps() { record install_deps; [ ! -f "$APP/broken" ]; }`;

  it("goes back to the previous commit when the install fails", () => {
    const dir = tmp();
    const app = behind(dir, "broken");
    const run = service(dir, `${stubs}\nupdate_friday`);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /installing it went wrong/);
    assert.match(run.stderr, /back on the version it ran before/);
    assert.equal(app.head(), app.before);
    assert.match(calls(dir), /^install_deps\ninstall_deps\nsystemctl restart friday$/m);
  });

  it("goes back when Friday doesn't stay running after the restart", () => {
    const dir = tmp();
    const app = behind(dir, "crash");
    const run = service(dir, `${stubs}\nupdate_friday`, { TEST_SETTLE: "1" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /didn't stay running/);
    assert.equal(app.head(), app.before);
  });

  it("keeps the new version when it installs and keeps running", () => {
    const dir = tmp();
    const app = behind(dir, "fine");
    const run = service(dir, `${stubs}\nupdate_friday`, { TEST_SETTLE: "1" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Updated to .*\(v2\)/);
    assert.notEqual(app.head(), app.before);
  });
});

// --- Settings, the systemd unit and the website's nginx site ----------------------------------------------------------

describe("linux-service.sh settings and units", () => {
  it("keeps .env and its temporary copy private to Friday's user", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "home", "app"), { recursive: true });
    const env = path.join(dir, "home", "app", ".env");
    fs.writeFileSync(env, "A=1\nB=2\n", { mode: 0o644 });
    fs.chmodSync(env, 0o644);
    const run = service(dir, `umask; set_env B 3`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "0077");
    assert.equal(fs.readFileSync(env, "utf8"), "A=1\nB=3\n");
    assert.equal(mode(env), 0o600);
    assert.match(calls(dir), /chown friday:friday .*\.env/);
  });

  it("sandboxes the service further, without what would break V8 or Claude Code", () => {
    const unit = service(tmp(), "service_unit").stdout;
    for (const line of [
      "ProtectKernelTunables=true",
      "ProtectKernelModules=true",
      "ProtectKernelLogs=true",
      "ProtectControlGroups=true",
      "LockPersonality=true",
      "RestrictSUIDSGID=true",
      "PrivateDevices=true",
      "ProtectProc=invisible",
      "UMask=0077",
      "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK",
      "MemoryMax=480M",
      "ProtectSystem=strict",
      "InaccessiblePaths=-/var/www",
    ]) {
      assert.ok(unit.split("\n").includes(line), line);
    }
    assert.doesNotMatch(unit, /^(MemoryDenyWriteExecute|SystemCallFilter)=/m);
  });

  it("reads WEB_PORT from .env", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "home", "app"), { recursive: true });
    assert.equal(service(dir, "web_port").stdout.trim(), "3210");
    fs.writeFileSync(path.join(dir, "home", "app", ".env"), "WEB_PORT=4321\n");
    assert.equal(service(dir, "web_port").stdout.trim(), "4321");
    fs.writeFileSync(path.join(dir, "home", "app", ".env"), "WEB_PORT=4321; rm -rf /\n");
    assert.notEqual(service(dir, "web_port").status, 0);
  });

  const site = (dir: string) => fs.readFileSync(path.join(dir, "nginx", "sites-available", "friday"), "utf8");
  const servers = (conf: string) => conf.split(/^server \{$/m).slice(1);
  const webDir = (port = "4321") => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "home", "app"), { recursive: true });
    fs.writeFileSync(path.join(dir, "home", "app", ".env"), `WEB_PORT=${port}\n`);
    fs.mkdirSync(path.join(dir, "nginx", "sites-available"), { recursive: true });
    fs.mkdirSync(path.join(dir, "nginx", "sites-enabled"), { recursive: true });
    return dir;
  };

  it("rewrites the site with HTTPS itself when a certificate exists, without running Certbot", () => {
    const dir = webDir();
    fs.mkdirSync(path.join(dir, "letsencrypt", "live", "example.org"), { recursive: true });
    fs.writeFileSync(path.join(dir, "letsencrypt", "live", "example.org", "fullchain.pem"), "");
    fs.writeFileSync(path.join(dir, "letsencrypt", "options-ssl-nginx.conf"), "");
    const run = service(dir, "web_setup example.org");
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(calls(dir), /certbot/);
    const [http, https] = servers(site(dir));
    assert.match(http, /listen 80;/);
    assert.match(http, /return 301 https:\/\/\$host\$request_uri;/);
    assert.doesNotMatch(http, /proxy_pass|admin/);
    assert.match(https, /listen 443 ssl;/);
    assert.match(https, /ssl_certificate .*\/live\/example\.org\/fullchain\.pem;/);
    assert.match(https, /include .*options-ssl-nginx\.conf;/);
    assert.match(https, /location = \/admin \{(?:(?!location)[\s\S])*proxy_pass http:\/\/127\.0\.0\.1:4321;/);
    assert.doesNotMatch(site(dir), /3210/);
    assert.match(calls(dir), /systemctl reload nginx/);
  });

  it("gets a certificate first on a new domain, and never serves /admin over HTTP when that fails", () => {
    const dir = webDir();
    fs.writeFileSync(path.join(dir, "certbot-fails"), "");
    const failed = service(dir, "web_setup example.org");
    assert.notEqual(failed.status, 0);
    assert.match(calls(dir), /certbot certonly --nginx --cert-name example\.org/);
    assert.equal(servers(site(dir)).length, 1);
    assert.doesNotMatch(site(dir), /proxy_pass|admin|privacy|oauth|listen 443/);

    // Certbot succeeds next time: the site moves to HTTPS.
    fs.rmSync(path.join(dir, "certbot-fails"));
    const ok = service(dir, `certbot() { record certbot "$@"; mkdir -p "$LETSENCRYPT/live/example.org"; touch "$LETSENCRYPT/live/example.org/fullchain.pem"; }\nweb_setup example.org`);
    assert.equal(ok.status, 0, ok.stderr);
    const [http, https] = servers(site(dir));
    assert.doesNotMatch(http, /proxy_pass/);
    assert.match(https, /location \^~ \/admin\/ \{(?:(?!location)[\s\S])*proxy_pass http:\/\/127\.0\.0\.1:4321;/);
  });
});

// --- Other ways to run Friday ---------------------------------------------------------------------------------------

describe("other ways to run Friday", () => {
  it("can run the macOS script the README tells people to run", () => {
    assert.ok(fs.statSync(path.join(ROOT, "scripts", "macos-service.sh")).mode & 0o100);
  });

  it("runs the Docker image as an unprivileged user, with the catalog, and stops it cleanly", () => {
    const docker = read("Dockerfile");
    assert.match(docker, /^USER node$/m);
    assert.match(docker, /^COPY catalog \.\/catalog$/m);
    assert.match(docker, /^CMD \["node", .*"--import", "tsx", "src\/index\.ts"\]$/m);
    const compose = read("docker-compose.yml");
    assert.match(compose, /stop_grace_period: 90s/);
    assert.match(compose, /mem_limit: 480m/);
  });
});
