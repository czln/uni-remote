"""Build and re-expand an offline two-component installer. No signing or installation."""
import ctypes
import errno
import hashlib
import json
from contextlib import nullcontext
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import uuid
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
OUT = REPO / "work/first-login/unified"
PKG = "Uni-Remote-First-Login.pkg"
VERSION = "1.2.0"  # Service receipt, separate from the desktop bundle version.
APP_VERSION = json.loads((REPO / "package.json").read_text())["version"]
ID = "local.uniremote.firstlogin"
DESKTOP = "local.uniremote.desktop"
APP = "Uni Remote.app"
CONTENTS = f"{APP}/Contents"
AGENT = f"{CONTENTS}/MacOS/Uni Remote"
INFO = f"{CONTENTS}/Info.plist"
SEAL = f"{CONTENTS}/_CodeSignature/CodeResources"
BASE = f"PrivilegedHelperTools/{ID}"
BROKER = f"{BASE}/UniLoginBroker"
LA = f"LaunchAgents/{ID}.agent.plist"
LD = f"LaunchDaemons/{ID}.broker.plist"
DIRECTORIES = (".", "LaunchAgents", "LaunchDaemons", "PrivilegedHelperTools", BASE)
FILES = (BROKER, LA, LD)
MODES = {name: (0o41755 if name == "PrivilegedHelperTools" else 0o40755) for name in DIRECTORIES}
MODES.update({name: (0o100755 if name == BROKER else 0o100644) for name in FILES})
NOFOLLOW_ANY = 0x20000000  # Darwin fcntl.h, not exported in the system Python
JIT = "com.apple.security.cs.allow-jit"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def run(*args):
    # Never print certificate subjects, account names or original process output.
    result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=180)
    require(result.returncode == 0, Path(args[0]).name + " 校验或执行失败")
    if args[0] == "/usr/bin/pkgbuild" and result.stderr:
        count = result.stderr.count(b"write: Permission denied")
        message = f"pkgbuild 报告了 {count} 次写入权限不足" if count else "pkgbuild 有诊断输出"
        print(message + "，继续复核签名、安装清单和全部文件内容。", file=sys.stderr)
    return result


def check_account(account):
    reserved = {"root", "nobody", "daemon", "bin", "sys", "wheel", "uucp", "operator",
                "guest", "www", "www-data", "sshd", "mail", "ftp", "lp", "system"}
    require(isinstance(account, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", account)
            and account not in reserved, "需要明确指定普通用户的本地账户短名")


def jobs(account, team, app_hash, broker_hash, installation=None):
    check_account(account)
    if installation is None:
        installation = uuid.uuid4().hex
    require(isinstance(installation, str) and re.fullmatch("[a-f0-9]{32}", installation),
            "首次登录安装标识无效")
    require(isinstance(team, str) and re.fullmatch("[A-Z0-9]{10}", team) and
            all(isinstance(h, bytes) and len(h) == 20 for h in (app_hash, broker_hash))
            and app_hash != broker_hash, "需要主应用和 Broker 的有效签名标识")

    def job(label, args, identifier, digest, **fields):
        return plistlib.dumps(dict(Label=label, ProgramArguments=args, AssociatedBundleIdentifiers=DESKTOP,
                                    SpawnConstraint={"team-identifier": team, "signing-identifier": identifier,
                                                     "cdhash": digest}, Umask=0o077, **fields))

    # The owner's existing mainAppService login item handles Aqua. Running a
    # second Aqua LaunchAgent would also start UI in other users' sessions.
    return {
        LA: job(ID + ".agent", ["/Applications/" + AGENT, "--uni-login-window"], DESKTOP, app_hash,
                LimitLoadToSessionType="LoginWindow", RunAtLoad=True),
        LD: job(ID + ".broker", ["/Library/" + BROKER], ID + ".broker", broker_hash,
                UserName=account, MachServices={ID + ".ipc": True},
                EnvironmentVariables={"UNI_FIRST_LOGIN_INSTALL": installation}),
    }


def check_node(path, directory, owner, group=None):
    entry = path.lstat()
    correct_type = stat.S_ISDIR(entry.st_mode) if directory else (
        stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1)
    require(correct_type and entry.st_uid == owner and (group is None or entry.st_gid == group)
            and not entry.st_mode & 0o6022, "路径含链接、异常所有者或不安全权限")
    return entry


def no_additional_grants(fd):
    # Darwin <sys/acl.h>. Mirror FileAccess.hpp without parsing localized ls
    # output, account names or inherited flags as access decisions.
    extended, deny, first, next_entry = 0x100, 2, 0, -1
    libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    pointer, integer = ctypes.c_void_p, ctypes.c_int
    libc.acl_get_fd_np.argtypes = [integer, integer]
    libc.acl_get_fd_np.restype = pointer
    libc.acl_get_entry.argtypes = [pointer, integer, ctypes.POINTER(pointer)]
    libc.acl_get_tag_type.argtypes = [pointer, ctypes.POINTER(integer)]
    libc.acl_free.argtypes = [pointer]
    acl = libc.acl_get_fd_np(fd, extended)
    if not acl:
        return ctypes.get_errno() == errno.ENOENT
    try:
        which, entry, tag = first, pointer(), integer()
        while libc.acl_get_entry(acl, which, ctypes.byref(entry)) >= 0:
            if libc.acl_get_tag_type(entry, ctypes.byref(tag)) or tag.value != deny:
                return False
            which = next_entry
        return ctypes.get_errno() == errno.EINVAL
    finally:
        libc.acl_free(acl)


def check_acl(path, expected):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW_ANY)
    try:
        current = os.fstat(fd)
        require(os.path.samestat(expected, current) and expected.st_ctime_ns == current.st_ctime_ns
                and no_additional_grants(fd), "目标路径已变更或访问控制列表含额外授权")
    finally:
        os.close(fd)


