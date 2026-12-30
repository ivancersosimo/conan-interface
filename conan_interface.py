"""Conan Interface: interfaz web local para ver la caché de Conan 2 y compilar proyectos.

Explorar solo lee. Cambiar la versión y compilar (projects.py) sí escriben, y solo por POST.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from projects import CONAN_ENV, Builder, ConanError, change_version, conan_exe, describe, graph_args, preview, setting_values

STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}
REF_PATTERN = re.compile(r"[a-z0-9_][a-z0-9_+.-]*/[a-z0-9_][a-z0-9_+.-]*(@[a-z0-9_+.-]+(/[a-z0-9_+.-]+)?)?")
DEFAULT_PORT = 8765
CONANFILES = ("conanfile.py", "conanfile.txt")
SKIP_DIRS = {"build", "node_modules", "venv", "__pycache__", "test_package"}
NODE_FIELDS = ("name", "version", "recipe", "binary", "context", "package_type", "description",
               "homepage", "recipe_folder", "package_id", "settings", "options")


def run_conan(*args):
    """Ejecuta conan y devuelve su salida JSON."""
    exe = conan_exe()
    try:
        result = subprocess.run(
            [exe, *args, "--format=json"], capture_output=True, encoding="utf-8", errors="replace",
            stdin=subprocess.DEVNULL, timeout=180, env={**os.environ, **CONAN_ENV})
    except subprocess.TimeoutExpired:
        raise ConanError("Conan tardó más de 3 minutos y se canceló.") from None
    if result.returncode:
        raise ConanError(error_text(result.stderr))
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise ConanError("Conan devolvió una salida que no es JSON válido.") from None


def error_text(stderr):
    start = stderr.rfind("ERROR:")
    return stderr[start:].strip() if start >= 0 else stderr.strip()[-2000:] or "Conan falló sin mensaje."


def merge_packages(listing, editables):
    """Une la caché con los editables, que pueden no estar en la caché."""
    cache = listing.get("Local Cache", {})
    if "error" in cache:
        raise ConanError(str(cache["error"]))
    editables = {ref.split("#")[0]: info for ref, info in editables.items()}
    packages = []
    for ref in sorted(cache.keys() | editables.keys()):
        revisions = [
            {
                "id": rev_id,
                "timestamp": rev.get("timestamp"),
                "binaries": [{"id": pkg_id, **pkg.get("info", {})}
                             for pkg_id, pkg in rev.get("packages", {}).items()],
            }
            for rev_id, rev in cache.get(ref, {}).get("revisions", {}).items()
        ]
        revisions.sort(key=lambda r: r["timestamp"] or 0, reverse=True)
        name, version = ref.split("/", 1)
        packages.append({
            "ref": ref, "name": name, "version": version, "in_cache": ref in cache,
            "editable": editables.get(ref), "revisions": revisions,
        })
    return packages


def simplify_graph(data):
    """Reduce el JSON de `conan graph info` a nodos y dependencias directas."""
    nodes, edges = {}, []
    for node_id, node in data["graph"]["nodes"].items():
        nodes[node_id] = {"id": node_id, "ref": (node.get("ref") or "").split("#")[0],
                          **{field: node.get(field) for field in NODE_FIELDS}}
        licenses = node.get("license")
        nodes[node_id]["license"] = ", ".join(licenses) if isinstance(licenses, (list, tuple)) else licenses
        for dep_id, dep in node["dependencies"].items():
            if dep.get("direct"):
                kind = "build" if dep.get("build") else "test" if dep.get("test") else "host"
                edges.append({"from": node_id, "to": dep_id, "kind": kind})
    root = "0"
    if nodes[root]["recipe"] == "Cli":
        # Nodo virtual que crea --requires: la raíz real es el paquete pedido.
        root = next(e["to"] for e in edges if e["from"] == "0")
        del nodes["0"]
        edges = [e for e in edges if e["from"] != "0"]
    elif not nodes[root]["name"]:
        nodes[root]["name"] = "conanfile"
    return {"root": root, "nodes": nodes, "edges": edges}


def find_projects(folder, max_depth=3):
    """Busca conanfiles bajo la carpeta, sin entrar en directorios de compilación."""
    found = []
    for current, dirs, files in os.walk(folder):
        depth = len(Path(current).relative_to(folder).parts)
        dirs[:] = [] if depth >= max_depth else sorted(
            d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
        conanfile = next((name for name in CONANFILES if name in files), None)
        if conanfile:
            found.append({"name": Path(current).name, "path": str(Path(current) / conanfile)})
    return found


def resolve_conanfile(text):
    path = Path(text.strip().strip('"')).expanduser().resolve()
    if path.is_dir():
        path = next((path / name for name in CONANFILES if (path / name).is_file()), path)
    if path.name not in CONANFILES or not path.is_file():
        raise ConanError(f"No hay un conanfile.py ni conanfile.txt en: {path}")
    return path


def graph_for_ref(ref):
    if not REF_PATTERN.fullmatch(ref):
        raise ConanError(f"Referencia no válida: {ref}")
    return simplify_graph(run_conan("graph", "info", f"--requires={ref}", "--no-remote"))


def graph_for_project(data):
    return simplify_graph(run_conan(
        "graph", "info", str(resolve_conanfile(data["path"])), "--no-remote", *graph_args(data)))


def project_info(text):
    return describe(resolve_conanfile(text), lambda path: run_conan("inspect", str(path)))


def profile_settings(profile):
    data = run_conan("profile", "show", *([f"--profile:host={profile}"] if profile else []))
    return data["host"]["settings"]


def build_options(profile):
    """Perfiles, ajustes del perfil elegido y valores que admite settings.yml."""
    home = os.environ.get("CONAN_HOME") or Path.home() / ".conan2"
    path = Path(home) / "settings.yml"
    text = path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""
    return {"profiles": run_conan("profile", "list"), "settings": profile_settings(profile),
            "values": setting_values(text)}


def build_info(data):
    info = project_info(data["path"])
    if info.get("solutions") and not data.get("platform") and not (data.get("settings") or {}).get("arch"):
        info["default_arch"] = profile_settings(data.get("profile_host")).get("arch")
    return info


class Handler(BaseHTTPRequestHandler):
    projects_dir = Path.cwd()
    builder = Builder()

    def do_GET(self):
        self.handle_request(self.api_get)

    def do_POST(self):
        self.handle_request(self.api_post)

    def handle_request(self, api):
        url = urlsplit(self.path)
        # Evita que una web ajena llegue a este servidor (DNS rebinding).
        port = self.server.server_port
        if self.headers.get("Host") not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            return self.reply(403, b"Host no permitido", "text/plain; charset=utf-8")
        if self.command == "GET" and url.path in STATIC_FILES:
            name, content_type = STATIC_FILES[url.path]
            return self.reply(200, (STATIC_DIR / name).read_bytes(), content_type)
        if not url.path.startswith("/api/"):
            return self.reply(404, b"No encontrado", "text/plain; charset=utf-8")
        # Leer un conanfile.py ejecuta su código y compilar también, así que la API exige una cabecera
        # que otra web no puede enviar sin permiso CORS.
        if self.headers.get("X-Conan-Interface") != "1":
            return self.reply_json(403, {"error": "Falta la cabecera X-Conan-Interface."})
        try:
            if self.command == "POST":
                data = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            else:
                data = {key: values[0] for key, values in parse_qs(url.query).items()}
            self.reply_json(200, api(url.path, data))
        except ConanError as error:
            self.reply_json(422, {"error": str(error)})
        except Exception as error:
            self.log_error("%r", error)
            self.reply_json(500, {"error": f"Error interno: {error!r}"})

    def api_get(self, path, query):
        if path == "/api/packages":
            return {
                "packages": merge_packages(run_conan("list", "*#*:*"), run_conan("editable", "list")),
                "projects": find_projects(self.projects_dir),
            }
        if path == "/api/graph" and "ref" in query:
            return graph_for_ref(query["ref"])
        if path == "/api/project" and "path" in query:
            return project_info(query["path"])
        if path == "/api/options":
            return build_options(query.get("profile"))
        if path == "/api/job":
            return self.builder.snapshot(max(0, int(query.get("from", 0))))
        raise ConanError("Petición desconocida.")

    def api_post(self, path, data):
        if path == "/api/version":
            change_version(resolve_conanfile(data["path"]), data["current"], data["version"])
            return project_info(data["path"])
        if path == "/api/graph":
            return graph_for_project(data)
        if path == "/api/build":
            return self.builder.start(build_info(data), data)
        if path == "/api/preview":
            return preview(build_info(data), data)
        if path == "/api/cancel":
            return self.builder.cancel()
        raise ConanError("Petición desconocida.")

    def reply_json(self, status, data):
        self.reply(status, json.dumps(data).encode(), "application/json")

    def reply(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src data:; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def log_request(self, code="-", size="-"):
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # En Windows, SO_REUSEADDR dejaría a dos servidores compartir el puerto.
    allow_reuse_address = os.name != "nt"


def create_server(port):
    """Abre el puerto pedido; sin uno explícito, usa el 8765 o cualquiera libre."""
    if port is not None:
        return Server(("127.0.0.1", port), Handler)
    try:
        return Server(("127.0.0.1", DEFAULT_PORT), Handler)
    except OSError:
        return Server(("127.0.0.1", 0), Handler)


def main():
    parser = argparse.ArgumentParser(description="Interfaz gráfica para la caché de Conan 2")
    parser.add_argument("carpeta", nargs="?", default=".", help="dónde buscar proyectos con conanfile")
    parser.add_argument("--port", type=int, help=f"por defecto {DEFAULT_PORT}, u otro libre si está ocupado")
    parser.add_argument("--no-browser", action="store_true", help="no abrir el navegador")
    args = parser.parse_args()

    Handler.projects_dir = Path(args.carpeta).resolve()
    if not Handler.projects_dir.is_dir():
        parser.error(f"no existe la carpeta {Handler.projects_dir}")
    try:
        server = create_server(args.port)
    except OSError as error:
        sys.exit(f"No se pudo abrir el puerto {args.port or DEFAULT_PORT} ({error}). Prueba con otro --port.")
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"Conan Interface en {url}  (Ctrl+C para salir)", flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
