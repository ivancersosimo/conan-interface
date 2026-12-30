"use strict";

const NODE_W = 172, NODE_H = 46, GAP_X = 76, GAP_Y = 20, DUMMY_H = 8;
const $ = (id) => document.getElementById(id);
const state = {
  packages: [], projects: [], filter: "all",
  target: null,      // {ref} o {path}: lo que se está viendo
  graph: null, selected: null, request: 0, graphRequest: 0,
  view: { x: 0, y: 0, scale: 1 }, bounds: null,
  project: null, projectForm: null,  // datos y formulario del proyecto abierto
  job: null,
};

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

async function api(path, params = {}, post = false) {
  const headers = { "X-Conan-Interface": "1" };
  let response;
  try {
    response = post
      ? await fetch(`/api/${path}`, { method: "POST", headers, body: JSON.stringify(params) })
      : await fetch(`/api/${path}?${new URLSearchParams(params)}`, { headers });
  } catch {
    throw new Error("No hay conexión con Conan Interface. Comprueba que el programa siga abierto.");
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/* ---------- Listas ---------- */

function listButton(name, version, badge, current, onclick, title = "") {
  const button = el("button", { type: "button", onclick, title },
    el("span", { className: "name", textContent: name }),
    el("span", { className: "version", textContent: version }), badge);
  if (current) button.setAttribute("aria-current", "true");
  return el("li", {}, button);
}

function editableBadge() {
  return el("span", { className: "badge editable", textContent: "Editable" });
}

function renderLists() {
  const { target } = state;
  $("projects").replaceChildren(...state.projects.map((p) =>
    listButton(p.name, "", null, target?.path === p.path, () => open({ path: p.path }), p.path)));

  const editables = state.packages.filter((p) => p.editable);
  for (const button of document.querySelectorAll("[data-filter]")) {
    const all = button.dataset.filter === "all";
    button.textContent = all ? `Todos (${state.packages.length})` : `Editables (${editables.length})`;
    button.setAttribute("aria-pressed", String(button.dataset.filter === state.filter));
  }

  const query = $("search").value.trim().toLowerCase();
  const shown = (state.filter === "all" ? state.packages : editables).filter((p) => p.ref.toLowerCase().includes(query));
  let empty = "Ningún paquete coincide con la búsqueda.";
  if (!state.packages.length) empty = "La caché de Conan está vacía.";
  else if (state.filter === "editable" && !editables.length) {
    empty = "No hay paquetes en modo editable. Se añaden con «conan editable add <carpeta>».";
  }
  $("packages").replaceChildren(...(shown.length
    ? shown.map((p) => listButton(p.name, p.version, p.editable && editableBadge(), target?.ref === p.ref, () => open({ ref: p.ref })))
    : [el("li", { className: "empty", textContent: empty })]));
}

async function loadPackages() {
  $("refresh").disabled = true;
  try {
    const data = await api("packages");
    state.packages = data.packages;
    state.projects = data.projects;
    renderLists();
    if (state.target) await open(state.target);
    else showMessage("Elige un proyecto o un paquete para ver sus dependencias.");
  } catch (error) {
    showMessage("No se pudo leer la caché de Conan.", error.message);
  } finally {
    $("refresh").disabled = false;
  }
}

/* ---------- Grafo ---------- */

function showMessage(text, error) {
  $("message").replaceChildren(...(text ? [el("p", { textContent: text })] : []),
    ...(error ? [el("pre", { textContent: error })] : []));
}

async function open(target) {
  const request = ++state.request;
  Object.assign(state, { target, graph: null, selected: null, project: null, projectForm: null });
  $("graph").replaceChildren();
  for (const id of ["legend", "fit", "extras-label"]) $(id).hidden = true;
  $("graph-title").textContent = target.ref ?? target.path;
  $("graph-title").title = target.ref ?? target.path;
  showMessage("Resolviendo dependencias…");
  renderLists();
  renderDetail(target.ref, null);
  if (target.path) loadProject(target.path, request);
  await loadGraph(target.path ? toRequest(savedConfig(target.path)) : null);
}

/** Pide el grafo a Conan. En un proyecto usa su configuración, y se repite cuando esta cambia. */
async function loadGraph(config) {
  const request = ++state.graphRequest;
  const { target, graph: previous } = state;
  const label = $("graph-config");
  label.hidden = false;
  label.textContent = previous ? "Recalculando…" : "Calculando…";
  try {
    const graph = await (target.path ? api("graph", { ...config, path: target.path }, true) : api("graph", target));
    if (request !== state.graphRequest) return;
    // Los identificadores cambian entre grafos: el nodo elegido se busca por su referencia.
    const chosen = previous?.nodes[state.selected];
    const same = chosen && Object.values(graph.nodes).find((n) => n.ref === chosen.ref && n.context === chosen.context);
    state.graph = graph;
    state.selected = same?.id ?? graph.root;
    label.textContent = configLabel(config);
    showMessage("");
    $("legend").hidden = $("fit").hidden = false;
    drawGraph();
  } catch (error) {
    if (request !== state.graphRequest) return;
    state.graph = null;
    label.textContent = configLabel(config);
    $("graph").replaceChildren();
    for (const id of ["legend", "fit", "extras-label"]) $(id).hidden = true;
    showMessage("Conan no pudo resolver las dependencias.", error.message);
    renderDetail(target.ref, null);
  }
}

/** Nodos y aristas alcanzables desde la raíz, con o sin build/test. */
function visibleGraph(withExtras) {
  const { nodes, edges, root } = state.graph;
  const usable = edges.filter((e) => withExtras || e.kind === "host");
  const seen = reach(usable, root, "from", "to");
  return { ids: Object.keys(nodes).filter((id) => seen.has(id)), edges: usable.filter((e) => seen.has(e.from)) };
}

function reach(edges, start, from, to) {
  const seen = new Set([start]);
  for (const id of seen) for (const e of edges) if (e[from] === id) seen.add(e[to]);
  return seen;
}

/** Disposición por capas: el consumidor a la izquierda y sus dependencias a la derecha. */
function layout(ids, edges) {
  const items = new Map(ids.map((id) => [id, { id, layer: 0, h: NODE_H, left: [], right: [] }]));
  const pending = new Map(ids.map((id) => [id, 0]));
  for (const e of edges) pending.set(e.to, pending.get(e.to) + 1);
  const queue = ids.filter((id) => !pending.get(id));
  for (const id of queue) {
    for (const e of edges.filter((x) => x.from === id)) {
      const dep = items.get(e.to);
      dep.layer = Math.max(dep.layer, items.get(id).layer + 1);
      pending.set(e.to, pending.get(e.to) - 1);
      if (!pending.get(e.to)) queue.push(e.to);
    }
  }

  // Las aristas largas reservan un hueco en cada capa intermedia para no cruzar nodos.
  const layers = [];
  for (const item of items.values()) (layers[item.layer] ??= []).push(item);
  const routes = edges.map((edge) => {
    const end = items.get(edge.to);
    const chain = [items.get(edge.from)];
    for (let l = chain[0].layer + 1; l < end.layer; l++) {
      const dummy = { layer: l, h: DUMMY_H, left: [], right: [] };
      layers[l].push(dummy);
      chain.push(dummy);
    }
    chain.push(end);
    for (let i = 1; i < chain.length; i++) {
      chain[i - 1].right.push(chain[i]);
      chain[i].left.push(chain[i - 1]);
    }
    return { edge, chain };
  });

  const mean = (list, key, fallback) => list.length ? list.reduce((sum, n) => sum + n[key], 0) / list.length : fallback;
  const index = (layer) => layer.forEach((n, i) => { n.pos = i - (layer.length - 1) / 2; });
  layers.forEach(index);
  for (let pass = 0; pass < 12; pass++) {
    const side = pass % 2 ? "right" : "left";
    for (const layer of pass % 2 ? [...layers].reverse() : layers) {
      for (const n of layer) n.weight = mean(n[side], "pos", n.pos);
      layer.sort((a, b) => a.weight - b.weight);
      index(layer);
    }
  }

  for (const layer of layers) for (const n of layer) n.y = n.pos * (NODE_H + GAP_Y);
  for (let pass = 0; pass < 24; pass++) {
    for (const layer of pass % 2 ? [...layers].reverse() : layers) {
      const want = layer.map((n) => mean([...n.left, ...n.right], "y", n.y));
      layer.forEach((n, i) => {
        const above = layer[i - 1];
        n.y = above ? Math.max(want[i], above.y + (above.h + n.h) / 2 + GAP_Y) : want[i];
      });
      const shift = layer.reduce((sum, n, i) => sum + want[i] - n.y, 0) / layer.length;
      for (const n of layer) n.y += shift;
    }
  }
  for (const n of layers.flat()) n.x = n.layer * (NODE_W + GAP_X);
  return { items, routes, all: layers.flat() };
}

function status(node) {
  if (node.recipe === "Editable") return "editable";
  return node.binary === "Missing" || node.binary === "Invalid" ? "missing" : "cache";
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function drawGraph() {
  const { nodes, edges, root } = state.graph;
  const base = visibleGraph(false), full = visibleGraph(true);
  const hidden = full.ids.length - base.ids.length;
  $("extras-label").hidden = full.edges.length === base.edges.length;
  $("extras-label").querySelector("span").textContent = `Mostrar build y test${hidden ? ` (${hidden})` : ""}`;
  const shown = $("extras").checked ? full : base;
  if (!shown.ids.includes(state.selected)) state.selected = root;

  const { items, routes, all } = layout(shown.ids, shown.edges);
  const scene = svg("g", { id: "scene" });
  for (const { edge, chain } of routes) {
    let d = `M${chain[0].x + NODE_W},${chain[0].y}`;
    for (let i = 1; i < chain.length; i++) {
      const x0 = chain[i - 1].x + NODE_W, x1 = chain[i].x, bend = (x1 - x0) / 2;
      d += ` C${x0 + bend},${chain[i - 1].y} ${x1 - bend},${chain[i].y} ${x1},${chain[i].y}`;
      if (i < chain.length - 1) d += ` H${x1 + NODE_W}`;
    }
    const path = svg("path", { d, class: edge.kind === "host" ? "edge" : "edge extra", "marker-end": "url(#arrow)" });
    Object.assign(path.dataset, { from: edge.from, to: edge.to });
    scene.append(path);
  }
  for (const item of items.values()) {
    const node = nodes[item.id];
    const title = svg("title");
    title.textContent = node.ref || node.name;
    const name = svg("text", { x: 12, y: 19 }), sub = svg("text", { x: 12, y: 36, class: "sub" });
    name.textContent = clip(node.name, 21);
    const note = { editable: "editable", missing: node.binary === "Invalid" ? "no válido" : "falta binario" }[status(node)];
    sub.textContent = [clip(node.version ?? "", note ? 11 : 24), note].filter(Boolean).join(" · ");
    const group = svg("g", {
      class: `node ${status(node)}`, transform: `translate(${item.x},${item.y - NODE_H / 2})`,
      tabindex: 0, role: "button", "aria-label": [node.ref || node.name, note].filter(Boolean).join(", "),
    }, title, svg("rect", { width: NODE_W, height: NODE_H, rx: 6 }), name, sub);
    group.dataset.id = item.id;
    group.addEventListener("click", () => select(item.id));
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(item.id); }
    });
    scene.append(group);
  }
  $("graph").replaceChildren(
    svg("defs", {}, svg("marker", { id: "arrow", viewBox: "0 0 8 8", refX: 8, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" },
      svg("path", { d: "M0,0 L8,4 L0,8 Z" }))), scene);

  const top = Math.min(...all.map((n) => n.y - n.h / 2)), bottom = Math.max(...all.map((n) => n.y + n.h / 2));
  state.bounds = { x: 0, y: top, w: Math.max(...all.map((n) => n.x)) + NODE_W, h: bottom - top };
  fit();
  select(state.selected);
}

function select(id) {
  state.selected = id;
  const { nodes, edges, root } = state.graph;
  const shown = visibleGraph($("extras").checked).edges;
  const down = reach(shown, id, "from", "to"), up = reach(shown, id, "to", "from");
  for (const g of $("graph").querySelectorAll(".node")) {
    g.classList.toggle("selected", g.dataset.id === id);
    g.classList.toggle("dim", id !== root && !down.has(g.dataset.id) && !up.has(g.dataset.id));
  }
  for (const p of $("graph").querySelectorAll(".edge")) {
    const { from, to } = p.dataset;
    p.classList.toggle("dim", id !== root && !(down.has(from) && down.has(to)) && !(up.has(from) && up.has(to)));
  }
  renderDetail(nodes[id].ref, nodes[id], edges);
}

function applyView() {
  const { x, y, scale } = state.view;
  $("scene")?.setAttribute("transform", `translate(${x},${y}) scale(${scale})`);
}

function fit() {
  if (!state.bounds) return;
  const { width, height } = $("graph").getBoundingClientRect(), b = state.bounds, pad = 28;
  const scale = Math.max(0.1, Math.min(1.15, (width - 2 * pad) / b.w, (height - 2 * pad) / b.h));
  state.view = { scale, x: (width - b.w * scale) / 2 - b.x * scale, y: (height - b.h * scale) / 2 - b.y * scale };
  applyView();
}

/* ---------- Proyecto: versión y compilación ---------- */

async function loadProject(path, request) {
  try {
    const project = await api("project", { path });
    if (request === state.request) showProject(project);
  } catch {
    // El grafo falla por el mismo motivo y ya muestra el error de Conan.
  }
}

function showProject(project) {
  state.project = project;
  state.projectForm = projectForm(project);
  const node = state.graph?.nodes[state.selected];
  if (!node || node.id === state.graph.root) renderDetail(node?.ref, node, state.graph?.edges);
}

function projectForm(project) {
  const recipe = project.kind === "py";
  const error = el("p", { className: "error" });
  const config = configForm(project);
  const buttons = [];

  const version = el("input", {
    ariaLabel: "Versión del proyecto", value: project.version ?? "", placeholder: "Versión, por ejemplo 1.0",
    disabled: Boolean(project.version) && !project.version_editable, autocomplete: "off", spellcheck: false,
  });
  const save = el("button", { type: "button", textContent: "Cambiar versión" });
  const pending = el("p", { className: "note" });
  const sync = () => {
    const changed = recipe && Boolean(project.version) && version.value.trim() !== project.version;
    save.disabled = !changed || !version.value.trim();
    pending.textContent = changed ? "Guarda el cambio de versión antes de compilar." : "";
    for (const button of buttons) button.disabled = changed || Boolean(state.job?.running);
  };
  version.addEventListener("input", sync);

  const act = async (work) => {
    error.textContent = "";
    try { await work(); } catch (problem) { error.textContent = problem.message; }
  };
  save.addEventListener("click", () => act(async () => {
    await api("version", { path: project.path, current: project.version, version: version.value.trim() }, true);
    if (state.project === project) await open(state.target);
  }));
  const action = (label, title, request, primary) => {
    const button = el("button", { type: "button", className: primary ? "primary" : "", textContent: label, title });
    button.addEventListener("click", () => act(async () => {
      const job = await api("build", {
        ...config.request(), path: project.path, version: version.value.trim(), ...request,
      }, true);
      startJob(job);
    }));
    buttons.push(button);
    return button;
  };

  const rows = [];
  if (recipe) {
    rows.push(el("div", { className: "row" }, version, project.version ? save : null), pending);
    if (project.version && !project.version_editable) {
      rows.push(el("p", { className: "note", textContent: "La receta calcula su versión, así que solo se puede cambiar a mano." }));
    }
    if (project.cmake_version && project.version && project.cmake_version !== project.version) {
      rows.push(el("p", { className: "note", textContent: `CMakeLists.txt indica otra versión: ${project.cmake_version}.` }));
    }
    if (state.packages.some((p) => p.editable && p.name === project.name && p.version === project.version)) {
      rows.push(el("p", { className: "note", textContent: "Esta versión está en modo editable: «Crear paquete» la compila en su carpeta, pero no la guarda en la caché." }));
    }
    rows.push(config.main, el("div", { className: "row" },
      action("Compilar", "conan build: compila en la carpeta del proyecto", { action: "build" }, true),
      action("Crear paquete", "conan create: compila y guarda esta versión en la caché", { action: "create" })));
  } else {
    const solutions = Object.keys(project.solutions);
    rows.push(config.main, el("div", { className: "row" },
      ...solutions.map((solution, i) => action(solutions.length > 1 ? `Compilar ${solution}` : "Compilar",
        `MSBuild: ${solution}`, { action: "msbuild", solution }, i === 0)),
      action("Instalar dependencias", "conan install: regenera los archivos de Conan en la carpeta del proyecto", { action: "install" })));
    rows.push(el("p", { className: "note", textContent: "Un conanfile.txt no tiene versión ni se puede guardar como paquete." }));
  }
  rows.push(config.fetch, error, config.advanced);
  version.addEventListener("input", () => config.preview(version.value.trim()));
  config.preview(version.value.trim());
  const form = el("div", { className: "build" }, ...rows);
  form.sync = sync;
  sync();
  return form;
}

const ACTION_LABELS = { build: "Compilar", create: "Crear paquete", install: "Instalar dependencias", msbuild: "Compilar" };
const SETTINGS = ["build_type", "arch", "os", "compiler", "compiler.version", "compiler.cppstd", "compiler.runtime", "compiler.runtime_type"];
let fieldCount = 0;

function savedConfig(path) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(`config:${path}`)); } catch { /* configuración guardada ilegible */ }
  return { build_type: "Release", ...saved };
}

