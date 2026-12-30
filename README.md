# Conan Interface

A local web interface for Conan 2. Browse the packages in your cache, see which ones are in editable mode,
explore dependency graphs, and build your C++ projects.

Requires Python 3.10 or later and Conan 2 on your `PATH`. There is nothing else to install.

> The interface itself is in Spanish. This README gives the button names as they appear on screen, with a translation.

## Usage

```powershell
python conan_interface.py C:\path\to\your\projects
```

It opens in your browser. The folder is where the app looks for projects with a `conanfile.py` or `conanfile.txt`
(the current folder by default). It uses port 8765, or another free port if that one is taken.

Options: `--port 9000`, `--no-browser`. To use a different cache, set `CONAN_HOME` before starting the app.

- **Click a node** to highlight its dependencies and everything that requires it, and to see its details.
- **Scroll and drag** to zoom and pan.

## Building and versions

When you open a project, the panel on the right offers these actions:

| Project | Action | What it runs |
| --- | --- | --- |
| `conanfile.py` | **Compilar** (Build) | `conan build`, in the project folder |
| `conanfile.py` | **Crear paquete** (Create package) | `conan create`, which stores that version in the cache |
| `conanfile.py` | **Cambiar versión** (Change version) | Edits `version = "..."` in the recipe |
| `conanfile.txt` | **Compilar** (Build) | MSBuild on the `.sln` in the project folder |
| `conanfile.txt` | **Instalar dependencias** (Install dependencies) | `conan install`, in the project folder |

- Choose the build type and architecture. An empty field uses the value from your Conan profile.
- **Más configuración** (More settings) adds profiles, OS, compiler, C++ standard, runtime and free-form arguments
  (`-o`, `-c`, `-s "pkg/*:..."`), and shows the exact command.
- For MSBuild, the architecture is translated to its platform name (`x86_64` to `x64`, `x86` to `x86` or `Win32`)
  unless you pick another one.
- Settings are remembered per project in your browser.
- **Versiones guardadas** (Stored versions) lists every version in the cache with the same name.
- Changing the version does not touch `CMakeLists.txt`. The panel warns you if the two differ.
- Nothing is downloaded unless you tick **Descargar o compilar las dependencias que falten**
  (Download or build missing dependencies), which enables remotes and `--build=missing`.

## Good to know

- Browsing is read-only. Only the actions in the table above write anything, and none of them deletes packages.
- A project's graph uses the settings chosen in its panel. A single package's graph uses your `default` profile.
- Graphs are always resolved without remotes. If a recipe is missing, the app shows Conan's error.
- Resolving a graph runs the code in `conanfile.py`, just as Conan does. Only open projects you trust.
- So far it has only been tested on Windows.

## How it works

The browser talks to a small Python server that uses only the standard library. The server runs the `conan` command line,
reads its JSON output and sends a simplified version to the page, which lays out and draws the graph as SVG.

| File | Purpose |
| --- | --- |
| `conan_interface.py` | Server, cache queries and graph data |
| `projects.py` | Version changes and builds |
| `static/` | The web page: lists, graph and build panel |

## Authorship

Conceived and directed by Iván Darío Cersosimo, and developed with AI assistance (Claude).
