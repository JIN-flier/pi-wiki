const { Plugin, ItemView, setIcon, Notice } = require("obsidian");

const VIEW = "wiki-atlas";
const types = {
  topic:    ["主题", "#b05b00"],
  concept:  ["概念", "#0976b4"],
  method:   ["方法", "#00846e"],
  question: ["问题", "#ce3d64"],
  source:   ["文献", "#7852be"],
};
const list = value => (Array.isArray(value) ? value : [value]).filter(v => typeof v === "string");
const inScope = path => /^(wiki|sources)\/.+\.md$/i.test(path);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Index canonical IDs before resolving links. File names can change independently.
function readGraph({ vault, metadataCache }, labels) {
  const nodes = [], edges = [], byId = new Map(), byPath = new Map();
  for (const file of vault.getMarkdownFiles().sort((a,b) => a.path.localeCompare(b.path))) {
    if (!inScope(file.path)) continue;
    const cache = metadataCache.getFileCache(file);
    const f = cache?.frontmatter;
    if (!f || !Object.hasOwn(types, f.type) || !f.id) continue;
    if (file.path.startsWith("sources/") && f.type !== "source") continue;
    const id = String(f.id), title = String(f.title || file.basename);
    const aliases = list(f.aliases);
    const shortAlias = aliases.find(a => a.length <= 15 && /[A-Z]/.test(a));
    const label = String(labels[id] || aliases.find(a => /[\u3400-\u9fff]/.test(a)) || shortAlias || title);
    const node = {
      created: file.stat?.ctime || Date.parse(f.created_at || f.ingested_at) || 0,
      id, title, label, file, type: f.type, summary: String(f.summary || ""),
      tags: list(f.tags), refs: [...list(f.related), ...list(f.source_refs),
        ...(cache.links || []).map(link => link.link)],
      index: nodes.length, neighbors: new Set(),
      search: [title, label, id, ...aliases, ...list(f.tags)].join(" ").toLowerCase()
    };
    nodes.push(node);
    byPath.set(file.path, node);
    byId.set(id, byId.has(id) ? null : node);
  }
  for (const a of nodes) {
    for (const ref of a.refs) {
      const key = ref.replace(/^\[\[|\]\]$/g, "").split(/[|#]/)[0].trim();
      if (!key) continue;
      const b = byId.has(key) ? byId.get(key) :
        byPath.get(metadataCache.getFirstLinkpathDest(key, a.file.path)?.path);
      if (!b || a === b || a.neighbors.has(b)) continue;
      a.neighbors.add(b);
      b.neighbors.add(a);
      edges.push({ a, b, source: a.type === "source" || b.type === "source" });
    }
  }
  return { nodes, edges };
}

const sliders = {
  transparency: ["文本透明度", 0, 100, 1, 5, "%"],
  size: ["节点大小", .4, 2.5, .05, 1, "×"],
  thickness: ["连线粗细", .25, 5, .05, 1.35, " px"],
  center: ["图谱向心力", 0, 100, 1, 32, "%"],
  repel: ["节点间的排斥力", 0, 100, 1, 45, "%"],
  spring: ["相连节点的吸引力", 0, 100, 1, 50, "%"],
  distance: ["连线长度", 25, 320, 5, 115, ""],
};

function preferences(raw = {}) {
  const options = { autoplay: raw?.autoplay !== false };
  for (const [key,[,min,max,,initial]] of Object.entries(sliders)) {
    options[key] = Number.isFinite(raw?.[key]) ? clamp(raw[key], min, max) : initial;
  }
  return options;
}

// Use a fixed simulation space. Zoom and viewport changes never change the forces.
function seed(node, i) {
  const radius = Math.min(240, 37 * Math.sqrt(i + 1));
  node.x = radius * Math.cos(i * 2.4);
  node.y = radius * Math.sin(i * 2.4);
  node.vx = node.vy = 0;
}

// One 60 Hz step. Equal and opposite spring/charge forces, viscous drag, soft walls.
function step(nodes, edges, options, held, tick) {
  const count = nodes.length;
  const pull = options.center * .00019;
  const charge = options.repel * 1.12;
  const spring = options.spring * .00068;
  const stride = Math.ceil(count / 400) || 1;
  for (const v of nodes) {
    v.ax = -v.x * pull * .55;
    v.ay = -v.y * pull * 1.4;
  }
  for (let i = 0; i < count; i++) {
    const a = nodes[i];
    for (let j = i + 1 + tick % stride; j < count; j += stride) {
      const b = nodes[j];
      const dx = a.x-b.x || .001, dy = a.y-b.y;
      const d2 = dx*dx + dy*dy, d = Math.sqrt(d2);
      const gap = (a.radius+b.radius)*options.size*1.3 + 10;
      const collision = d < gap ? (gap-d) * .19 / d : 0;
      const spacing = d < 85 ? (85-d)*options.repel*.0015/d : 0;
      const force = charge * stride / (d2+150) + collision + spacing;
      a.ax += dx*force; a.ay += dy*force;
      b.ax -= dx*force; b.ay -= dy*force;
    }
  }
  for (const {a,b,source} of edges) {
    const dx = b.x-a.x, dy = b.y-a.y;
    const dist = Math.hypot(dx,dy) || .01;
    const force = spring * (source ? .58 : 1) * (1-options.distance/dist);
    a.ax += dx*force; a.ay += dy*force;
    b.ax -= dx*force; b.ay -= dy*force;
  }
  let motion = 0;
  for (const v of nodes) {
    if (v === held) { v.vx = v.vy = 0; continue; }
    v.ax -= (v.x-clamp(v.x,-505,505)) * .15;
    v.ay -= (v.y-clamp(v.y,-275,275)) * .15;
    const mass = Math.max(1, Math.sqrt(v.degree/4));
    v.vx = clamp(.81 * (v.vx + v.ax/mass), -17, 17);
    v.vy = clamp(.81 * (v.vy + v.ay/mass), -17, 17);
    v.x = clamp(v.x + v.vx, -550,550);
    v.y = clamp(v.y + v.vy, -310,310);
    motion = Math.max(motion, Math.abs(v.vx), Math.abs(v.vy));
  }
  return motion;
}

function svg(parent, tag, attrs, text) {
  const el = parent.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (text) el.textContent = text;
  parent.appendChild(el);
  return el;
}

function shortText(text, max) {
  let units = 0, out = "";
  for (const ch of text) {
    units += ch.charCodeAt(0) > 255 ? 1 : .56;
    if (units > max) return out + "…";
    out += ch;
  }
  return out;
}

const labelSlots = [[0,1],[0,-1],[1,0],[-1,0],[1,1],[-1,1],[1,-1],[-1,-1]];

// Reserve disks first, then place important labels in the nearest free slot.
function placeLabels(points, width, height, measure, original, zoom) {
  const boxes = points.map(p => ({ x: p.x, y: p.y, w: p.r + 4, h: p.r + 4 }));
  const labels = [];
  for (const p of points.slice().sort((a,b) => b.rank - a.rank)) {
    if (p.x < 0 || p.y < 0 || p.x > width || p.y > height) continue;
    const size = (p.rank >= 8 ? 15 : p.rank >= 5 ? 13 : 12) + (zoom > 1.45 || width > 1150 ? 1 : 0);
    const text = shortText(original ? p.node.title : p.node.label, original ? 19 : 12);
    const w = measure(text, size) / 2 + 4, h = size * .65 + 2;
    const gap = p.r + 6;
    for (let i = p.slot ? -1 : 0; i < labelSlots.length; i++) {
      const slot = i < 0 ? p.slot : labelSlots[i];
      const [dx,dy] = slot;
      const x = p.x + dx * (gap + w), y = p.y + dy * (gap + h);
      if (x < w || x+w > width || y < h || y+h > height) continue;
      if (boxes.some(b => Math.abs(b.x-x) < b.w+w && Math.abs(b.y-y) < b.h+h)) continue;
      p.slot = slot;
      boxes.push({x,y,w,h});
      labels.push({p,x,y,text,size});
      break;
    }
  }
  return labels;
}

let sequence = 0;
const FONT = 'system-ui, "Noto Sans CJK SC", sans-serif';
function projection(w, h, zoom) {
  const portrait = h > w;
  return {
    sx: Math.max(50, w - Math.min(w*.26,150)) * zoom / (portrait ? 620 : 1100),
    sy: Math.max(50, h - Math.min(h*.25,95)) * zoom / (portrait ? 1100 : 620),
    portrait
  };
}

// Build once per graph change. Motion only updates coordinates on existing elements.
function buildMap(view) {
  const { map, nodes, edges, uid } = view;
  map.replaceChildren();
  const defs = svg(map, "defs", {});
  for (const [type,[,color]] of Object.entries(types)) {
    const grad = svg(defs, "radialGradient", { id: uid+type });
    svg(grad, "stop", { offset: "0%", "stop-color": color, "stop-opacity": .28 });
    svg(grad, "stop", { offset: "100%", "stop-color": color, "stop-opacity": 0 });
  }
  const lines = view.lines = svg(map,"g",{ fill:"none", "stroke-linecap":"round" });
  for (const edge of edges) {
    edge.el = svg(lines,"path", {
      stroke: edge.source ? types.source[1] : "#7692b6",
      "stroke-dasharray": edge.source ? "3 5" : "none", opacity: edge.source ? .38 : .56
    });
  }
  const points = view.points = new Map();
  for (const node of nodes) {
    const fill = types[node.type][1];
    const el = svg(map,"g",{"data-node":node.index});
    svg(el,"title",{},node.title);
    svg(el,"circle",{r:3.5,fill:`url(#${uid+node.type})`, "pointer-events":"none"});
    svg(el,"circle",{r:1.29,fill:"#f8fbff",stroke:fill, "stroke-opacity":.54,"stroke-width":.11});
    svg(el,"circle",{r:1,fill});
    if (node.rank >= 6) svg(el,"circle",{r:.36,fill:"#fff"});
    const hit = svg(el,"circle",{fill:"transparent"});
    points.set(node,{node,rank:node.rank,el,hit});
  }
  view.captions = svg(map,"g", { "text-anchor":"middle","font-family":FONT,"paint-order":"stroke",
    "stroke-linejoin":"round",stroke:"#f4f7fc","stroke-width":4 });
  for (const p of points.values()) {
    p.text = svg(view.captions,"text",{
      "font-weight": p.rank>=6 ? 650 : 500, fill: p.rank>=6 ? types[p.node.type][1] : "#30445d",
      "data-node":p.node.index
    });
    p.title = svg(p.text,"title",{},p.node.title);
  }
}

function drawMap(view, width, height) {
  const { points, visible, links, zoom, pan, original, measure, options } = view;
  const {sx,sy,portrait} = projection(width,height,zoom);
  const size = (width < 540 || height < 350 ? .8 : 1) * clamp(Math.sqrt(zoom),.65,1.45) * options.size;
  view.captions.setAttribute("opacity", 1-options.transparency/100);
  view.captions.style.pointerEvents = options.transparency === 100 ? "none" : "";
  view.lines.setAttribute("stroke-width",options.thickness);
  const rendered = [];
  for (const node of visible) {
    const p = points.get(node);
    p.x = width/2 + pan.x + (portrait ? node.y : node.x)*sx;
    p.y = height/2 + pan.y + (portrait ? node.x : node.y)*sy;
    const r = node.radius*size;
    if (p.r !== r) {
      p.r = r;
      p.hit.setAttribute("r",Math.max(1.45,13/r));
    }
    p.el.setAttribute("transform",`translate(${p.x},${p.y}) scale(${r})`);
    rendered.push(p);
  }
  for (const edge of links) {
    const a = points.get(edge.a), b = points.get(edge.b);
    const mx = (a.x+b.x)/2 + (a.y-b.y)*.06, my = (a.y+b.y)/2 + (b.x-a.x)*.06;
    edge.el.setAttribute("d",`M${a.x},${a.y} Q${mx},${my} ${b.x},${b.y}`);
  }
  const captions = options.transparency === 100 ? [] : placeLabels(rendered,width,height,measure,original,zoom);
  const shown = new Set();
  for (const {p,x,y,size,text} of captions) {
    shown.add(p);
    if (p.caption !== text) {
      p.caption = text;
      p.text.textContent = text;
      p.text.appendChild(p.title);
    }
    p.text.setAttribute("x",x);
    p.text.setAttribute("y",y+size*.35);
    p.text.setAttribute("font-size",size);
  }
  for (const p of rendered) p.text.style.display = shown.has(p) ? "" : "none";
}

function element(parent, tag, cls, text) {
  const el = parent.ownerDocument.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  parent.appendChild(el);
  return el;
}

function button(parent, icon, name, click, text) {
  const el = element(parent, "button", "wa-button");
  el.type = "button";
  el.title = name;
  el.setAttribute("aria-label", name);
  if (icon) setIcon(el, icon);
  if (text) element(el, "span", "", text);
  el.onclick = click;
  return el;
}

class AtlasView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.labels = plugin.data.labels || {};
    this.options = plugin.options;
    this.tick = this.lag = this.energy = 0;
    this.playing = false;
    this.uid = "wiki-atlas-" + (++sequence) + "-";
    this.active = new Set(["topic", "concept", "method", "question"]);
    this.original = false;
    this.zoom = 1;
    this.pan = {x:0,y:0};
  }
  getViewType() { return VIEW; }
  getDisplayText() { return "Wiki 星图"; }
  getIcon() { return "orbit"; }

  async onOpen() {
    const root = this.contentEl;
    root.replaceChildren();
    root.classList.add("wiki-atlas");
    this.win = root.ownerDocument.defaultView;
    const ctx = root.ownerDocument.createElement("canvas").getContext("2d");
    const widths = new Map();
    this.measure = (text, size) => {
      const key = size + ":" + text;
      if (widths.has(key)) return widths.get(key);
      ctx.font = `600 ${size}px ${FONT}`;
      const width = ctx.measureText(text).width;
      widths.set(key,width);
      return width;
    };
    const head = element(root,"div","wa-header");
    setIcon(element(head,"span","wa-brand"),"orbit");
    element(head,"span","wa-title","知识星图");
    this.stats = element(head,"span","wa-stats");
    const search = element(head,"div","wa-search");
    setIcon(element(search,"span","wa-lens"),"search");
    const input = this.input = element(search,"input","wa-input");
    input.type = "search";
    input.placeholder = "搜索标题、别名或标签";
    input.setAttribute("aria-label",input.placeholder);
    this.results = element(search,"div","wa-results");
    this.results.hidden = true;
    input.oninput = input.onfocus = () => this.find();
    input.onkeydown = e => {
      if (e.isComposing || this.results.hidden) return;
      const first = this.results.querySelector("button");
      if (e.key === "Enter") first?.click();
      if (e.key === "ArrowDown") { e.preventDefault(); first?.focus(); }
    };
    search.onfocusout = e => {
      if (!search.contains(e.relatedTarget)) this.results.hidden = true;
    };
    const label = button(head,"languages","切换短名与原标题",() => {
      this.original = !this.original;
      label.setAttribute("aria-pressed",this.original);
      this.draw();
    });
    this.play = button(head,"play","播放动画",() => this.togglePlayback());
    this.skip = button(head,"skip-forward","跳至完整图谱",() => this.reveal(this.nodes.length));
    this.gear = button(head,"settings","图谱设置",() => this.showSettings(this.settingsBox.hidden));

    const body = element(root,"div","wa-body");
    this.buildControls(body);
    this.stage = element(body,"div","wa-stage");
    this.stage.tabIndex = 0;
    this.map = svg(this.stage,"svg",{ width:"100%",height:"100%", "aria-label":"知识关系图" });
    this.empty = element(this.stage,"div","wa-empty");
    this.panel = element(body,"aside","wa-panel");
    this.panel.hidden = true;
    const foot = element(root,"div","wa-footer");
    this.legend = element(foot,"div","wa-legend");
    const tools = element(foot,"div","wa-tools");
    button(tools,"minus","缩小",() => this.scale(.8));
    this.percent = button(tools,null,"适应窗口",() => this.fit(),"100%");
    button(tools,"plus","放大",() => this.scale(1.25));
    button(tools,"maximize","恢复全图",() => { this.select(null); this.nodes.forEach(seed); this.reveal(this.nodes.length); this.fit(); });
    this.bindMap();
    root.onkeydown = e => {
      if (e.key === "Escape") {
        this.showSettings(false);
        input.value = "";
        this.results.hidden = true;
        this.select(null);
        this.stage.focus();
      }
    };
    this.observer = new this.win.ResizeObserver(() => this.scheduleDraw());
    this.observer.observe(this.stage);
    const reload = () => {
      this.win.clearTimeout(this.timer);
      this.timer = this.win.setTimeout(() => this.refresh(), 250);
    };
    const check = (file, old) => {
      if (inScope(file.path) || (typeof old === "string" && inScope(old))) reload();
    };
    const { metadataCache, vault } = this.app;
    this.registerEvent(metadataCache.on("changed",check));
    this.registerEvent(metadataCache.on("resolved",reload));
    this.registerEvent(vault.on("delete",check));
    this.registerEvent(vault.on("rename",check));
    this.pendingAutoplay = this.options.autoplay;
    this.refresh();
  }

  async onClose() {
    this.observer?.disconnect();
    this.cancelDrag?.();
    this.win.clearTimeout(this.timer);
    if (this.frame) this.win.cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.contentEl.onkeydown = null;
    this.contentEl.replaceChildren();
    this.playing = false;
    this.energy = 0;
    this.contentEl.classList.remove("wiki-atlas");
  }

  buildControls(body) {
    const box = this.settingsBox = element(body,"div","wa-settings");
    box.hidden = true;
    const top = element(box,"div","wa-meta");
    element(top,"strong","","图谱设置");
    button(top,"x","关闭设置",() => this.showSettings(false));
    const controls = new Map();
    for (const [key,[name,min,max,step,,unit]] of Object.entries(sliders)) {
      if (key === "transparency" || key === "center")
        element(box,"div","wa-group",key === "center" ? "作用力" : "显示");
      const row = element(box,"label","wa-slider");
      element(row,"span","",name);
      const value = element(row,"span","wa-value");
      const input = element(row,"input");
      input.type = "range";
      input.min = min; input.max = max; input.step = step;
      input.setAttribute("aria-label",name);
      const sync = () => {
        input.value = this.options[key];
        value.textContent = this.options[key] + unit;
        input.setAttribute("aria-valuetext",value.textContent);
      };
      controls.set(key,{input,sync});
      input.oninput = () => {
        this.options[key] = Number(input.value);
        sync();
        if (key !== "transparency" && key !== "thickness") this.wake();
        this.highlight();
        this.scheduleDraw();
      };
      input.onchange = () => this.plugin.persist();
    }
    const autoRow = element(box,"label","wa-auto");
    const auto = element(autoRow,"input");
    auto.type = "checkbox";
    element(autoRow,"span","","打开星图时自动播放");
    auto.onchange = () => {
      this.options.autoplay = auto.checked;
      this.plugin.persist();
    };
    const syncAll = () => {
      for (const c of controls.values()) c.sync();
      auto.checked = this.options.autoplay;
    };
    syncAll();
    button(box,"rotate-ccw","恢复默认设置",() => {
      Object.assign(this.options,preferences());
      syncAll();
      this.plugin.persist();
      this.wake();
      this.highlight();
    },"恢复默认设置");
  }

  showSettings(open) {
    this.settingsBox.hidden = !open;
    this.gear.setAttribute("aria-pressed",open);
    if (open) this.select(null);
  }

  updatePlayback() {
    const n = this.nodes.length;
    const action = this.playing ? "暂停动画" : this.count < n ? "继续播放" : "重播动画";
    if (this.play.title !== action) {
      setIcon(this.play, this.playing ? "pause" : this.count < n ? "play" : "rotate-cw");
      this.play.title = action;
      this.play.setAttribute("aria-label",action);
    }
    this.play.disabled = n < 2;
    this.skip.hidden = this.count >= n;
    this.stats.textContent = (this.count < n ? this.count + "/" : "") +
      n + " 节点   ·   " + this.links.length + " 关系";
  }

  reveal(count) {
    this.count = count;
    this.visible = this.nodes.slice(0,count);
    this.links = this.edges.filter(({a,b}) => a.order < count && b.order < count);
    for (const [node,p] of this.points) {
      const hidden = node.order >= count;
      p.el.style.display = hidden ? "none" : "";
      if (hidden) p.text.style.display = "none";
    }
    for (const {a,b,el} of this.edges)
      el.style.display = a.order < count && b.order < count ? "" : "none";
    if (count >= this.nodes.length) this.playing = false;
    this.updatePlayback();
    this.wake();
  }

  replay() {
    if (this.nodes.length < 2) return;
    this.select(null);
    this.cancelDrag?.();
    this.nodes.forEach(seed);
    for (const point of this.points.values()) point.slot = null;
    this.playing = true;
    this.elapsed = 0;
    this.reveal(1);
    this.fit();
  }

  togglePlayback() {
    if (this.count >= this.nodes.length) return this.replay();
    this.playing = !this.playing;
    if (this.playing) this.wake();
    else this.energy = 0;
    this.updatePlayback();
  }

  wake() {
    this.energy = 360;
    this.quiet = 0;
    this.scheduleDraw();
  }

  animate(now) {
    this.frame = 0;
    if (!this.stage.clientWidth || !this.stage.clientHeight) {
      this.last = null;
      return; // ResizeObserver resumes the clock when this tab becomes visible.
    }
    const dt = this.last == null ? 1000/60 : clamp(now-this.last,0,64);
    this.last = now;
    if (this.playing) {
      this.elapsed += dt;
      const period = Math.min(250, 9000 / Math.max(1,this.nodes.length-1));
      if (this.elapsed >= period) {
        const added = Math.floor(this.elapsed/period);
        this.elapsed -= added*period;
        this.reveal(Math.min(this.nodes.length,this.count+added));
      }
    }
    this.lag += dt;
    while (this.energy && this.lag >= 1000/60) {
      this.lag -= 1000/60;
      const speed = step(this.visible,this.links,this.options,this.held,this.tick++);
      this.quiet = speed < .035 ? this.quiet+1 : 0;
      this.energy = this.quiet > 12 ? 0 : this.energy-1;
    }
    if (!this.energy) this.lag = 0;
    this.draw();
    if (this.playing || this.energy) this.scheduleDraw();
    else this.last = null;
  }

  refresh() {
    const previous = this.selected?.id;
    const positions = new Map(this.graph?.nodes.map(n => [n.id,n]));
    this.graph = readGraph(this.app,this.labels);
    for (const node of this.graph.nodes) {
      const old = positions.get(node.id);
      if (old && Number.isFinite(old.x)) {
        const {x,y,vx,vy} = old;
        Object.assign(node,{x,y,vx,vy});
      }
    }
    this.selected = this.graph.nodes.find(n => n.id === previous);
    this.filter(true);
    if (!this.results.hidden) this.find();
  }

  dot(el, type) {
    const dot = element(el,"span","wa-dot");
    dot.style.backgroundColor = types[type][1];
  }

  filter(refresh = false) {
    const partial = refresh && this.count < this.nodes?.length;
    this.cancelDrag?.();
    this.held = null;
    for (const edge of this.edges || []) edge.el = null;
    this.nodes = this.graph.nodes.filter(n => this.active.has(n.type));
    this.edges = this.graph.edges.filter(({a,b}) => this.active.has(a.type) && this.active.has(b.type));
    this.nodes.sort((a,b) => a.created-b.created || a.id.localeCompare(b.id));
    this.nodes.forEach((node,i) => {
      node.order = i;
      node.degree = 0;
      if (!Number.isFinite(node.x)) seed(node,i);
    });
    for (const {a,b} of this.edges) { a.degree++; b.degree++; }
    for (const node of this.nodes) {
      node.rank = node.degree + (node.type === "topic" ? 6 : 0);
      node.radius = 3 + Math.sqrt(node.rank)*2.35;
    }
    this.empty.hidden = !!this.nodes.length;
    this.empty.textContent = this.graph.nodes.length ? "点击下方分类显示节点" : "没有找到带有 ID 和类型的 Wiki 笔记";
    this.legend.replaceChildren();
    for (const [type,[name]] of Object.entries(types)) {
      const count = this.graph.nodes.filter(n => n.type === type).length;
      const toggle = button(this.legend,null,`显示或隐藏${name}（${count}）`,() => {
        if (this.active.has(type)) this.active.delete(type);
        else this.active.add(type);
        this.filter();
        this.fit();
      });
      toggle.setAttribute("aria-pressed",this.active.has(type));
      this.dot(toggle,type);
      element(toggle,"span","",name);
      element(toggle,"span","wa-count",String(count));
    }
    buildMap(this);
    if (this.pendingAutoplay && this.nodes.length > 1) {
      this.pendingAutoplay = false;
      this.replay();
    } else {
      this.reveal(partial ? Math.min(this.count,this.nodes.length) : this.nodes.length);
      if (partial && !this.playing && this.count < this.nodes.length) this.energy = 0;
    }
    this.hover = null;
    this.select(this.nodes.includes(this.selected) ? this.selected : null);
    this.draw();
  }

  find() {
    const q = this.input.value.trim().toLowerCase();
    this.results.replaceChildren();
    this.results.hidden = !q;
    if (!q) return;
    const hits = this.graph.nodes.filter(n => n.search.includes(q));
    if (!hits.length) element(this.results,"div","wa-muted","没有匹配的笔记");
    for (const n of hits) this.row(this.results,n);
  }

  row(parent,n) {
    const row = button(parent,null,n.title,() => {
      this.results.hidden = true;
      this.input.value = "";
      if (!this.active.has(n.type)) { this.active.add(n.type); this.filter(); }
      if (this.count < this.nodes.length) this.reveal(this.nodes.length);
      this.select(n);
      this.fit();
      this.stage.focus();
    });
    this.dot(row,n.type);
    element(row,"span","wa-row-name",n.label);
    // Keep focus inside the search field until the result has been activated.
    if (parent === this.results) row.onmousedown = e => e.preventDefault();
  }

  select(node) {
    this.selected = node;
    this.hover = null;
    const panel = this.panel;
    panel.replaceChildren();
    panel.hidden = !node;
    if (node) {
      this.showSettings(false);
      const top = element(panel,"div","wa-meta");
      this.dot(top,node.type);
      element(top,"span","",types[node.type][0]);
      button(top,"x","关闭详情",() => this.select(null));
      element(panel,"div","wa-name",node.label);
      if (node.label !== node.title) element(panel,"div","wa-full",node.title);
      const open = button(panel,"arrow-up-right","在新标签页打开笔记",() => this.openNote(node),"打开笔记");
      open.classList.add("wa-open");
      if (node.summary) element(panel,"p","wa-summary",node.summary);
      const tags = element(panel,"div","wa-tags");
      for (const tag of node.tags) element(tags,"span","","#"+tag.replace(/^#/,""));
      for (const isSource of [false,true]) {
        const group = [...node.neighbors].filter(n => (n.type === "source") === isSource);
        if (!group.length) continue;
        element(panel,"div","wa-section",(isSource ? "来源文献" : "关联笔记")+" · "+group.length);
        for (const n of group) this.row(panel,n);
      }
      panel.scrollTop = 0;
    }
    this.highlight();
  }

  openNote(node) {
    return this.app.workspace.getLeaf("tab").openFile(node.file);
  }

  draw() {
    const { clientWidth:w, clientHeight:h } = this.stage;
    if (!w || !h || !this.nodes) return;
    drawMap(this,w,h);
    this.percent.textContent = Math.round(this.zoom*100)+"%";
  }

  highlight() {
    if (!this.points) return;
    const focus = this.held || this.hover || this.selected;
    for (const [node, p] of this.points) {
      const dim = focus && focus !== node && !focus.neighbors.has(node);
      p.el.style.opacity = dim ? ".21" : "1";
      p.el.classList.toggle("wa-focus",focus === node);
      if (p.text) p.text.style.opacity = dim ? ".22" : "1";
    }
    for (const { a, b, el } of this.edges) {
      if (!el) continue;
      const hit = focus === a || focus === b;
      el.style.opacity = !focus ? "" : hit ? "1" : ".08";
      el.style.strokeWidth = hit ? String(this.options.thickness * 1.6) : "";
      el.style.stroke = hit ? types[focus.type][1] : "";
    }
  }

  fit() {
    this.pan = {x:0,y:0};
    this.zoom = 1;
    this.draw();
  }

  scheduleDraw() {
    if (this.frame) return;
    this.frame = this.win.requestAnimationFrame(now => this.animate(now));
  }

  scale(factor, x=0, y=0) {
    const next = clamp(this.zoom*factor,.35,5);
    const ratio = next/this.zoom;
    this.pan.x = x + (this.pan.x-x)*ratio;
    this.pan.y = y + (this.pan.y-y)*ratio;
    this.zoom = next;
    this.scheduleDraw();
  }

  bindMap() {
    const stage = this.stage;
    const target = e => this.graph.nodes[e.target.closest("[data-node]")?.dataset.node];
    stage.addEventListener("wheel",e => {
      e.preventDefault();
      const box = stage.getBoundingClientRect();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      this.scale(Math.exp(clamp(-delta*.0016,-.4,.4)), e.clientX-box.left-box.width/2, e.clientY-box.top-box.height/2);
    }, {passive:false});
    let drag;
    stage.onpointerdown = e => {
      if (e.button !== 0 || drag) return;
      drag = {id:e.pointerId, x:e.clientX,y:e.clientY, node:target(e), start:{...this.pan}};
      if (drag.node) {
        drag.u = drag.node.x; drag.v = drag.node.y;
        this.held = drag.node;
        this.highlight();
      }
      stage.setPointerCapture(e.pointerId);
      this.results.hidden = true;
    };
    stage.onpointermove = e => {
      if (!drag) {
        const node = target(e);
        if (this.hover !== node) { this.hover = node; this.highlight(); }
        return;
      }
      if (drag.id !== e.pointerId) return;
      const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
      if (!drag.moved && Math.hypot(dx,dy)<4) return;
      drag.moved = true;
      this.hover = null;
      if (!drag.node) {
        this.pan = {x:drag.start.x+dx,y:drag.start.y+dy};
      } else {
        const { clientWidth:w,clientHeight:h } = stage;
        const {sx,sy,portrait} = projection(w,h,this.zoom);
        drag.node.x = drag.u + (portrait ? dy/sy : dx/sx);
        drag.node.y = drag.v + (portrait ? dx/sx : dy/sy);
        this.wake();
      }
      this.scheduleDraw();
    };
    const release = () => {
      if (this.held) {
        this.held = null;
        if (drag.moved) this.wake();
        this.highlight();
      }
      drag = null;
    };
    this.cancelDrag = () => { if (drag) release(); };
    stage.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      if (!drag.moved) {
        if (drag.node && (e.ctrlKey || e.metaKey)) this.openNote(drag.node);
        else this.select(drag.node);
      }
      release();
    };
    stage.onpointercancel = stage.onlostpointercapture = e => { if (drag?.id === e.pointerId) release(); };
    stage.onpointerleave = () => { this.hover = null; this.highlight(); };
  }
}

module.exports = class WikiAtlas extends Plugin {
  persist() {
    const data = {...this.data, settings:{...this.options}};
    this.saving = this.saving.then(() => this.saveData(data)).catch(error => {
      console.error("Wiki 星图",error);
      new Notice("图谱设置保存失败，本次调整仅在当前会话生效");
    });
  }

  async onload() {
    this.data = (await this.loadData()) || {};
    this.options = preferences(this.data.settings);
    this.saving = Promise.resolve();
    this.registerView(VIEW,leaf => new AtlasView(leaf,this));
    const show = async () => {
      const { workspace } = this.app;
      let leaf = workspace.getLeavesOfType(VIEW)[0];
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
        await leaf.setViewState({type:VIEW,active:true});
      }
      await workspace.revealLeaf(leaf);
    };
    this.addRibbonIcon("orbit","打开知识星图",show);
    this.addCommand({ id:"open",name:"打开知识星图",callback:show });
  }
};