/** Pasa los campos del formulario al formato que espera el servidor. */
function toRequest({ open, ...fields }) {
  return {
    settings: Object.fromEntries(SETTINGS.map((name) => [name, fields[name] ?? ""])),
    ...Object.fromEntries(Object.entries(fields).filter(([name]) => !SETTINGS.includes(name))),
  };
}

function configLabel(config) {
  if (!config) return "Perfil default";
  const { build_type: type, arch, ...others } = config.settings;
  const rest = Object.entries(others).filter(([, value]) => value).map(([name, value]) => `${name.replace("compiler.", "")} ${value}`);
  return [type, arch, ...rest, config.profile_host && `perfil ${config.profile_host}`, config.extra && "con argumentos extra"]
    .filter(Boolean).join(", ");
}

/** Campos de configuración. Lo elegido se recuerda por proyecto en este navegador. */
function configForm(project) {
  const key = `config:${project.path}`;
  const saved = savedConfig(project.path);
  const targets = Object.values(project.solutions ?? {}).flat();
  const unique = (values) => [...new Set(values)];
  const fields = {};
  const lists = {};

  const field = (name, label, control) => {
    control.value = saved[name] ?? control.value;
    fields[name] = control;
    return el("label", { className: "field" }, el("span", { textContent: label }), control);
  };
  // Campo de texto con sugerencias: vacío significa «lo que diga el perfil».
  const suggest = (name, label) => {
    const list = el("datalist", { id: `values-${++fieldCount}` });
    const input = el("input", { autocomplete: "off", spellcheck: false });
    input.setAttribute("list", list.id);
    lists[name] = list;
    const wrapper = field(name, label, input);
    wrapper.append(list);
    return wrapper;
  };
  const choose = (name, label, values, empty) => field(name, label, el("select", {},
    ...(empty ? [el("option", { value: "", textContent: empty })] : []), ...values.map((v) => el("option", { value: v, textContent: v }))));
  const text = (name, label, placeholder) => field(name, label, el("input", { placeholder, autocomplete: "off", spellcheck: false }));

  const buildTypes = unique(["Release", "Debug", "RelWithDebInfo", "MinSizeRel", ...targets.map(([config]) => config)]);
  const main = el("div", { className: "fields" }, choose("build_type", "Configuración", buildTypes), suggest("arch", "Arquitectura"));
  const fetchMissing = el("input", { type: "checkbox", checked: Boolean(saved.fetch) });
  const commands = el("div", { className: "commands" });
  const advanced = el("details", { open: Boolean(saved.open) }, el("summary", { textContent: "Más configuración" }),
    el("p", { className: "note", textContent: "Un campo vacío usa el valor del perfil, que se ve en gris." }),
    el("div", { className: "fields" },
      choose("profile_host", "Perfil", unique([saved.profile_host].filter(Boolean)), "default"),
      choose("profile_build", "Perfil de build", unique([saved.profile_build].filter(Boolean)), "default"),
      suggest("os", "Sistema"), suggest("compiler", "Compilador"),
      suggest("compiler.version", "Versión del compilador"), suggest("compiler.cppstd", "Estándar de C++"),
      suggest("compiler.runtime", "Runtime"), suggest("compiler.runtime_type", "Tipo de runtime"),
      targets.length ? choose("platform", "Plataforma de MSBuild", unique(targets.map(([, platform]) => platform)), "Según la arquitectura") : null),
    text("extra", "Argumentos extra de Conan", '-o "boost/*:shared=True" -c tools.build:jobs=8'),
    targets.length ? text("msbuild_extra", "Argumentos extra de MSBuild", "/t:Rebuild /p:PlatformToolset=v143") : null,
    el("h3", { textContent: "Comandos" }), commands);

  const values = () => Object.fromEntries(Object.entries(fields).map(([name, control]) => [name, control.value.trim()]));
  const request = () => toRequest({ ...values(), fetch: fetchMissing.checked });
  // Lo que no afecta a las dependencias no obliga a recalcular el grafo.
  const graphKey = () => JSON.stringify({ ...values(), platform: "", msbuild_extra: "" });
  let graphTimer = null, shownKey = graphKey();
  const refreshGraph = () => {
    clearTimeout(graphTimer);
    graphTimer = setTimeout(() => {
      if (state.project !== project || graphKey() === shownKey) return;
      shownKey = graphKey();
      loadGraph(request());
    }, 700);
  };

  let options = null, timer = null, turn = 0, version = "";
  const fillSuggestions = () => {
    if (!options) return;
    const compiler = options.values.compiler[fields.compiler.value.trim() || options.settings.compiler] ?? {};
    for (const [name, list] of Object.entries(lists)) {
      const possible = name === "compiler" ? Object.keys(options.values.compiler)
        : name.startsWith("compiler.") ? compiler[name.slice("compiler.".length)] : options.values[name];
      list.replaceChildren(...(possible ?? []).map((value) => el("option", { value })));
      // Conan deduce el tipo de runtime de la configuración si no se indica.
      fields[name].placeholder = name === "compiler.runtime_type" ? "automático" : options.settings[name] ?? "";
    }
  };
  const loadOptions = async () => {
    try {
      options = await api("options", fields.profile_host.value ? { profile: fields.profile_host.value } : {});
    } catch {
      return;  // Sin sugerencias se puede escribir igual; la vista previa muestra el error.
    }
    for (const name of ["profile_host", "profile_build"]) {
      const known = [...fields[name].options].map((o) => o.value);
      fields[name].append(...options.profiles.filter((p) => p !== "default" && !known.includes(p))
        .map((p) => el("option", { value: p, textContent: p })));
    }
    fillSuggestions();
  };
  const preview = (newVersion = version) => {
    version = newVersion;
    clearTimeout(timer);
    if (!advanced.open) return;
    timer = setTimeout(async () => {
      const current = ++turn;
      let result;
      try {
        result = await api("preview", { ...request(), path: project.path, version }, true);
      } catch (error) {
        result = [{ error: error.message }];
      }
      if (current !== turn) return;
      commands.replaceChildren(...result.flatMap((item) => [
        el("p", { className: "note", textContent: [ACTION_LABELS[item.action], item.solution].filter(Boolean).join(": ") }),
        item.error ? el("p", { className: "error", textContent: item.error }) : el("code", { textContent: item.command }),
      ]));
    }, 350);
  };
  const changed = () => {
    try {
      localStorage.setItem(key, JSON.stringify({ ...values(), fetch: fetchMissing.checked, open: advanced.open }));
    } catch { /* sin almacenamiento solo se pierde el recuerdo */ }
    fillSuggestions();
    preview();
    refreshGraph();
  };
  for (const control of [...Object.values(fields), fetchMissing]) control.addEventListener("input", changed);
  fields.profile_host.addEventListener("input", loadOptions);
  advanced.addEventListener("toggle", changed);
  loadOptions();

  return {
    main, advanced, request, preview,
    fetch: el("label", { className: "check" }, fetchMissing, "Descargar o compilar las dependencias que falten"),
  };
}

