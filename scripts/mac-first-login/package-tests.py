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
FIXTURE = pkg.OUT.parent / "pkg-fixture"


def xml():
    agent = f'<bundle id="{pkg.ID}.agent"/>'
    return (f'<pkg-info identifier="{pkg.ID}" install-location="/Library" relocatable="false" '
            f'auth="root" version="{pkg.VERSION}" postinstall-action="none" format-version="2">'
            f'<payload numberOfFiles="15" installKBytes="10"/>'
            f'<bundle path="./{pkg.APP}" id="{pkg.ID}.agent" CFBundleShortVersionString="{pkg.VERSION}" '
            f'CFBundleVersion="{pkg.BUILD}"/><bundle-version>{agent}</bundle-version>'
            f'<upgrade-bundle>{agent}</upgrade-bundle><update-bundle/><atomic-update-bundle/>'
            f'<strict-identifier>{agent}</strict-identifier><relocate/></pkg-info>')


def details(role, team="GOODTEAM01"):
    return (f"Identifier={pkg.ID}.{role}\nCodeDirectory v=20500 size=500 flags=0x10000(runtime)\n"
            f"Authority=Apple Development: Fixture Only\nTeamIdentifier={team}\n")


def bom_text():
    return "".join(f"{'.' if path == '.' else './'+path}\t{mode:o}\t0\t0\n"
                   for path, mode in pkg.MODES.items())


