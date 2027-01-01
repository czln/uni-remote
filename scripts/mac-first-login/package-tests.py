"""Inert staged trees only. No service packages, signatures, installs or account lookups."""
import importlib.util
import os
from pathlib import Path
import plistlib
import stat
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("first_package", Path(__file__).with_name("verify-package.py"))
pkg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pkg)
FIXTURE = pkg.REPO / "work/pkg-fixture"
PINS = ("GOODTEAM01", bytes(range(20)), b"b"*20)


def xml(desktop=False):
    root, identifier, version = (("/Applications", pkg.DESKTOP, pkg.APP_VERSION) if desktop else
                                 ("/Library", pkg.ID, pkg.VERSION))
    ref = f'<bundle id="{identifier}"/>' if desktop else ""
    component = (f'<bundle path="./{pkg.APP}" id="{identifier}" CFBundleShortVersionString="{version}" '
                 f'CFBundleVersion="{version}"/>') if desktop else ""
    return (f'<pkg-info identifier="{identifier}" install-location="{root}" relocatable="false" '
            f'auth="root" version="{version}" postinstall-action="none" format-version="2">'
            f'<payload numberOfFiles="15" installKBytes="10"/>{component}'
            f'<bundle-version>{ref}</bundle-version><upgrade-bundle>{ref}</upgrade-bundle>'
            f'<update-bundle/><atomic-update-bundle/><strict-identifier>{ref}</strict-identifier>'
            f'<relocate/></pkg-info>')


def details(role, team="GOODTEAM01"):
    identifier = pkg.DESKTOP if role == "agent" else pkg.ID + ".broker"
    digest = PINS[1] if role == "agent" else PINS[2]
    return (f"Identifier={identifier}\nCodeDirectory v=20500 size=500 flags=0x10000(runtime)\n"
            f"Authority=Apple Development: Fixture Only\nTeamIdentifier={team}\nCDHash={digest.hex()}\n")


def bom_text():
    return "".join(f"{'.' if path == '.' else './'+path}\t{mode:o}\t0\t0\n"
                   for path, mode in pkg.MODES.items())