let jobTimer = null;

function startJob(job) {
  clearTimeout(jobTimer);
  $("job-log").textContent = `> ${job.command}\n`;
  $("job").hidden = false;
  updateJob(job);
}

function updateJob(job) {
  const log = $("job-log");
  const following = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  if (job.lines.length) log.append(`${job.lines.join("\n")}\n`);
  if (following) log.scrollTop = log.scrollHeight;

  state.job = job;
  $("job-title").textContent = job.title;
  const badge = $("job-status");
  badge.textContent = job.running ? "En marcha" : job.cancelled ? "Cancelada" : job.code ? `Falló (código ${job.code})` : "Terminada";
  badge.className = `badge ${job.running || job.cancelled ? "" : job.code ? "missing" : "ok"}`;
  $("job-cancel").hidden = !job.running;
  $("job-close").hidden = job.running;
  state.projectForm?.sync();
  if (job.running) jobTimer = setTimeout(pollJob, 500);
}

async function pollJob() {
  try {
    const job = await api("job", { from: state.job.next });
    updateJob(job);
    // Un paquete recién creado cambia la lista, las versiones y el grafo.
    if (!job.running) await loadPackages();
  } catch (error) {
    $("job-log").append(`${error.message}\n`);
    $("job-status").textContent = "Sin conexión";
    jobTimer = setTimeout(pollJob, 3000);
  }
}

