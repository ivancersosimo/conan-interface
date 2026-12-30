"""Operaciones sobre un proyecto: leer y cambiar su versión, y compilarlo."""
import ast
import atexit
import os
import re
import shlex
import shutil
import signal
import subprocess
import threading
from functools import lru_cache
from pathlib import Path

VERSION_PATTERN = re.compile(r"[a-z0-9_][a-z0-9_+.-]{0,100}")
SETTING_PATTERN = re.compile(r"[a-z_]+(\.[a-z_]+)*")
GRAPH_ARGUMENT = re.compile(
    r"(-o|-s|-c|-pr|-l|--options|--settings|--conf|--profile|--lockfile)(:(b|h|a|build|host|all))?(=.*)?")
# Visual Studio llama a las arquitecturas de otra forma que Conan.
MSBUILD_PLATFORMS = {"x86_64": ("x64",), "x86": ("x86", "Win32"), "armv8": ("ARM64",), "armv7": ("ARM",)}
CONAN_ENV = {"PYTHONUTF8": "1", "NO_COLOR": "1"}
# Sin esto, los nodos de MSBuild siguen vivos y retienen la salida tras compilar.
BUILD_ENV = {**CONAN_ENV, "PYTHONUNBUFFERED": "1", "MSBUILDDISABLENODEREUSE": "1"}


class ConanError(Exception):
    pass


def conan_exe():
    exe = shutil.which("conan")
    if not exe:
        raise ConanError("No se encuentra 'conan' en el PATH.")
    return exe


def check_version(version):
    if not isinstance(version, str) or not VERSION_PATTERN.fullmatch(version):
        raise ConanError("La versión solo admite minúsculas, números y los signos . _ + -")
    return version


# ---------- Versión ----------

def version_literal(source):
    """Localiza `version = "..."` en la clase de la receta: (valor, inicio, fin) en bytes, o None."""
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError) as error:
        raise ConanError(f"No se puede leer el conanfile.py: {error}") from None
    found = [
        item.value
        for cls in tree.body if isinstance(cls, ast.ClassDef)
        and any("ConanFile" in ast.unparse(base) for base in cls.bases)
        for item in cls.body if isinstance(item, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "version" for t in item.targets)
    ]
    if len(found) != 1 or not isinstance(found[0], ast.Constant) or not isinstance(found[0].value, str):
        return None
    node = found[0]
    lines = source.splitlines(keepends=True)
    start = sum(map(len, lines[:node.lineno - 1])) + node.col_offset
    end = sum(map(len, lines[:node.end_lineno - 1])) + node.end_col_offset
    try:
        if ast.literal_eval(source[start:end].decode("utf-8")) != node.value:
            return None
    except (SyntaxError, ValueError):
        return None
    return node.value, start, end


def change_version(conanfile, current, new):
    """Cambia solo el literal de la versión; el resto del archivo queda igual byte a byte."""
    check_version(new)
    if conanfile.name != "conanfile.py":
        raise ConanError("Un conanfile.txt no tiene versión.")
    source = conanfile.read_bytes()
    literal = version_literal(source)
    if not literal:
        raise ConanError("La receta no define la versión como un texto fijo, así que hay que cambiarla a mano.")
    value, start, end = literal
    if value != current:
        raise ConanError(f"El conanfile.py ha cambiado: ahora tiene la versión {value}. Pulsa Actualizar.")
    temporary = conanfile.with_name(conanfile.name + ".tmp")
    temporary.write_bytes(source[:start] + f'"{new}"'.encode() + source[end:])
    os.replace(temporary, conanfile)


def cmake_version(folder):
    """Versión de `project(... VERSION x)`, que Conan no actualiza."""
    path = folder / "CMakeLists.txt"
    if not path.is_file():
        return None
    match = re.search(r"^\s*project\s*\([^)]*?\bVERSION\s+([0-9][0-9.]*)",
                      path.read_text(encoding="utf-8", errors="replace"), re.IGNORECASE | re.MULTILINE)
    return match and match[1]


def describe(conanfile, inspect):
    """Datos del proyecto para la interfaz. `inspect` ejecuta `conan inspect` sobre la receta."""
    folder = conanfile.parent
    if conanfile.name == "conanfile.txt":
        return {"kind": "txt", "path": str(conanfile), "name": folder.name,
                "solutions": {p.name: solution_targets(p) for p in sorted(folder.glob("*.sln"))}}
    data = inspect(conanfile)
    literal = version_literal(conanfile.read_bytes())
    return {"kind": "py", "path": str(conanfile), "name": data.get("name"), "version": data.get("version"),
            "version_editable": literal is not None, "cmake_version": cmake_version(folder)}