def check_target():
    # Inspect only. Missing installation, standalone legacy jobs or mismatched
    # pins never count as success.
    root = Path("/Library")
    apps = Path("/Applications")
    parent = apps.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == 0 and parent.st_gid in (0, 80)
            and not parent.st_mode & 0o6002 and (parent.st_gid == 80 or not parent.st_mode & 0o020),
            "应用目录权限异常")
    check_acl(apps, parent)
    items = [(root / name, name in DIRECTORIES) for name in MODES]
    items += [(apps / name, name not in (AGENT, INFO, SEAL)) for name in
              (APP, CONTENTS, CONTENTS + "/MacOS", CONTENTS + "/_CodeSignature", AGENT, INFO, SEAL)]
    for path, directory in items:
        check_acl(path, check_node(path, directory, 0, 0))
    import pwd
    account = pwd.getpwuid(os.getuid()).pw_name
    pins = verify_signatures(apps, root)
    broker = plistlib.loads((root / LD).read_bytes())
    env = broker.get("EnvironmentVariables") if isinstance(broker, dict) else None
    require(isinstance(env, dict) and "UNI_FIRST_LOGIN_INSTALL" in env, "缺少首次登录安装标识")
    for name, data in jobs(account, *pins, installation=env["UNI_FIRST_LOGIN_INSTALL"]).items():
        require(plistlib.loads((root / name).read_bytes()) == plistlib.loads(data), "服务配置或账户不匹配")
    print("已核对本账户的应用、Broker、签名及启动配置。尚未验证登录窗口权限。")


def signed_identity(details, identifier):
    teams = re.findall(r"^TeamIdentifier=([A-Z0-9]{10})$", details, re.M)
    authorities = re.findall(r"^Authority=(.+)$", details, re.M)
    flags = re.findall(r"^CodeDirectory .*? flags=(0x[0-9a-fA-F]+)\(", details, re.M)
    require(len(teams) == 1 and authorities and authorities[0].startswith("Apple Development: ")
            and re.findall(r"^Identifier=(.+)$", details, re.M) == [identifier]
            and len(flags) == 1 and int(flags[0], 16) & 0x10000,
            "需要标识匹配且启用强化运行时的 Apple Development 签名")
    return teams[0]