/** Versiones guardadas de un mismo paquete, de la más nueva a la más antigua. */
function versionList(name, current, always) {
  const versions = state.packages.filter((p) => p.name === name)
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
  if (!always && versions.length < 2) return [];
  const badge = (p) => {
    if (p.editable) return editableBadge();
    const count = p.revisions.reduce((sum, rev) => sum + rev.binaries.length, 0);
    return el("span", { className: "muted", textContent: count === 1 ? "1 binario" : count ? `${count} binarios` : "solo receta" });
  };
  return [el("h3", { textContent: `Versiones guardadas (${versions.length})` }), versions.length
    ? el("ul", { className: "list" }, ...versions.map((p) =>
      listButton(p.version, "", badge(p), p.version === current, () => open({ ref: p.ref }), p.ref)))
    : el("p", { className: "muted", textContent: "Ninguna todavía. «Crear paquete» guarda la versión actual en la caché." })];
}

/* ---------- Detalle ---------- */

const BINARY_LABELS = {
  Cache: "Binario en caché", Missing: "Falta el binario", Skip: "Binario no necesario",
  Editable: "Binario del editable", Invalid: "Configuración no válida", Build: "Se compilaría",
};
const TYPE_LABELS = {
  "application": "Aplicación", "header-library": "Biblioteca de cabeceras", "static-library": "Biblioteca estática",
  "shared-library": "Biblioteca dinámica", "library": "Biblioteca", "build-scripts": "Scripts de build",
  "python-require": "Python require", "unknown": null,
};