# ---------- Compilación ----------

@lru_cache
def find_msbuild():
    vswhere = Path(os.environ.get("ProgramFiles(x86)", "")) / "Microsoft Visual Studio/Installer/vswhere.exe"
    if vswhere.is_file():
        result = subprocess.run(
            [str(vswhere), "-latest", "-products", "*", "-requires", "Microsoft.Component.MSBuild",
             "-find", r"MSBuild\**\Bin\MSBuild.exe"], capture_output=True, text=True, errors="replace")
        if result.stdout.strip():
            return result.stdout.splitlines()[0]
    raise ConanError("No se encuentra MSBuild. Instala Visual Studio con las herramientas de C++.")


def split_args(text):
    """Separa argumentos respetando comillas; la barra invertida es literal, como en las rutas de Windows."""
    lexer = shlex.shlex(text or "", posix=True, punctuation_chars=False)
    lexer.whitespace_split, lexer.escape, lexer.commenters = True, "", ""
    try:
        return list(lexer)
    except ValueError:
        raise ConanError("Hay unas comillas sin cerrar en los argumentos extra.") from None


def solution_targets(path):
    """Configuraciones y plataformas que declara un .sln, por ejemplo [("Release", "x64")]."""
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    section = re.search(r"GlobalSection\(SolutionConfigurationPlatforms\).*?\n(.*?)EndGlobalSection", text, re.DOTALL)
    return re.findall(r"^\s*([^|=\n]+)\|([^=\n]+?)\s*=", section[1], re.MULTILINE) if section else []


def msbuild_command(info, request, settings):
    targets = info.get("solutions", {}).get(request.get("solution"))
    if targets is None:
        raise ConanError("La solución no está en la carpeta del proyecto.")
    config = settings.get("build_type") or "Release"
    platform = request.get("platform")
    if not platform:
        arch = settings.get("arch") or info.get("default_arch") or "x86_64"
        names = MSBUILD_PLATFORMS.get(arch, (arch,))
        platform = next((name for name in names if (config, name) in targets), names[0])
    if targets and (config, platform) not in targets:
        available = ", ".join(f"{c}|{p}" for c, p in targets)
        raise ConanError(f"La solución no tiene la configuración {config}|{platform}. Disponibles: {available}")
    return [find_msbuild(), str(Path(info["path"]).parent / request["solution"]), "/m", "/nologo", "/v:minimal",
            f"/p:Configuration={config}", f"/p:Platform={platform}", *split_args(request.get("msbuild_extra"))]


def clean_settings(request):
    """Ajustes rellenados en el formulario; los vacíos los decide el perfil."""
    settings = {key: str(value).strip() for key, value in (request.get("settings") or {}).items() if str(value).strip()}
    for key in settings:
        if not SETTING_PATTERN.fullmatch(key):
            raise ConanError(f"Ajuste no válido: {key}")
    return settings


def config_args(request):
    """Perfiles y ajustes como argumentos de Conan. Los comparten la compilación y el grafo."""
    args = [f"--profile:{context}={request[f'profile_{context}']}" for context in ("host", "build")
            if request.get(f"profile_{context}")]
    for key, value in clean_settings(request).items():
        args += ["-s", f"{key}={value}"]
    return args


def graph_args(request):
    """Argumentos de `conan graph info`: de los extra, solo los que cambian el grafo y este comando admite."""
    args = config_args(request)
    if request.get("version"):
        args.append(f"--version={check_version(request['version'])}")
    extra = iter(split_args(request.get("extra")))
    for arg in extra:
        if GRAPH_ARGUMENT.fullmatch(arg):
            args.append(arg)
            if "=" not in arg:
                args += [value for value in [next(extra, None)] if value is not None]
    return args


def build_command(info, request):
    """Traduce la petición de la interfaz a un comando."""
    action = request.get("action")
    if action == "msbuild":
        return msbuild_command(info, request, clean_settings(request))
    allowed = {"py": ("build", "create"), "txt": ("install",)}[info["kind"]]
    if action not in allowed:
        raise ConanError("Este proyecto no admite esa acción.")

    command = [conan_exe(), action, info["path"], *config_args(request)]
    if info["kind"] == "py" and not info["version"]:
        # La receta no fija versión: hay que dársela a Conan.
        if action == "create" or request.get("version"):
            command.append(f"--version={check_version(request.get('version'))}")
    if request.get("fetch"):
        if action == "create":
            # --build=missing a secas no recompilaría el propio paquete si ya existe.
            command.append(f"--build={info['name']}/*")
        command.append("--build=missing")
    else:
        command.append("--no-remote")
    return command + split_args(request.get("extra"))


