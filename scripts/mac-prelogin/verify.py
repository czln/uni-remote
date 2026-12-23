"""Offline allowlist checks for the package produced by build.sh, never installs it."""
from pathlib import Path
import plistlib
from subprocess import check_output
import sys
from xml.etree import ElementTree

LABEL = "local.uniremote.readiness"
AGENT = f"LaunchAgents/{LABEL}.plist"
HELPER = f"PrivilegedHelperTools/{LABEL}"
TOOL = HELPER + "/SessionReadiness"
LAYOUT = {
    ".": "40755",
    "LaunchAgents": "40755",
    AGENT: "100644",
    "PrivilegedHelperTools": "41755",
    HELPER: "40755",
    TOOL: "100755",
}
PLIST = {
    "Label": LABEL,
    "ProgramArguments": ["/Library/" + TOOL],
    "LimitLoadToSessionType": "LoginWindow",
    "RunAtLoad": True,
    "KeepAlive": False,
    "Umask": 0o077,
}

def require(value, message):
    if not value:
        raise ValueError(message)


def verify(expanded, root):
    require({p.name for p in expanded.iterdir()} == {"Bom", "Payload", "PackageInfo"}, "Package extras")
    require(not any(p.is_symlink() for p in expanded.rglob("*")), "Symlink")
    info = ElementTree.parse(expanded / "PackageInfo").getroot()
    require(info.tag == "pkg-info" and all(info.get(k) == v for k, v in {
        "auth":"root", "identifier":LABEL, "install-location":"/Library",
        "relocatable":"false", "version":"1.0", "postinstall-action":"none",
    }.items()), "Package metadata")
    require(not info.findall(".//scripts") and not list(info.iter("bundle")), "Scripts or bundle")
    payload = expanded / "Payload"
    actual = {p.relative_to(payload).as_posix() for p in payload.rglob("*")}
    require(actual == set(LAYOUT) - {"."}, "Unexpected payload")
    rows = check_output(["/usr/bin/lsbom", "-p", "fmug", expanded / "Bom"], text=True)
    seen = set()
    for row in rows.splitlines():
        path, mode, uid, gid = row.split("\t")
        name = Path(path)
        # pkgbuild may archive AppleDouble metadata alongside a known entry.
        # It must not create any additional file in the expanded payload.
        metadata = name.name.startswith("._")
        if metadata:
            name = name.with_name(name.name[2:])
        key = name.as_posix()
        require(mode == LAYOUT.get(key) and uid == gid == "0", "Unexpected BOM path, owner or mode")
        if not metadata:
            require(key not in seen, "Duplicate BOM entry")
            seen.add(key)
    require(seen == set(LAYOUT), "Missing BOM entry")
    for path in [AGENT, TOOL]:
        file = payload/path
        require(file.is_file() and file.stat().st_nlink == 1, "Unexpected file type")
        require((root/path).read_bytes() == file.read_bytes(), "Package changed the payload")
    for file in payload.rglob("*"):
        require(set(check_output(["/usr/bin/xattr", file], text=True).splitlines()) <= {"com.apple.provenance"}, "Unexpected extended attribute")
    data = plistlib.loads((payload/AGENT).read_bytes())
    require(data == PLIST and all(type(data[k]) is type(v) for k,v in PLIST.items()), "Agent policy")
    symbols = check_output(["/usr/bin/nm", "-uj", payload/TOOL], text=True).splitlines()
    approved = set("""
        _AXIsProcessTrusted _CFBooleanGetTypeID _CFBooleanGetValue _CFDictionaryGetValue
        _CFGetTypeID _CFRelease _CGDisplayIsActive _CGMainDisplayID _CGPreflightPostEventAccess
        _CGPreflightScreenCaptureAccess _CGSessionCopyCurrentDictionary ___CFConstantStringClassReference
        ___error ___stack_chk_fail ___stack_chk_guard _acl_free _acl_get_entry _acl_get_fd_np
        _alarm _close _fchmod _fstat _fstatat _fsync _geteuid _getppid _getuid _openat
        _renameatx_np _snprintf _umask _usleep _write
    """.split())
    require(not set(symbols) - approved, "Unexpected executable imports")
    require({"_CGPreflightScreenCaptureAccess","_CGPreflightPostEventAccess",
             "_AXIsProcessTrusted","_CGSessionCopyCurrentDictionary"} <= set(symbols), "Missing preflight")


if __name__ == "__main__":
    verify(Path(sys.argv[1]), Path(sys.argv[2]))