function definitions(rows) {
  const list = el("dl");
  for (const [term, value] of rows) if (value) list.append(el("dt", { textContent: term }), el("dd", {}, value));
  return list.children.length ? list : null;
}

function pairs(object = {}) {
  return Object.entries(object).map(([key, value]) => `${key}=${value}`).join(", ");
}

function binaryItem(binary, usedId) {
  const s = binary.settings ?? {};
  const compiler = [s.compiler, s["compiler.version"]].filter(Boolean).join(" ");
  const cppstd = s["compiler.cppstd"] && `C++${s["compiler.cppstd"]}`;
  const summary = [s.build_type, compiler, cppstd, s.arch].filter(Boolean).join(", ") || "Independiente de la plataforma";
  return el("details", {},
    el("summary", {}, summary, binary.id === usedId ? el("span", { className: "muted", textContent: " (usado en este grafo)" }) : null),
    definitions([
      ["Id", el("code", { textContent: binary.id })],
      ["Settings", pairs(binary.settings)],
      ["Opciones", pairs(binary.options)],
      ["Requiere", (binary.requires ?? []).join(", ")],
    ]));
}

function relationList(title, edges, end) {
  if (!edges.length) return [];
  const { nodes } = state.graph;
  return [el("h3", { textContent: title }), el("ul", { className: "list" }, ...edges.map(({ [end]: id, kind }) =>
    listButton(nodes[id].name, nodes[id].version ?? "", kind === "host" ? null : el("span", { className: "badge", textContent: kind }), false, () => {
      if (!$("graph").querySelector(`.node[data-id="${id}"]`)) { $("extras").checked = true; drawGraph(); }
      select(id);
    })))];
}