class Policy(unittest.TestCase):
    def test_jobs(self):
        data = pkg.jobs("desktop-owner_1", *PINS)
        self.assertEqual(set(data), {pkg.LA, pkg.LD})
        agent = plistlib.loads(data[pkg.LA])
        broker = plistlib.loads(data[pkg.LD])
        self.assertEqual(agent.pop("SpawnConstraint"), {
            "team-identifier": PINS[0], "signing-identifier": pkg.DESKTOP, "cdhash": PINS[1]})
        self.assertEqual(broker.pop("SpawnConstraint"), {
            "team-identifier": PINS[0], "signing-identifier": pkg.ID+".broker", "cdhash": PINS[2]})
        self.assertEqual(agent, dict(Label=pkg.ID+".agent",
            ProgramArguments=["/Applications/Uni Remote.app/Contents/MacOS/Uni Remote","--uni-login-window"],
            LimitLoadToSessionType="LoginWindow", RunAtLoad=True, Umask=63, AssociatedBundleIdentifiers=pkg.DESKTOP))
        env=broker.pop("EnvironmentVariables")
        self.assertEqual(set(env), {"UNI_FIRST_LOGIN_INSTALL"})
        self.assertRegex(env["UNI_FIRST_LOGIN_INSTALL"], "^[0-9a-f]{32}$")
        self.assertNotEqual(env, plistlib.loads(pkg.jobs("desktop-owner_1", *PINS)[pkg.LD])["EnvironmentVariables"])
        self.assertEqual(broker, dict(Label=pkg.ID+".broker", ProgramArguments=["/Library/"+pkg.BROKER],
            UserName="desktop-owner_1", MachServices={pkg.ID+".ipc":True}, Umask=63,
            AssociatedBundleIdentifiers=pkg.DESKTOP))
        self.assertEqual(set(pkg.FILES), {pkg.LA, pkg.LD, pkg.BROKER})

    def test_malformed_pins(self):
        for value in ["", "0"*31, "z"*32, "a"*33, True, {}, 1]:
            with self.assertRaises(ValueError):
                pkg.jobs("tester", *PINS, installation=value)
        for pins in [("", *PINS[1:]), (PINS[0], b"", PINS[2]), (PINS[0], PINS[1], PINS[1]),
                     (PINS[0], "a"*20, PINS[2]), (PINS[0], PINS[1], b"c"*19)]:
            with self.assertRaises(ValueError):
                pkg.jobs("tester", *pins)

    def test_unsafe_accounts(self):
        for value in ["root", "Root", "nobody", "daemon", "wheel", "guest", "_server", "uid0/",
                      "0", "501", "test.name", "", "x"*33, "中文", "path/../x", "x\n", "--system",
                      "user$(x)", None, True, 501]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                pkg.jobs(value, *PINS)

    def test_metadata(self):
        good = xml(True)
        pkg.verify_metadata(good, True)
        pkg.verify_metadata(xml())
        with self.assertRaises(ValueError):
            pkg.verify_metadata(good)
        with self.assertRaises(ValueError):
            pkg.verify_metadata(xml(), True)
        for old, new in [("/Applications", "/tmp"), ('auth="root"', 'auth="none"'),
                         ("false", "true"), ("<relocate/>", "<scripts/>"),
                         ("<relocate/>", "<relocate><bundle/></relocate>"),
                         (pkg.APP, "../Other.app"), ("</pkg-info>", "<scripts/></pkg-info>"),
                         ("<strict-identifier>", "<strict-identifier><extra/>")]:
            with self.subTest(new=new), self.assertRaises(ValueError):
                pkg.verify_metadata(good.replace(old, new), True)

    def test_bom(self):
        good = bom_text()
        pkg.verify_bom(good)
        pkg.verify_bom(good+"./._LaunchAgents\t40755\t0\t0\n")
        for bad in [good + good, good.replace("100644", "100664"), good.replace("100755", "104755"),
                    good.replace("100755", "120777"), good.replace("\t0\t0", "\t501\t0"),
                    good.replace("LaunchAgents", "../LaunchAgents"), good.replace("./", "/"),
                    good.replace("./", ".//"), good.split("\n", 1)[1],
                    good+"./._unrelated\t100644\t0\t0\n"]:
            with self.assertRaises(ValueError):
                pkg.verify_bom(bad)

    def test_target_is_read_only_and_fails_closed(self):
        # No calls to the installed application, TCC or launchd.
        import types
        account = "fixture"
        jobs = pkg.jobs(account, *PINS)
        parent = types.SimpleNamespace(st_uid=0, st_gid=80, st_mode=0o40775)
        def read(path):
            return jobs[str(path.relative_to("/Library"))]
        with patch.object(pkg, "check_node") as node, patch.object(pkg, "check_acl") as acl, \
             patch.object(Path, "lstat", return_value=parent), patch.object(Path, "read_bytes", read), \
             patch.object(pkg, "verify_signatures", return_value=PINS), \
             patch("pwd.getpwuid", return_value=types.SimpleNamespace(pw_name=account)):
            with patch("builtins.print"):
                pkg.check_target()
            self.assertEqual(node.call_count, len(pkg.MODES)+7)
            self.assertEqual(acl.call_count, node.call_count+1)
            acl.assert_any_call(Path("/Applications"), parent)
            jobs[pkg.LD] = pkg.jobs("another", *PINS)[pkg.LD]
            with self.assertRaises(ValueError):
                pkg.check_target()
            jobs.update(pkg.jobs(account, *PINS))
            acl.side_effect = ValueError("unexpected ACL")
            with self.assertRaises(ValueError):
                pkg.check_target()
            acl.side_effect = None
            node.side_effect = ValueError("unsafe path")
            with self.assertRaises(ValueError):
                pkg.check_target()

    def test_target_acl_matches_native_deny_only_policy(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp).resolve() / "fixture"
            path.write_bytes(b"inert")
            original = path.lstat()
            pkg.check_acl(path, original)
            try:
                pkg.run("/bin/chmod", "+a", "everyone deny delete", path)
                pkg.check_acl(path, path.lstat())
                pkg.run("/bin/chmod", "+a", "everyone allow read", path)
                with self.assertRaises(ValueError):
                    pkg.check_acl(path, path.lstat())
                pkg.run("/bin/chmod", "-N", path)
                pkg.run("/bin/chmod", "+a", "everyone allow read", path)
                with self.assertRaises(ValueError):
                    pkg.check_acl(path, path.lstat())
            finally:
                pkg.run("/bin/chmod", "-N", path)
            other = path.with_name("other")
            other.write_bytes(b"inert")
            with self.assertRaises(ValueError):
                pkg.check_acl(other, original)
            self.assertFalse(pkg.no_additional_grants(-1))

    def test_distribution_is_fixed(self):
        extra = (f'<pkg-ref id="{pkg.DESKTOP}"><bundle-version><bundle id="{pkg.DESKTOP}" '
                 f'path="{pkg.APP}" CFBundleVersion="{pkg.APP_VERSION}" '
                 f'CFBundleShortVersionString="{pkg.APP_VERSION}"/></bundle-version></pkg-ref>'
                 f'<pkg-ref id="{pkg.ID}"><bundle-version/></pkg-ref></installer-gui-script>')
        good = pkg.distribution().decode().replace("</installer-gui-script>", extra)
        pkg.verify_distribution(good)
        for key, wrong in [("#Desktop.pkg","#Other.pkg"), ("#Service.pkg","file:///other"),
                           ("14.4","12.0"), ("arm64","x86_64"), ("</choice>", "<script/></choice>")]:
            with self.assertRaises(ValueError):
                pkg.verify_distribution(good.replace(key,wrong))

    def test_reject_wrong_signer_flags_and_identifier(self):
        good = details("agent")
        self.assertEqual(pkg.signed_identity(good, pkg.DESKTOP), "GOODTEAM01")
        for old, new in [("Development", "Distribution"), ("0x10000", "0x0"),
                         ("GOODTEAM01", "not set"), ("desktop", "broker"), ("Authority=", "Signature=adhoc")]:
            with self.assertRaises(ValueError):
                pkg.signed_identity(good.replace(old, new), pkg.DESKTOP)

    def test_signature_verification_commands(self):
        broker_team, entitlements = "GOODTEAM01", b""
        main_ent = plistlib.dumps({pkg.JIT:True})
        link = b"/usr/lib/libc++.1.dylib"
        marker = b"  sectname __cgpreloginapp\n    segname __CGPreLoginApp\n"
        roles = {pkg.AGENT: marker, pkg.BROKER: b""}
        checks = []
        def command(tool, *args):
            if tool == "/usr/bin/lipo":
                return subprocess.CompletedProcess(args, 0, b"arm64\n")
            if tool == "/usr/bin/otool":
                if args[0] == "-L":
                    return subprocess.CompletedProcess(args, 0, b"executable:\n\t"+link+b"\n")
                self.assertEqual(args[0], "-l")
                return subprocess.CompletedProcess(args, 0, b"  sectname __text\n    segname __TEXT\n" +
                                                   roles[str(args[1].relative_to(FIXTURE))])
            self.assertEqual(tool, "/usr/bin/codesign")
            if "--verify" in args:
                checks.append(args)
                return subprocess.CompletedProcess(args, 0)
            self.assertIn("-dvvv", args)
            role = "agent" if str(args[-1]).endswith(".app") else "broker"
            result = details(role, broker_team if role == "broker" else "GOODTEAM01")
            return subprocess.CompletedProcess(args, 0, main_ent if role=="agent" else entitlements, result.encode())
        with patch.object(pkg, "run", command):
            pkg.verify_signatures(FIXTURE,FIXTURE)
            self.assertEqual(len(checks), 2)
            self.assertIn(PINS[1].hex(), checks[0][-2])
            self.assertIn(PINS[2].hex(), checks[1][-2])
            for args in checks:
                self.assertIn("--strict", args)
                self.assertIn("anchor apple generic", args[-2])
                self.assertIn('subject.OU] = "GOODTEAM01"', args[-2])
                self.assertIn('subject.CN] = "Apple Development: "*', args[-2])
            for agent, broker in [(b"", b""), (marker*2, b""), (marker, marker),
                                  (marker.replace(b"__CGPreLoginApp", b"__DATA"), b"")]:
                roles[pkg.AGENT], roles[pkg.BROKER] = agent, broker
                with self.assertRaises(ValueError):
                    pkg.verify_signatures(FIXTURE,FIXTURE)
            roles[pkg.AGENT], roles[pkg.BROKER] = marker, b""
            broker_team = "OTHERTEAM2"
            with self.assertRaises(ValueError):
                pkg.verify_signatures(FIXTURE,FIXTURE)
            broker_team, entitlements = "GOODTEAM01", plistlib.dumps({"com.apple.security.get-task-allow": True})
            with self.assertRaises(ValueError):
                pkg.verify_signatures(FIXTURE,FIXTURE)

            entitlements = b""
            link = b"@rpath/Electron Framework.framework/Electron Framework"
            with self.assertRaises(ValueError):
                pkg.verify_signatures(FIXTURE,FIXTURE)
            link = b"/usr/lib/libc++.1.dylib"
            for wrong in [{}, {pkg.JIT:1}, {pkg.JIT:True,"com.apple.security.cs.disable-library-validation":True}]:
                main_ent = plistlib.dumps(wrong)
                with self.assertRaises(ValueError):
                    pkg.verify_signatures(FIXTURE,FIXTURE)