def available_actions(info):
    if info["kind"] == "py":
        return [{"action": "build"}, {"action": "create"}]
    return [*({"action": "msbuild", "solution": name} for name in info["solutions"]), {"action": "install"}]


def preview(info, request):
    """El comando de cada acción, o el motivo por el que no se puede lanzar."""
    result = []
    for action in available_actions(info):
        try:
            result.append({**action, "command": subprocess.list2cmdline(build_command(info, {**request, **action}))})
        except ConanError as error:
            result.append({**action, "error": str(error)})
    return result


def setting_values(text):
    """Extrae los valores posibles de settings.yml sin depender de un lector de YAML.

    Devuelve {"os": [...], "arch": [...], "compiler": {"msvc": {"version": [...]}}}.
    """
    values, section, name = {"os": [], "arch": [], "build_type": [], "compiler": {}}, None, None
    text = re.sub(r"#.*", "", text)
    entry = re.compile(r"^( *)([\w.+-]+):[ \t]*(?:&\w+\s*)?(\[[^\]]*\])?", re.MULTILINE)
    for indent, key, items in entry.findall(text):
        items = [v for v in re.findall(r"[^\s,\[\]\"']+", items) if v not in ("null", "ANY")]
        if not indent:
            section = key
            if key in ("arch", "build_type"):
                values[key] = items
        elif len(indent) == 4 and section == "os":
            values["os"].append(key)
        elif len(indent) == 4 and section == "compiler":
            name = key
            values["compiler"][name] = {}
        elif len(indent) == 8 and section == "compiler" and items:
            values["compiler"][name][key] = items
    return values


def decode(line):
    """Conan escribe en UTF-8, pero MSBuild y el compilador usan la página de códigos de la consola."""
    try:
        return line.decode("utf-8")
    except UnicodeDecodeError:
        return line.decode("oem" if os.name == "nt" else "latin-1", errors="replace")


class Job:
    """Un proceso de compilación y su salida."""

    def __init__(self, command, cwd, title, path):
        self.command, self.title, self.path = command, title, path
        self.lines, self.code, self.cancelled = [], None, False
        try:
            self.process = subprocess.Popen(
                command, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                env={**os.environ, **BUILD_ENV}, start_new_session=os.name != "nt")
        except OSError as error:
            raise ConanError(f"No se pudo iniciar la compilación: {error}") from None
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        self.waiter = threading.Thread(target=self._wait, daemon=True)
        self.waiter.start()

    def _read(self):
        with self.process.stdout as output:
            for line in output:
                self.lines.append(decode(line).rstrip("\r\n"))

    def _wait(self):
        code = self.process.wait()
        # Un proceso auxiliar del compilador puede retener la salida: no se le espera sin límite.
        self.reader.join(timeout=2)
        self.code = code

    @property
    def running(self):
        return self.code is None

    def cancel(self):
        if self.process.poll() is not None:
            return
        self.cancelled = True
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.process.pid)], capture_output=True)
        else:
            os.killpg(self.process.pid, signal.SIGTERM)

    def snapshot(self, start=0):
        code = self.code
        lines = self.lines[start:]
        return {"title": self.title, "path": self.path, "command": subprocess.list2cmdline(self.command),
                "running": code is None, "code": code, "cancelled": self.cancelled,
                "lines": lines, "next": start + len(lines)}


class Builder:
    """Permite una sola compilación a la vez."""

    def __init__(self):
        self.job, self.lock = None, threading.Lock()
        atexit.register(self.cancel)

    def start(self, info, request):
        command = build_command(info, request)
        with self.lock:
            if self.job and self.job.running:
                raise ConanError("Ya hay una compilación en marcha.")
            verb = {"build": "Compilar", "create": "Crear paquete", "install": "Instalar dependencias",
                    "msbuild": "Compilar"}[request["action"]]
            settings = request.get("settings") or {}
            detail = ", ".join(filter(None, (settings.get("build_type"), settings.get("arch"))))
            self.job = Job(command, Path(info["path"]).parent,
                           f"{verb}: {info['name']}" + (f" ({detail})" if detail else ""), info["path"])
        return self.job.snapshot()

    def cancel(self):
        if self.job:
            self.job.cancel()
        return self.snapshot()

    def snapshot(self, start=0):
        return self.job.snapshot(start) if self.job else None