function renderDetail(ref, node, edges = []) {
  const pack = state.packages.find((p) => p.ref === ref);
  const panel = $("detail");
  // Al recalcular el grafo se repinta el panel: se conservan el foco y la posición.
  const focused = panel.contains(document.activeElement) ? document.activeElement : null;
  const key = JSON.stringify([state.target, node && node.id !== state.graph?.root ? ref : null]);
  const scroll = panel.dataset.key === key ? panel.scrollTop : 0;
  panel.dataset.key = key;
  const project = state.target?.path && (!node || node.id === state.graph.root) ? state.project : null;
  if (!node && !pack && !project) return panel.replaceChildren();

  const editable = pack?.editable ?? null;
  const badges = el("div", { className: "badges" });
  if (editable || node?.recipe === "Editable") badges.append(editableBadge());
  if (node && node.recipe !== "Consumer" && node.binary) {
    badges.append(el("span", {
      className: `badge ${status(node) === "missing" ? "missing" : ""}`,
      textContent: BINARY_LABELS[node.binary] ?? node.binary,
    }));
  }
  if (node?.context === "build") badges.append(el("span", { className: "badge", textContent: "Contexto build" }));

  const homepage = /^https?:\/\//.test(node?.homepage ?? "")
    ? el("a", { href: node.homepage, target: "_blank", rel: "noreferrer", textContent: node.homepage }) : null;
  const binaries = (pack?.revisions ?? []).flatMap((rev) => {
    const date = rev.timestamp ? new Date(rev.timestamp * 1000).toLocaleDateString("es") : "sin fecha";
    return [
      pack.revisions.length > 1 ? el("p", { className: "muted", textContent: `Revisión ${rev.id.slice(0, 8)}, ${date}` }) : null,
      ...rev.binaries.map((b) => binaryItem(b, node?.package_id)),
      rev.binaries.length ? null : el("p", { className: "muted", textContent: "Solo está la receta, sin binarios." }),
    ];
  });

  panel.replaceChildren(...[
    el("h2", { textContent: ref || (project?.name ?? node?.name) }),
    badges.children.length ? badges : null,
    node?.description ? el("p", { textContent: node.description }) : null,
    project ? state.projectForm : null,
    ...(project?.kind === "py" ? versionList(project.name, project.version, true) : []),
    ...(!project && pack ? versionList(pack.name, pack.version, false) : []),
    pack && state.target?.ref !== ref
      ? el("button", { type: "button", className: "open", textContent: "Ver solo este paquete", onclick: () => open({ ref }) }) : null,
    definitions([
      ["Código", editable && el("code", { textContent: editable.path })],
      ["Salida", editable?.output_folder && el("code", { textContent: editable.output_folder })],
      ["Tipo", TYPE_LABELS[node?.package_type]],
      ["Licencia", node?.license],
      ["Web", homepage],
      ["Receta", !editable && node?.recipe_folder && el("code", { textContent: node.recipe_folder })],
    ]),
    ...(node ? relationList("Depende de", edges.filter((e) => e.from === node.id), "to") : []),
    ...(node ? relationList("Lo requieren en este grafo", edges.filter((e) => e.to === node.id), "from") : []),
    pack?.in_cache ? el("h3", { textContent: "Binarios descargados" }) : null,
    ...binaries,
  ].filter(Boolean));
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  panel.scrollTop = scroll;
}