class Desktop(unittest.TestCase):
    def setUp(self):
        FIXTURE.mkdir(mode=0o700, exist_ok=True)
        pkg.check_node(FIXTURE, True, os.getuid())
        tmp = TemporaryDirectory(dir=FIXTURE)
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "source"
        for name in (pkg.AGENT, pkg.CONTENTS+"/Frameworks/UniVideo.dylib",
                     pkg.CONTENTS+"/Helpers/UniDisplayMode", pkg.INFO, pkg.SEAL):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"Fixture only")
            path.chmod(0o600 if name in (pkg.INFO, pkg.SEAL) else 0o700)
        (self.root / pkg.INFO).write_bytes(plistlib.dumps(dict(
            CFBundleIdentifier=pkg.DESKTOP, CFBundleExecutable="Uni Remote",
            CFBundleShortVersionString=pkg.APP_VERSION, CFBundleVersion=pkg.APP_VERSION)))
        for name, dest in pkg.framework_links().items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            (path.parent / dest.replace("Versions/Current/", "Versions/A/")).mkdir(parents=True, exist_ok=True)
            path.symlink_to(dest)

    def test_round_trip_manifest_and_program_modes(self):
        target = self.base / "staged"
        modes, digests = pkg.app_tree(self.root, target)
        self.assertEqual(pkg.app_tree(target), (modes, digests))
        self.assertEqual(modes[pkg.AGENT], 0o100755)
        self.assertEqual(modes[pkg.INFO], 0o100644)
        self.assertEqual({k for k, v in modes.items() if stat.S_ISLNK(v)}, set(pkg.framework_links()))
        for name, dest in pkg.framework_links().items():
            self.assertEqual(os.readlink(target / name), dest)
        (target / pkg.SEAL).write_bytes(b"changed")
        self.assertNotEqual(pkg.app_tree(target)[1], digests)
        (target / pkg.AGENT).chmod(0o644)
        with self.assertRaises(ValueError):
            pkg.app_tree(target)

    def test_reject_unlisted_links_changed_framework_and_foreign_version(self):
        unexpected = self.root / pkg.CONTENTS / "MacOS/extra"
        unexpected.symlink_to(self.root / pkg.AGENT)
        with self.assertRaises(ValueError):
            pkg.app_tree(self.root, self.base / "unlisted")
        unexpected.unlink()
        name, dest = next(iter(pkg.framework_links().items()))
        link = self.root / name
        link.unlink()
        with self.assertRaises(ValueError):
            pkg.app_tree(self.root, self.base / "missing")
        link.symlink_to("../../outside")
        with self.assertRaises(ValueError):
            pkg.app_tree(self.root, self.base / "redirected")
        link.unlink()
        link.symlink_to(dest)
        info = self.root / pkg.INFO
        content = plistlib.loads(info.read_bytes())
        content["CFBundleVersion"] = "0.0.1"
        info.write_bytes(plistlib.dumps(content))
        with self.assertRaises(ValueError):
            pkg.app_tree(self.root, self.base / "other-version")