def verify_signatures(apps, library):
    teams, hashes = set(), []
    for item, executable, identifier in [(apps / APP, apps / AGENT, DESKTOP),
                                          (library / BROKER, library / BROKER, ID + ".broker")]:
        desktop = identifier == DESKTOP
        require(run("/usr/bin/lipo", "-archs", executable).stdout.strip() == b"arm64",
                "只接受 arm64 原生二进制程序")
        layout = run("/usr/bin/otool", "-l", executable).stdout.decode()
        sections = re.findall(r"^\s*sectname (\S+)\s+segname (\S+)$", layout, re.M)
        require(sections and [(name, segment) for name, segment in sections
                              if name == "__cgpreloginapp" or segment == "__CGPreLoginApp"] ==
                ([("__cgpreloginapp", "__CGPreLoginApp")] if desktop else []),
                "登录前图形角色标记缺失、重复或出现在错误的组件中")
        if desktop:
            deps = run("/usr/bin/otool", "-L", executable).stdout.decode().splitlines()[1:]
            require(deps and all(s.strip().startswith(("/System/Library/", "/usr/lib/")) for s in deps),
                    "登录窗口入口含非系统启动依赖")
        result = run("/usr/bin/codesign", "-dvvv", "--entitlements", "-", "--xml", item)
        ent = plistlib.loads(result.stdout) if result.stdout else {}
        require((desktop and ent == {JIT: True} and ent[JIT] is True) or (not desktop and ent == {}),
                "只允许主应用的 JIT 授权")
        details = result.stderr.decode()
        team = signed_identity(details, identifier)
        pins = re.findall(r"^CDHash=([0-9a-f]{40})$", details, re.M)
        require(len(pins) == 1 and "invalid entitlements" not in details, "签名摘要或授权异常")
        hashes.append(bytes.fromhex(pins[0]))
        rule = (f'anchor apple generic and identifier "{identifier}" and '
                f'certificate leaf[subject.OU] = "{team}" and cdhash H"{pins[0]}" and '
                'certificate leaf[subject.CN] = "Apple Development: "*')
        run("/usr/bin/codesign", "--verify", "--strict", "--deep", "-R=" + rule, item)
        teams.add(team)
    require(len(teams) == 1 and hashes[0] != hashes[1], "组件的签名团队或摘要不匹配")
    return (teams.pop(), *hashes)


def read_source(path):
    before = check_node(path, False, os.getuid())
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW_ANY)
    with os.fdopen(fd, "rb") as source:
        current = os.fstat(fd)
        require(os.path.samestat(before, current) and 0 < current.st_size <= 4 * 1024**2,
                "签名文件已变更或尺寸异常")
        data = source.read(current.st_size + 1)
        require(len(data) == current.st_size, "签名文件读取不完整")
        return data


def stage(root, data):
    require(set(data) == set(FILES), "服务清单不完整")
    for name in DIRECTORIES:
        (root / name).mkdir()
        (root / name).chmod(stat.S_IMODE(MODES[name]))
    for name, content in data.items():
        (root / name).write_bytes(content)
        (root / name).chmod(stat.S_IMODE(MODES[name]))


def framework_links():
    allowed = {}
    for name in ("Electron Framework", "Mantle", "ReactiveObjC", "Squirrel"):
        prefix = f"{CONTENTS}/Frameworks/{name}.framework/"
        allowed[prefix + "Versions/Current"] = "A"
        for member in [name, "Resources"] + (["Libraries", "Helpers"] if name == "Electron Framework" else []):
            allowed[prefix + member] = "Versions/Current/" + member
    return allowed