/* ---------- Eventos ---------- */

$("refresh").addEventListener("click", loadPackages);
$("search").addEventListener("input", renderLists);
$("extras").addEventListener("change", drawGraph);
$("fit").addEventListener("click", fit);
$("project-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const path = $("project-path").value.trim();
  if (path) open({ path });
});
for (const button of document.querySelectorAll("[data-filter]")) {
  button.addEventListener("click", () => { state.filter = button.dataset.filter; renderLists(); });
}

$("graph").addEventListener("wheel", (event) => {
  event.preventDefault();
  const box = $("graph").getBoundingClientRect(), v = state.view;
  const px = event.clientX - box.left, py = event.clientY - box.top;
  const scale = Math.min(3, Math.max(0.1, v.scale * Math.exp(-event.deltaY * 0.0015)));
  state.view = { scale, x: px - (px - v.x) * scale / v.scale, y: py - (py - v.y) * scale / v.scale };
  applyView();
}, { passive: false });

let drag = null;
$("graph").addEventListener("pointerdown", (event) => {
  if (event.button || event.target.closest(".node")) return;
  drag = { x: event.clientX - state.view.x, y: event.clientY - state.view.y };
  $("graph").setPointerCapture(event.pointerId);
  $("graph").classList.add("dragging");
});
$("graph").addEventListener("pointermove", (event) => {
  if (!drag) return;
  Object.assign(state.view, { x: event.clientX - drag.x, y: event.clientY - drag.y });
  applyView();
});
for (const type of ["pointerup", "pointercancel"]) {
  $("graph").addEventListener(type, () => { drag = null; $("graph").classList.remove("dragging"); });
}
new ResizeObserver(fit).observe($("canvas"));

$("job-cancel").addEventListener("click", () => api("cancel", {}, true).catch((error) => $("job-log").append(`${error.message}\n`)));
$("job-close").addEventListener("click", () => { $("job").hidden = true; });

loadPackages();
// Al recargar la página se recupera la compilación en marcha.
api("job").then((job) => { if (job?.running) startJob(job); }).catch(() => {});
