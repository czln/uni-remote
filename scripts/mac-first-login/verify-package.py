"""Build and verify the optional first-login package. No signing or installation."""
import hashlib
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / "work/first-login"
PKG = "Uni-Remote-First-Login.pkg"
VERSION = "1.0.10"
BUILD = "21"
ID = "local.uniremote.firstlogin"
BASE = f"PrivilegedHelperTools/{ID}"
APP = f"{BASE}/UniLoginAgent.app"
CONTENTS = f"{APP}/Contents"
AGENT = f"{CONTENTS}/MacOS/UniLoginAgent"
BROKER = f"{BASE}/UniLoginBroker"
INFO = f"{CONTENTS}/Info.plist"
SEAL = f"{CONTENTS}/_CodeSignature/CodeResources"
LA = f"LaunchAgents/{ID}.agent.plist"
LD = f"LaunchDaemons/{ID}.broker.plist"
DIRECTORIES = (".", "LaunchAgents", "LaunchDaemons", "PrivilegedHelperTools", BASE,
               APP, CONTENTS, f"{CONTENTS}/MacOS", f"{CONTENTS}/_CodeSignature")
FILES = (INFO, AGENT, SEAL, BROKER, LA, LD)
MODES = {name: (0o41755 if name == "PrivilegedHelperTools" else 0o40755) for name in DIRECTORIES}
MODES.update({name: (0o100755 if name in (AGENT, BROKER) else 0o100644) for name in FILES})
NOFOLLOW_ANY = 0x20000000  # Darwin fcntl.h, not exported in the system Python


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def run(*args):
    # Never print certificate subjects, account names or original process output.
    result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=90)
    require(result.returncode == 0, Path(args[0]).name + " 校验或执行失败")
    if args[0] == "/usr/bin/pkgbuild" and result.stderr:
        count = result.stderr.count(b"write: Permission denied")
        message = f"pkgbuild 报告了 {count} 次写入权限不足" if count else "pkgbuild 有诊断输出"
        print(message + "，继续复核签名、安装清单和全部文件内容。", file=sys.stderr)
    return result


