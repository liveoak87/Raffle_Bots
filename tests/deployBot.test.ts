import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Exercise the actual Unraid shell script without SSH, real Docker or real bot credentials.
const script = readFileSync("scripts/rollout-bot.sh", "utf8");
const fixture = String.raw`
cd() { [[ "$1" == "/mnt/user/appdata/$name" ]]; }
flock() { [[ $scenario != locked ]]; }
sleep() { SECONDS=200; }
curl() { echo admin-health >> events; if [[ $scenario == admin ]]; then echo 503; else echo 200; fi; }
docker() {
  case "$1 $2" in
    'container inspect')
      case "$5:$4" in
        "$name:{{.Id}}") cat active ;;
        'old:{{.State.Status}}') echo running ;;
        'old:{{range .Mounts'*) echo "bind:$PWD/data" ;;
        'old:{{.Image}}') echo old-image ;;
        'old:{{.Name}}') cat old-name ;;
        'old:{{.Name}} {{.State.Status}}')
          if [[ $scenario == renamed ]]; then echo "/unrelated exited"; else echo "$(cat old-name) exited"; fi ;;
        'new:{{.Image}}') echo new-image ;;
        'new:{{.State.Running}}'|'raffle-telegram-api:{{.State.Running}}') echo true ;;
        'raffle-telegram-api:{{range'*) printf 'TELEGRAM_API_ID=1\nTELEGRAM_API_HASH=fake\n' ;;
        *'{{.State.Health.Status}}')
          if [[ $scenario == unhealthy ]]; then echo starting; else echo healthy; fi ;;
        *) echo "Unexpected inspect $*" >&2; return 1 ;;
      esac
      return 0 ;;
    'image inspect') echo new-image; return 0 ;;
  esac
  echo "$*" >> events
  case "$1" in
    create) echo new ;;
    rename)
      if [[ $2 == old ]]; then echo "/$3" > old-name; fi
      if [[ $3 == "$name" ]]; then echo "$2" > active; fi ;;
    exec) [[ $scenario != relay ]] ;;
    container) [[ "$*" == 'container rm old' && $scenario != cleanup ]] ;;
    image) [[ $scenario != tag ]] ;;
    stop|network|update|start) return 0 ;;
    *) return 1 ;;
  esac
}
`;

function run(target: "dev" | "production", scenario = "success", release = "a".repeat(40)) {
  const dir = mkdtempSync(join(tmpdir(), "raffle-rollout-"));
  try {
    mkdirSync(join(dir, "data"));
    mkdirSync(join(dir, "wheel-session"));
    for (const file of [".env", ".wheel.env", "wheel-session/bridge-private.pem", "data/raffle.db", "data/raffle.db-wal"]) {
      writeFileSync(join(dir, file), "fixture");
    }
    writeFileSync(join(dir, "active"), "old\n");
    writeFileSync(join(dir, "old-name"), "/raffle-bot\n");
    writeFileSync(join(dir, "events"), "");
    const result = spawnSync("bash", ["-s", "--", target, release], {
      input: fixture + script, cwd: dir, encoding: "utf8", timeout: 5000,
      env: { PATH: "/bin:/usr/bin", scenario },
    });
    if (result.error) throw result.error;
    const events = readFileSync(join(dir, "events"), "utf8");
    const active = readFileSync(join(dir, "active"), "utf8").trim();
    const backups = join(dir, "wheel-backups");
    if (events.includes("container rm")) {
      const [backup] = readdirSync(backups);
      expect(readdirSync(join(backups, backup)).sort()).toEqual(["raffle.db", "raffle.db-wal"]);
    }
    return { status: result.status, stderr: result.stderr, active, events };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each(["dev", "production"] as const)("promotes %s and removes only the captured predecessor", target => {
  const r = run(target);
  expect(r.status, r.stderr).toBe(0);
  expect(r.active).toBe("new");
  const prod = target === "production";
  expect(r.events.includes("-p 8788:8787")).toBe(prod);
  expect(r.events.includes("admin-health")).toBe(prod);
  expect(r.events).toContain("exec new node");
  expect(r.events).toContain(prod ? "old-image raffle-bot:previous" : "old-image raffle-wheel-dev:previous");
  expect(r.events.trim().split("\n").slice(-2)).toEqual([
    "image tag new-image " + (prod ? "raffle-bot:stable" : "raffle-bot-dev"),
    "container rm old",
  ]);
});

it.each(["unhealthy", "relay", "admin", "tag"])("restores the previous bot after a %s failure", scenario => {
  const r = run("production", scenario);
  expect(r.status).not.toBe(0);
  expect(r.active).toBe("old");
  expect(r.events).toMatch(/stop -t 45 new[\s\S]*start old/);
  expect(r.events).not.toContain("container rm");
});

it.each(["renamed", "cleanup"])("keeps the new bot running if cleanup fails (%s)", scenario => {
  const r = run("dev", scenario);
  expect(r.status).not.toBe(0);
  expect(r.active).toBe("new");
  expect(r.events).not.toContain("stop -t 45 new");
  expect(r.events.includes("container rm")).toBe(scenario === "cleanup");
});

it("never replaces containers during a preflight or competing deployment", () => {
  const check = run("production", "success", "--check");
  expect(check.status, check.stderr).toBe(0);
  expect(check.events).not.toMatch(/stop |rename |create |container rm/);
  const locked = run("dev", "locked");
  expect(locked.status).not.toBe(0);
  expect(locked.events).toBe("");
});