class Policy(unittest.TestCase):
    def test_jobs(self):
        data = pkg.jobs("desktop-owner_1")
        self.assertEqual(set(data), {pkg.LA, pkg.LD})
        expected_agent = dict(Label=pkg.ID+".agent", ProgramArguments=["/Library/"+pkg.AGENT],
                              LimitLoadToSessionType="LoginWindow", RunAtLoad=True, Umask=63)
        expected_broker = dict(Label=pkg.ID+".broker", ProgramArguments=["/Library/"+pkg.BROKER],
                               UserName="desktop-owner_1", MachServices={pkg.ID+".ipc":True}, Umask=63)
        self.assertEqual(plistlib.loads(data[pkg.LA]), expected_agent)
        self.assertEqual(plistlib.loads(data[pkg.LD]), expected_broker)
        info = plistlib.loads((pkg.HERE / "agent-info.plist").read_bytes())
        self.assertEqual(info["CFBundleExecutable"], Path(pkg.AGENT).name)
        self.assertEqual(info["CFBundleIdentifier"], pkg.ID+".agent")
        self.assertEqual(info["CFBundleShortVersionString"], pkg.VERSION)
        self.assertIs(info["LSUIElement"], True)

    def test_unsafe_accounts(self):
        for value in ["root", "Root", "nobody", "daemon", "wheel", "guest", "_server", "uid0/",
                      "0", "501", "test.name", "", "x"*33, "中文", "path/../x", "x\n", "--system",
                      "user$(x)", None, True, 501]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                pkg.jobs(value)

    def test_metadata(self):
        good = xml()
        pkg.verify_metadata(good)
        for old, new in [("/Library", "/tmp"), ('auth="root"', 'auth="none"'),
                         ("false", "true"), ("<relocate/>", "<scripts/>"),
                         ("<relocate/>", "<relocate><bundle/></relocate>"),
                         (pkg.APP, "../Other.app"), ("</pkg-info>", "<scripts/></pkg-info>"),
                         ("<strict-identifier>", "<strict-identifier><extra/>")]:
            with self.subTest(new=new), self.assertRaises(ValueError):
                pkg.verify_metadata(good.replace(old, new))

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
        # Stub every filesystem operation, including every path under /Library.
        with patch.object(pkg, "check_node") as node, patch.object(pkg, "run") as run:
            run.return_value.stdout = b"normal entry\n"
            with patch("builtins.print"):
                pkg.check_target()
            self.assertEqual(node.call_count, len(pkg.MODES))
            self.assertTrue(all(call.args[:2] == ("/bin/ls", "-ldne") for call in run.call_args_list))
            run.return_value.stdout += b"unexpected ACL\n"
            with self.assertRaises(ValueError):
                pkg.check_target()
            node.side_effect = ValueError("unsafe path")
            with self.assertRaises(ValueError):
                pkg.check_target()

    def test_reject_wrong_signer_flags_and_identifier(self):
        good = details("agent")
        self.assertEqual(pkg.signed_identity(good, pkg.ID+".agent"), "GOODTEAM01")
        for old, new in [("Development", "Distribution"), ("0x10000", "0x0"),
                         ("GOODTEAM01", "not set"), ("agent", "broker"), ("Authority=", "Signature=adhoc")]:
            with self.assertRaises(ValueError):
                pkg.signed_identity(good.replace(old, new), pkg.ID+".agent")

    def test_signature_verification_commands(self):
        broker_team, entitlements = "GOODTEAM01", b""
        marker = b"  sectname __cgpreloginapp\n    segname __CGPreLoginApp\n"
        roles = {pkg.AGENT: marker, pkg.BROKER: b""}
        checks = []
        def command(tool, *args):
            if tool == "/usr/bin/lipo":
                return subprocess.CompletedProcess(args, 0, b"arm64\n")
            if tool == "/usr/bin/otool":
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
            return subprocess.CompletedProcess(args, 0, entitlements, result.encode())
        with patch.object(pkg, "run", command):
            pkg.verify_signatures(FIXTURE)
            self.assertEqual(len(checks), 2)
            for args in checks:
                self.assertIn("--strict", args)
                self.assertIn("anchor apple generic", args[-2])
                self.assertIn('subject.OU] = "GOODTEAM01"', args[-2])
                self.assertIn('subject.CN] = "Apple Development: "*', args[-2])
            for agent, broker in [(b"", b""), (marker*2, b""), (marker, marker),
                                  (marker.replace(b"__CGPreLoginApp", b"__DATA"), b"")]:
                roles[pkg.AGENT], roles[pkg.BROKER] = agent, broker
                with self.assertRaises(ValueError):
                    pkg.verify_signatures(FIXTURE)
            roles[pkg.AGENT], roles[pkg.BROKER] = marker, b""
            broker_team = "OTHERTEAM2"
            with self.assertRaises(ValueError):
                pkg.verify_signatures(FIXTURE)
            broker_team, entitlements = "GOODTEAM01", plistlib.dumps({"com.apple.security.get-task-allow": True})
            with self.assertRaises(ValueError):
                pkg.verify_signatures(FIXTURE)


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
        self.data = pkg.jobs("fixture")
        for path in (pkg.AGENT, pkg.BROKER, pkg.SEAL):
            self.data[path] = b"Not an executable. Test input only.\n"
        self.data[pkg.INFO] = (pkg.HERE / "agent-info.plist").read_bytes()
        pkg.stage(self.tree, self.data)
        (self.expanded / "PackageInfo").write_text(xml())
        manifest = self.base / "bom.txt"
        manifest.write_text("".join(
            f"{'.' if name == '.' else './'+name}\t{mode:o}\t0/0" +
            (f"\t{len(self.data[name])}\t0" if name in self.data else "") + "\n"
            for name, mode in pkg.MODES.items()))
        pkg.run("/usr/bin/mkbom", "-i", manifest, self.expanded / "Bom")

    def verify_without_signatures(self):
        with patch.object(pkg, "verify_signatures") as checker:
            pkg.verify_expanded(self.expanded, self.data)
            checker.assert_called_once_with(self.tree)

    def test_inert_files_cannot_be_packaged(self):
        self.verify_without_signatures()
        for name, mode in pkg.MODES.items():
            self.assertEqual((self.tree / name).lstat().st_mode, mode)
        with self.assertRaises(ValueError):
            pkg.verify_expanded(self.expanded, self.data)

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