def app_tree(root, dest=None):
    # Copy only signed app contents, never follow links. Normalize read modes
    # for the installed root-owned bundle. Preserve exactly the known set of
    # Electron framework links. Compare size, digest and mode again on expand.
    uid = os.getuid()
    check_node(root, True, uid)
    links = framework_links()
    modes, digests = {".": 0o40755}, {}
    if dest:
        dest.mkdir()
        dest.chmod(0o755)

    def visit(name):
        src = root / name
        target = dest / name if dest else None
        require(not any(c in name for c in "\t\r\n") and not src.name.startswith("."),
                "不接受隐藏项或带控制字符的路径")
        entry = src.lstat()
        if name in links:
            require(stat.S_ISLNK(entry.st_mode) and entry.st_uid == uid and os.readlink(src) == links[name],
                    "框架链接不符合预期")
            modes[name] = 0o120755
            if dest:
                target.symlink_to(links[name])
                # macOS records symlink mode in the BOM. Normalize just the
                # link, never its target, even under the private build umask.
                os.chmod(target, 0o755, follow_symlinks=False)
            return
        directory = stat.S_ISDIR(entry.st_mode)
        entry = check_node(src, directory, uid)
        if directory:
            modes[name] = 0o40755
            if dest:
                target.mkdir()
                target.chmod(0o755)
            for child in src.iterdir():
                visit(name + "/" + child.name)
        else:
            modes[name] = 0o100755 if entry.st_mode & 0o100 else 0o100644
            sha = hashlib.sha256()
            with os.fdopen(os.open(src, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW_ANY), "rb") as stream:
                current = os.fstat(stream.fileno())
                require(os.path.samestat(entry, current) and entry.st_size <= 512*1024**2,
                        "应用文件已变更或尺寸异常")
                with (target.open("xb") if dest else nullcontext()) as output:
                    for chunk in iter(lambda: stream.read(1024**2), b""):
                        sha.update(chunk)
                        if output:
                            output.write(chunk)
                require(stream.tell() == entry.st_size, "应用文件尺寸变化")
            digests[name] = sha.digest()
            if dest:
                target.chmod(stat.S_IMODE(modes[name]))
        if not dest:
            require(stat.S_IMODE(entry.st_mode) == stat.S_IMODE(modes[name]), "应用展开权限错误")

    visit(APP)
    require(set(links) <= modes.keys() and all(modes.get(x) == 0o100755 for x in
            (AGENT, CONTENTS + "/Frameworks/UniVideo.dylib", CONTENTS + "/Helpers/UniDisplayMode")) and
            SEAL in digests and INFO in digests, "主应用内容不完整")
    info = plistlib.loads(((dest or root) / INFO).read_bytes())
    require(info.get("CFBundleIdentifier") == DESKTOP and info.get("CFBundleExecutable") == "Uni Remote"
            and info.get("CFBundleVersion") == info.get("CFBundleShortVersionString") == APP_VERSION,
            "主应用版本或标识不符")
    return modes, digests


def verify_bom(lines, modes=MODES):
    seen, auxiliary = set(), set()
    for row in lines.splitlines():
        raw, mode, uid, gid = row.split("\t")
        name = raw[2:] if raw.startswith("./") else raw
        base = Path(name)
        extra = base.name.startswith("._")
        if extra:
            name = base.with_name(base.name[2:]).as_posix()
            require(raw == "./" + base.as_posix(), "不规范的元数据路径")
        else:
            require(raw == ("." if name == "." else "./" + name), "不规范的安装路径")
        found = auxiliary if extra else seen
        require(name not in found and name in modes and uid == gid == "0"
                and mode == format(modes[name], "o"), "安装路径、所有者或权限不符合预期")
        found.add(name)
    require(seen == set(modes), "安装包缺少必要路径")