def jobs(account):
    # An offline build cannot look up a target Mac's account. The broker must
    # also check its real and effective UID on the target before serving.
    reserved = {"root", "nobody", "daemon", "bin", "sys", "wheel", "uucp", "operator",
                "guest", "www", "www-data", "sshd", "mail", "ftp", "lp", "system"}
    require(isinstance(account, str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", account)
            and account not in reserved, "需要明确指定普通用户的本地账户短名")
    return {
        LA: plistlib.dumps(dict(Label=ID + ".agent", ProgramArguments=["/Library/" + AGENT],
                               LimitLoadToSessionType="LoginWindow", RunAtLoad=True, Umask=0o077)),
        LD: plistlib.dumps(dict(Label=ID + ".broker", ProgramArguments=["/Library/" + BROKER],
                               UserName=account, MachServices={ID + ".ipc": True}, Umask=0o077)),
    }


def check_node(path, directory, owner, group=None):
    entry = path.lstat()
    correct_type = stat.S_ISDIR(entry.st_mode) if directory else (
        stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1)
    require(correct_type and entry.st_uid == owner and (group is None or entry.st_gid == group)
            and not entry.st_mode & 0o6022, "路径含链接、异常所有者或不安全权限")
    return entry


def check_target():
    # Optional read-only review on the destination. Never follows links or
    # alters an existing installation. The installed code rechecks at launch.
    for name in DIRECTORIES + FILES:
        path = Path("/Library") / name
        try:
            check_node(path, name in DIRECTORIES, 0, 0)
        except FileNotFoundError:
            if name == ".":
                raise
            continue
        require(len(run("/bin/ls", "-ldne", path).stdout.splitlines()) == 1,
                "目标路径附有额外访问控制列表")
    print("目标路径未发现链接、异常所有权或额外写权限。仅检查了本次可见的路径。")


def signed_identity(details, identifier):
    teams = re.findall(r"^TeamIdentifier=([A-Z0-9]{10})$", details, re.M)
    authorities = re.findall(r"^Authority=(.+)$", details, re.M)
    flags = re.findall(r"^CodeDirectory .*? flags=(0x[0-9a-fA-F]+)\(", details, re.M)
    require(len(teams) == 1 and authorities and authorities[0].startswith("Apple Development: ")
            and re.findall(r"^Identifier=(.+)$", details, re.M) == [identifier]
            and len(flags) == 1 and int(flags[0], 16) & 0x10000,
            "需要标识匹配且启用强化运行时的 Apple Development 签名")
    return teams[0]


def verify_signatures(root):
    teams = set()
    for obj, executable, suffix in [(APP, AGENT, "agent"), (BROKER, BROKER, "broker")]:
        item, identifier = root / obj, ID + "." + suffix
        require(run("/usr/bin/lipo", "-archs", root / executable).stdout.strip() == b"arm64",
                "只接受 arm64 原生二进制程序")
        layout = run("/usr/bin/otool", "-l", root / executable).stdout.decode()
        sections = re.findall(r"^\s*sectname (\S+)\s+segname (\S+)$", layout, re.M)
        require(sections and [(name, segment) for name, segment in sections
                              if name == "__cgpreloginapp" or segment == "__CGPreLoginApp"] ==
                ([("__cgpreloginapp", "__CGPreLoginApp")] if suffix == "agent" else []),
                "登录前图形代理标记缺失、重复或出现在错误的组件中")
        result = run("/usr/bin/codesign", "-dvvv", "--entitlements", "-", item)
        require(not result.stdout or plistlib.loads(result.stdout) == {}, "助手不能携带额外授权")
        team = signed_identity(result.stderr.decode(), identifier)
        rule = (f'anchor apple generic and identifier "{identifier}" and '
                f'certificate leaf[subject.OU] = "{team}" and '
                'certificate leaf[subject.CN] = "Apple Development: "*')
        run("/usr/bin/codesign", "--verify", "--strict", "--deep", "-R=" + rule, item)
        teams.add(team)
    require(len(teams) == 1, "组件的签名团队不一致")


def read_source(path):
    before = check_node(path, False, os.getuid())
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW_ANY)
    with os.fdopen(fd, "rb") as source:
        current = os.fstat(fd)
        require(os.path.samestat(before, current) and 0 < current.st_size <= 64 * 1024**2,
                "签名文件已变更或尺寸异常")
        data = source.read(current.st_size + 1)
        require(len(data) == current.st_size, "签名文件读取不完整")
        return data


def payload(account):
    data = jobs(account)
    for name in DIRECTORIES:
        if name.startswith(APP):
            check_node(OUT / Path(name).relative_to(BASE), True, os.getuid())
    for name in (AGENT, BROKER, INFO, SEAL):
        data[name] = read_source(OUT / Path(name).relative_to(BASE))
    require(data[INFO] == (HERE / "agent-info.plist").read_bytes(), "应用元数据与受审模板不一致")
    return data


def stage(root, data):
    require(set(data) == set(FILES), "安装清单不完整")
    for name in DIRECTORIES:
        (root / name).mkdir()
        (root / name).chmod(stat.S_IMODE(MODES[name]))
    for name, content in data.items():
        (root / name).write_bytes(content)
        (root / name).chmod(stat.S_IMODE(MODES[name]))


def verify_bom(lines):
    seen, auxiliary = set(), set()
    for row in lines.splitlines():
        raw, mode, uid, gid = row.split("\t")
        name = raw[2:] if raw.startswith("./") else raw
        # Apple's archive may add one AppleDouble metadata entry per path.
        # It must correspond to an expected item and create no extra file.
        base = Path(name)
        extra = base.name.startswith("._")
        if extra:
            name = base.with_name(base.name[2:]).as_posix()
            require(raw == "./" + base.as_posix(), "不规范的元数据路径")
        else:
            require(raw == ("." if name == "." else "./" + name), "不规范的安装路径")
        found = auxiliary if extra else seen
        require(name not in found and name in MODES and uid == gid == "0"
                and mode == format(MODES[name], "o"), "安装路径、所有者或权限不符合预期")
        found.add(name)
    require(seen == set(MODES), "安装包缺少必要路径")


