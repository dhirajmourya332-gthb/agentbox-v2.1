"""The teams module's scripts and the Chromium launcher, against temp dirs (no real Chromium, no systemd).

  python3 setup/modules/teams/test/test_teams_module.py
install/disable need root: the test uses passwordless sudo and skips if there is none.
"""
import json, os, shutil, stat, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
MOD = os.path.join(HERE, "..")
LAUNCHER = os.path.join(MOD, "..", "display", "bin", "agentbox-chromium")
USER = subprocess.run(["id", "-un"], capture_output=True, text=True).stdout.strip()
HAVE_SUDO = subprocess.run(["sudo", "-n", "true"], capture_output=True).returncode == 0 or os.geteuid() == 0


def root(script, env):
    base = ["sudo", "-n", "env"] if os.geteuid() != 0 else ["env"]
    return subprocess.run(base + [f"{k}={v}" for k, v in env.items()] + ["bash", os.path.join(MOD, script)], capture_output=True, text=True)


@unittest.skipUnless(HAVE_SUDO, "needs root")
class Module(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="teams-mod-")
        os.chmod(self.tmp, 0o755)
        self.home = os.path.join(self.tmp, "home"); os.makedirs(self.home)
        self.env = {
            "AGENTBOX_USER": USER, "AGENTBOX_HOME": self.home, "AGENTBOX_SRC": self.tmp,
            "TEAMS_EXT_DIR": os.path.join(self.home, ".agentbox/teams-bridge-ext"),
            "TEAMS_SECRETS_DIR": os.path.join(self.tmp, "secrets"), "TEAMS_PORTAL_PORT": "7700",
            "TEAMS_BIN_DIR": os.path.join(self.tmp, "bin"), "TEAMS_SKIP_RESTART": "1",
        }
        os.makedirs(self.env["TEAMS_BIN_DIR"])
        self.ext = self.env["TEAMS_EXT_DIR"]
        self.secret = os.path.join(self.env["TEAMS_SECRETS_DIR"], "teams-bridge.secret")

    def tearDown(self):
        subprocess.run(["sudo", "-n", "rm", "-rf", self.tmp])

    def mode(self, p): return stat.S_IMODE(os.stat(p).st_mode)

    def test_install_writes_extension_secret_and_config(self):
        r = root("install.sh", self.env); self.assertEqual(r.returncode, 0, r.stderr)
        for f in ["manifest.json", "selectors.js", "content.js", "background.js", "config.json"]:
            self.assertTrue(os.path.isfile(os.path.join(self.ext, f)), f)
        self.assertEqual(self.mode(self.secret), 0o600)
        self.assertEqual(self.mode(os.path.join(self.ext, "config.json")), 0o600)
        secret = open(self.secret).read().strip()
        self.assertGreaterEqual(len(secret), 32)
        cfg = json.load(open(os.path.join(self.ext, "config.json")))
        self.assertEqual(cfg, {"url": "http://127.0.0.1:7700", "secret": secret})
        self.assertNotIn(secret, r.stdout + r.stderr)  # never printed
        self.assertTrue(os.access(os.path.join(self.env["TEAMS_BIN_DIR"], "agentbox-chromium"), os.X_OK))
        # re-run: same secret, still fine
        self.assertEqual(root("install.sh", self.env).returncode, 0)
        self.assertEqual(open(self.secret).read().strip(), secret)

    def test_configure_needs_the_extension_and_disable_removes_it_but_keeps_the_secret(self):
        self.assertNotEqual(root("configure.sh", self.env).returncode, 0)
        root("install.sh", self.env)
        self.assertEqual(root("configure.sh", self.env).returncode, 0)
        r = root("disable.sh", self.env); self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(self.ext))
        self.assertTrue(os.path.exists(self.secret))
        self.assertEqual(root("disable.sh", self.env).returncode, 0)  # idempotent

    def test_launcher_adds_the_extension_only_while_it_is_installed(self):
        chrome_dir = os.path.join(self.home, ".cache/ms-playwright/chromium-1/chrome-linux")
        os.makedirs(chrome_dir)
        fake = os.path.join(chrome_dir, "chrome")
        open(fake, "w").write('#!/bin/sh\nprintf "%s\\n" "$@"\n'); os.chmod(fake, 0o755)
        env = {**os.environ, "HOME": self.home, "AGENTBOX_TEAMS_EXT": self.ext}
        run = lambda: subprocess.run(["bash", LAUNCHER], env=env, capture_output=True, text=True).stdout.split("\n")
        off = run()
        self.assertFalse(any(a.startswith("--load-extension") for a in off))
        self.assertIn(f"--user-data-dir={self.home}/.agentbox/chrome-profile", off)
        root("install.sh", self.env)
        on = run()
        self.assertIn(f"--load-extension={self.ext}", on)
        for flag in ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"]:
            self.assertIn(flag, on)
        self.assertEqual([a for a in on if a not in off], [f"--load-extension={self.ext}", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"])
        root("disable.sh", self.env)
        self.assertEqual(run(), off)

    def test_verify_fails_when_not_installed(self):
        r = subprocess.run(["bash", os.path.join(MOD, "verify.sh")], env={**os.environ, **self.env}, capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)


    def test_install_stamps_a_build_id_and_deploy_stages_the_next_build_keeping_config(self):
        self.assertEqual(root("install.sh", self.env).returncode, 0)
        man = lambda d: json.load(open(os.path.join(d, "manifest.json")))
        build = man(self.ext)["version_name"]
        self.assertRegex(build, r"^[0-9a-f]{12}$")
        # a source tree with a changed extension, as `agentbox update` has it
        src = os.path.join(self.tmp, "newsrc"); shutil.copytree(os.path.join(MOD, ".."), os.path.join(src, "setup", "modules"))
        open(os.path.join(src, "setup/modules/teams/extension/background.js"), "a").write("\n// a new build\n")
        cfg_before = open(os.path.join(self.ext, "config.json")).read()
        def deploy():
            script = f'. "{os.path.join(HERE, "../../../lib/deploy-app.sh")}"; agentbox() {{ echo true; }}; SRC="{src}" AGENT_USER={USER}; sync_teams_extension'
            base = ["sudo", "-n", "env"] if os.geteuid() != 0 else ["env"]
            return subprocess.run(base + [f"{k}={v}" for k, v in self.env.items()] + ["bash", "-c", script], capture_output=True, text=True)
        nxt = self.ext + ".next"
        r = deploy(); self.assertEqual(r.returncode, 0, r.stderr)
        new = man(nxt)["version_name"]
        self.assertNotEqual(new, build)
        self.assertIn(f"extension {new} staged; it loads when the shared Chromium restarts (sudo systemctl restart agentbox-chromium)", r.stdout)
        self.assertEqual(man(self.ext)["version_name"], build, "the running extension is untouched")
        self.assertNotIn("a new build", open(os.path.join(self.ext, "background.js")).read())
        self.assertIn("a new build", open(os.path.join(nxt, "background.js")).read())
        self.assertEqual(open(os.path.join(nxt, "config.json")).read(), cfg_before, "config.json is copied in")
        self.assertEqual(self.mode(os.path.join(nxt, "config.json")), 0o600)
        self.assertFalse(any(os.path.exists(self.ext + x) for x in (".new", ".old", ".next.tmp")))
        r = deploy(); self.assertEqual(r.returncode, 0, r.stderr); self.assertEqual(man(nxt)["version_name"], new)  # again: still staged
        # a source identical to the running build: nothing staged
        shutil.rmtree(nxt)
        src2 = os.path.join(self.tmp, "oldsrc"); shutil.copytree(os.path.join(MOD, ".."), os.path.join(src2, "setup", "modules"))
        src = src2
        r = deploy(); self.assertIn("is current", r.stdout); self.assertFalse(os.path.exists(nxt))

    def test_launcher_moves_a_staged_build_into_place_before_chromium_starts(self):
        chrome_dir = os.path.join(self.home, ".cache/ms-playwright/chromium-1/chrome-linux")
        os.makedirs(chrome_dir)
        fake = os.path.join(chrome_dir, "chrome")
        open(fake, "w").write('#!/bin/sh\nprintf "%s\\n" "$@"\n'); os.chmod(fake, 0o755)
        prof = os.path.join(self.home, "profile"); sw = os.path.join(prof, "Default", "Service Worker")
        for d in ("ScriptCache", "Database", "CacheStorage"): os.makedirs(os.path.join(sw, d)); open(os.path.join(sw, d, "f"), "w").write("x")
        open(os.path.join(prof, "Default", "Cookies"), "w").write("login")
        env = {**os.environ, "HOME": self.home, "AGENTBOX_TEAMS_EXT": self.ext, "AGENTBOX_CHROME_PROFILE": prof}
        run = lambda: subprocess.run(["bash", LAUNCHER], env=env, capture_output=True, text=True)
        root("install.sh", self.env)
        before = {f: open(os.path.join(self.ext, f)).read() for f in os.listdir(self.ext)}
        r = run(); self.assertIn(f"--load-extension={self.ext}", r.stdout.split("\n"))
        self.assertEqual({f: open(os.path.join(self.ext, f)).read() for f in os.listdir(self.ext)}, before, "no .next: nothing changes")
        self.assertTrue(os.path.exists(os.path.join(sw, "ScriptCache", "f")), "no swap: the worker cache stays")
        # stage a different build (with config.json inside), as deploy-app.sh does
        nxt = self.ext + ".next"; shutil.copytree(self.ext, nxt)
        open(os.path.join(nxt, "background.js"), "a").write("\n// staged\n")
        r = run(); self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(nxt)); self.assertFalse(os.path.exists(self.ext + ".old"))
        self.assertIn("// staged", open(os.path.join(self.ext, "background.js")).read())
        self.assertEqual(open(os.path.join(self.ext, "config.json")).read(), before["config.json"], "config.json is kept")
        self.assertIn(f"--load-extension={self.ext}", r.stdout.split("\n"))
        # the swap evicted the cached workers (so the new background.js runs), and nothing else
        self.assertFalse(os.path.exists(os.path.join(sw, "ScriptCache"))); self.assertFalse(os.path.exists(os.path.join(sw, "Database")))
        self.assertTrue(os.path.exists(os.path.join(sw, "CacheStorage", "f"))); self.assertTrue(os.path.exists(os.path.join(prof, "Default", "Cookies")))
        self.assertIn(f"--user-data-dir={prof}", r.stdout.split("\n"))
        # a leftover .next without config.json is not moved in
        shutil.copytree(self.ext, nxt); os.remove(os.path.join(nxt, "config.json")); open(os.path.join(nxt, "background.js"), "a").write("//x")
        run(); self.assertTrue(os.path.exists(nxt)); self.assertNotIn("//x", open(os.path.join(self.ext, "background.js")).read())


if __name__ == "__main__":
    unittest.main()