def verify_metadata(xml, desktop=False):
    info = ElementTree.fromstring(xml)
    expected = {"identifier":DESKTOP if desktop else ID,
                "install-location":"/Applications" if desktop else "/Library",
                "relocatable":"false", "auth":"root", "version":APP_VERSION if desktop else VERSION,
                "postinstall-action":"none"}
    require(info.tag == "pkg-info" and all(info.get(k) == v for k, v in expected.items())
            and set(info.attrib) <= set(expected) | {"overwrite-permissions", "format-version", "generator-version"},
            "包标识、安装目录或安装策略无效")
    tags = {"payload", "bundle-version", "upgrade-bundle", "update-bundle",
            "atomic-update-bundle", "strict-identifier", "relocate"}
    if desktop:
        tags.add("bundle")
    require(len(info) == len(tags) and {item.tag for item in info} == tags,
            "安装包包含脚本或额外配置")
    for node in info:
        if node.tag == "payload":
            require(set(node.attrib) <= {"numberOfFiles", "installKBytes"}, "异常的载荷属性")
        elif node.tag == "bundle":
            require(node.attrib == {"id":DESKTOP, "path":"./"+APP, "CFBundleVersion":APP_VERSION,
                    "CFBundleShortVersionString":APP_VERSION}, "应用标识、版本或安装路径异常")
        else:
            require(not node.attrib, "额外的安装属性")
        if desktop and node.tag in ("bundle-version", "upgrade-bundle", "strict-identifier"):
            require(len(node) == 1 and node[0].tag == "bundle" and node[0].attrib == {"id":DESKTOP}
                    and len(node[0]) == 0, "已有应用的替换要求不符合预期")
        else:
            require(len(node) == 0, "不允许迁移或额外安装操作")


def verify_expanded(expanded, data, manifest=None):
    desktop = manifest is not None
    modes = manifest[0] if desktop else MODES
    require({p.name for p in expanded.iterdir()} == {"Bom", "Payload", "PackageInfo"},
            "发现未授权的附加文件")
    for name in ["Bom", "PackageInfo", "Payload"]:
        check_node(expanded / name, name == "Payload", os.getuid())
    verify_metadata((expanded / "PackageInfo").read_bytes(), desktop)
    verify_bom(run("/usr/bin/lsbom", "-p", "fmug", expanded / "Bom").stdout.decode(), modes)
    root = expanded / "Payload"
    require({p.relative_to(root).as_posix() for p in root.rglob("*")} == set(modes)-{"."},
            "展开后的文件不在清单内")
    xattrs = run("/usr/bin/xattr", "-rs", root).stdout.splitlines()
    require(all(row.endswith(b": com.apple.provenance") for row in xattrs), "安装内容包含额外属性")
    if desktop:
        require(app_tree(root) == manifest, "展开后的应用与签名输入不同")
        return root
    for name in modes.keys() - {"."}:
        path = root / name
        entry = check_node(path, name in DIRECTORIES, os.getuid())
        # pkgutil strips sticky bits on expansion. Verify them in the BOM.
        require(stat.S_IMODE(entry.st_mode) & 0o777 == modes[name] & 0o777, "展开权限与安装清单不一致")
        if name in FILES:
            require(entry.st_size == len(data[name]) and path.read_bytes() == data[name],
                    "展开后的文件内容与打包输入不一致")
    return root