def verify_metadata(xml):
    info = ElementTree.fromstring(xml)
    expected = {"identifier":ID, "install-location":"/Library", "relocatable":"false",
                "auth":"root", "version":VERSION, "postinstall-action":"none"}
    require(info.tag == "pkg-info" and all(info.get(k) == v for k, v in expected.items())
            and set(info.attrib) <= set(expected) | {"overwrite-permissions", "format-version", "generator-version"},
            "包标识、安装目录或安装策略无效")
    tags = {"payload", "bundle", "bundle-version", "upgrade-bundle", "update-bundle",
            "atomic-update-bundle", "strict-identifier", "relocate"}
    require(len(info) == len(tags) and {item.tag for item in info} == tags,
            "安装包包含脚本或额外配置")
    bundle_id = ID + ".agent"
    require(info.find("bundle").attrib == {"id":bundle_id, "path":"./"+APP,
            "CFBundleVersion":BUILD, "CFBundleShortVersionString":VERSION},
            "应用标识、版本或安装路径异常")
    for node in info:
        if node.tag == "payload":
            require(set(node.attrib) <= {"numberOfFiles", "installKBytes"}, "异常的载荷属性")
        elif node.tag != "bundle":
            require(not node.attrib, "额外的安装属性")
        if node.tag in ("bundle-version", "upgrade-bundle", "strict-identifier"):
            require(len(node) == 1 and node[0].tag == "bundle" and node[0].attrib == {"id":bundle_id}
                    and len(node[0]) == 0, "已有应用的替换要求不符合预期")
        else:
            require(len(node) == 0, "不允许迁移或额外安装操作")


def verify_expanded(expanded, data):
    require({p.name for p in expanded.iterdir()} == {"Bom", "Payload", "PackageInfo"},
            "发现未授权的附加文件")
    for name in ["Bom", "PackageInfo", "Payload"]:
        check_node(expanded / name, name == "Payload", os.getuid())
    verify_metadata((expanded / "PackageInfo").read_bytes())
    verify_bom(run("/usr/bin/lsbom", "-p", "fmug", expanded / "Bom").stdout.decode())
    root = expanded / "Payload"
    require({p.relative_to(root).as_posix() for p in root.rglob("*")} == set(MODES)-{"."},
            "展开后的文件不在清单内")
    for name in DIRECTORIES[1:] + FILES:
        path = root / name
        entry = check_node(path, name in DIRECTORIES, os.getuid())
        require(not set(run("/usr/bin/xattr", path).stdout.splitlines()) - {b"com.apple.provenance"},
                "安装内容包含额外属性")
        # pkgutil strips the sticky bit from extracted directories. The
        # installation mode including that bit is checked in the BOM above.
        require(stat.S_IMODE(entry.st_mode) & 0o777 == MODES[name] & 0o777, "展开权限与安装清单不一致")
        if name in FILES:
            require(entry.st_size == len(data[name]) and path.read_bytes() == data[name],
                    "展开后的文件内容与打包输入不一致")
    verify_signatures(root)


def build(account):
    require(sys.platform == "darwin" and os.getuid() == os.geteuid() != 0, "请使用普通 macOS 用户构建")
    jobs(account)
    for path in (OUT.parent, OUT):
        check_node(path, True, os.getuid())
    final = OUT / PKG
    sums = OUT / (PKG + ".sha256")
    for path in (final, sums):
        try:
            check_node(path, False, os.getuid())
        except FileNotFoundError:
            pass
    data = payload(account)
    with TemporaryDirectory(prefix="pack.", dir=OUT) as temp:
        folder = Path(temp)
        root = folder / "root"
        stage(root, data)
        verify_signatures(root)
        components = folder / "components.plist"
        components.write_bytes(plistlib.dumps([dict(RootRelativeBundlePath=APP,
            BundleIsRelocatable=False, BundleIsVersionChecked=True, BundleHasStrictIdentifier=True,
            BundleOverwriteAction="upgrade")]))
        archive = folder / PKG
        run("/usr/bin/pkgbuild", "--root", root, "--component-plist", components,
            "--identifier", ID, "--version", VERSION, "--install-location", "/Library",
            "--ownership", "recommended", archive)
        expanded = folder / "expanded"
        run("/usr/sbin/pkgutil", "--expand-full", archive, expanded)
        verify_expanded(expanded, data)
        manifest = folder / sums.name
        manifest.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + PKG + "\n")
        for source, destination in [(archive, final), (manifest, sums)]:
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