class Expanded(unittest.TestCase):
    def setUp(self):
        FIXTURE.mkdir(mode=0o700, exist_ok=True)
        pkg.check_node(FIXTURE, True, os.getuid())
        tmp = TemporaryDirectory(dir=FIXTURE)
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.expanded = self.base / "expanded"
        self.expanded.mkdir()
        self.tree = self.expanded / "Payload"
        self.data = pkg.jobs("fixture", *PINS)
        self.data[pkg.BROKER] = b"Not an executable. Test input only.\n"
        pkg.stage(self.tree, self.data)
        (self.expanded / "PackageInfo").write_text(xml())
        manifest = self.base / "bom.txt"
        manifest.write_text("".join(
            f"{'.' if name == '.' else './'+name}\t{mode:o}\t0/0" +
            (f"\t{len(self.data[name])}\t0" if name in self.data else "") + "\n"
            for name, mode in pkg.MODES.items()))
        pkg.run("/usr/bin/mkbom", "-i", manifest, self.expanded / "Bom")

    def verify_without_signatures(self):
        self.assertEqual(pkg.verify_expanded(self.expanded, self.data), self.tree)

    def test_inert_files_cannot_be_packaged(self):
        self.verify_without_signatures()
        for name, mode in pkg.MODES.items():
            self.assertEqual((self.tree / name).lstat().st_mode, mode)
        with self.assertRaises(ValueError):
            pkg.verify_signatures(self.tree,self.tree)

    def test_reject_changed_permissions_links_and_layout(self):
        path = self.tree / pkg.LD
        for attack in ("extra", "write", "wrong-mode", "hardlink", "symlink", "parent", "bad-account", "aqua"):
            with self.subTest(attack=attack):
                original = self.tree / (pkg.LA if attack == "aqua" else pkg.LD)
                backup = self.base / "backup"
                if attack == "extra":
                    extra = self.expanded / "Scripts"
                    extra.mkdir()
                elif attack in ("write", "wrong-mode"):
                    original.chmod(0o664 if attack=="write" else 0o755)
                elif attack == "hardlink":
                    os.link(original, backup)
                elif attack == "symlink":
                    original.rename(backup)
                    original.symlink_to(backup)
                elif attack == "parent":
                    original.parent.rename(backup)
                    original.parent.symlink_to(backup)
                else:
                    data = plistlib.loads(self.data[str(original.relative_to(self.tree))])
                    if attack == "bad-account":
                        data["UserName"] = "root"
                    else:
                        data["LimitLoadToSessionType"] = "Aqua"
                    original.write_bytes(plistlib.dumps(data))
                with self.assertRaises(ValueError):
                    self.verify_without_signatures()
                if attack == "extra":
                    extra.rmdir()
                elif attack in ("write", "wrong-mode"):
                    original.chmod(stat.S_IMODE(pkg.MODES[pkg.LD]))
                elif attack == "hardlink":
                    backup.unlink()
                elif attack == "symlink":
                    original.unlink()
                    backup.rename(original)
                elif attack == "parent":
                    original.parent.unlink()
                    backup.rename(original.parent)
                else:
                    original.write_bytes(self.data[str(original.relative_to(self.tree))])
        self.assertEqual(path.read_bytes(), self.data[pkg.LD])

    def test_broker_limit_matches_setup(self):
        target = self.tree / pkg.BROKER
        with target.open("wb") as out:
            out.truncate(4 * 1024**2)
        self.assertEqual(len(pkg.read_source(target)), 4 * 1024**2)
        with target.open("ab") as out:
            out.write(b"x")
        with self.assertRaises(ValueError):
            pkg.read_source(target)

    def test_reject_symlinked_or_writable_sources(self):
        target = self.tree / pkg.BROKER
        self.assertEqual(pkg.read_source(target), self.data[pkg.BROKER])
        link = self.base / "link"
        link.symlink_to(target.parent)
        with self.assertRaises(OSError):
            pkg.read_source(link / target.name)
        target.chmod(0o777)
        with self.assertRaises(ValueError):
            pkg.read_source(target)


if __name__ == "__main__":
    unittest.main()