def distribution():
    # Separate install roots avoid changing permissions on /Applications or
    # /Library. Both components are required. No script or relocation hooks.
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
<title>Uni Remote {APP_VERSION}</title>
<options customize="never" require-scripts="false" hostArchitectures="arm64"/>
<domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
<volume-check><allowed-os-versions><os-version min="14.4"/></allowed-os-versions></volume-check>
<choices-outline><line choice="both"/></choices-outline>
<choice id="both" visible="false">
<pkg-ref id="{DESKTOP}"/><pkg-ref id="{ID}"/>
</choice>
<pkg-ref id="{DESKTOP}" version="{APP_VERSION}" onConclusion="none">#Desktop.pkg</pkg-ref>
<pkg-ref id="{ID}" version="{VERSION}" onConclusion="none">#Service.pkg</pkg-ref>
</installer-gui-script>
'''.encode()


def verify_distribution(xml):
    # productbuild may inject integer payload-size estimates and bundle info.
    doc = ElementTree.fromstring(xml)
    expected = ElementTree.fromstring(distribution())
    for identifier in (DESKTOP, ID):
        versions = ElementTree.SubElement(ElementTree.SubElement(expected, "pkg-ref", id=identifier), "bundle-version")
        if identifier == DESKTOP:
            ElementTree.SubElement(versions, "bundle", id=DESKTOP, path=APP,
                                   CFBundleShortVersionString=APP_VERSION, CFBundleVersion=APP_VERSION)
    for ref in doc.findall("pkg-ref"):
        for field in ["installKBytes", "updateKBytes"]:
            if field in ref.attrib:
                require(ref.attrib.pop(field).isdigit(), "载荷尺寸无效")

    def schema(node):
        return (node.tag, node.attrib, (node.text or "").strip(), (node.tail or "").strip(),
                [schema(child) for child in node])
    require(schema(doc) == schema(expected), "整合包的组件或安装策略不符")


def build(account):
    require(sys.platform == "darwin" and os.getuid() == os.geteuid() != 0, "请使用普通 macOS 用户构建")
    check_account(account)
    for path in (OUT.parent.parent, OUT.parent, OUT):
        check_node(path, True, os.getuid())
    final = OUT / PKG
    sums = OUT / (PKG + ".sha256")
    for path in (final, sums):
        try:
            check_node(path, False, os.getuid())
        except FileNotFoundError:
            pass
    with TemporaryDirectory(prefix="pack.", dir=OUT) as temp:
        folder = Path(temp)
        apps, library = folder / "applications", folder / "library"
        manifest = app_tree(REPO / "dist", apps)
        # Stage the broker before pinning both signatures and deriving the jobs.
        data = {BROKER:read_source(OUT / "UniLoginBroker"), LA:b"", LD:b""}
        stage(library, data)
        pins = verify_signatures(apps, library)
        for name, content in jobs(account, *pins).items():
            data[name] = content
            (library / name).write_bytes(content)
        components = folder / "components.plist"
        components.write_bytes(plistlib.dumps([dict(RootRelativeBundlePath=APP,
            BundleIsRelocatable=False, BundleIsVersionChecked=True, BundleHasStrictIdentifier=True,
            BundleOverwriteAction="upgrade")]))
        run("/usr/bin/pkgbuild", "--root", apps, "--component-plist", components,
            "--identifier", DESKTOP, "--version", APP_VERSION, "--install-location", "/Applications",
            "--ownership", "recommended", folder / "Desktop.pkg")
        run("/usr/bin/pkgbuild", "--root", library, "--identifier", ID, "--version", VERSION,
            "--install-location", "/Library", "--ownership", "recommended", folder / "Service.pkg")
        dist = folder / "distribution.xml"
        dist.write_bytes(distribution())
        archive = folder / PKG
        run("/usr/bin/productbuild", "--distribution", dist, "--package-path", folder, archive)
        expanded = folder / "expanded"
        run("/usr/sbin/pkgutil", "--expand-full", archive, expanded)
        require({p.name for p in expanded.iterdir()} == {"Desktop.pkg", "Service.pkg", "Distribution"},
                "安装包包含额外文件")
        verify_distribution((expanded / "Distribution").read_bytes())
        app_root = verify_expanded(expanded / "Desktop.pkg", None, manifest)
        support_root = verify_expanded(expanded / "Service.pkg", data)
        require(verify_signatures(app_root, support_root) == pins, "展开后的签名与启动配置不符")
        checksum = folder / sums.name
        checksum.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + PKG + "\n")
        for source, destination in [(archive, final), (checksum, sums)]:
            source.chmod(0o600)
            source.replace(destination)
    print("已离线校验并生成 " + PKG + " 和 .sha256。容器未签名、未公证。未安装或加载服务。")


def main():
    if sys.argv[1:] == ["--check-target"]:
        check_target()
    elif len(sys.argv) == 3 and sys.argv[1] == "--account":
        os.umask(0o077)
        build(sys.argv[2])
    else:
        raise ValueError("用法为 --account <本地账户短名> 或 --check-target")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, ElementTree.ParseError, plistlib.InvalidFileException,
            subprocess.SubprocessError) as exc:
        print(str(exc) if isinstance(exc, ValueError) else "打包校验失败，请检查构建文件和系统工具。", file=sys.stderr)
        sys.exit(1)
